'use strict';
// mcp server for agents (t3 threads, claude code): see, drive and capture studio frames.
// http on 127.0.0.1 only, requests carrying an Origin are refused so no web page can reach it.
//   claude mcp add --transport http setsu-studio http://127.0.0.1:47830/mcp

const fs = require('fs');
const http = require('http');
const { nativeImage } = require('electron');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const PORT = Number(process.env.STUDIO_MCP_PORT || 47830);
// agents arriving through the mcp never see the agent tab's preamble, so the reading list rides along here
const DOCS = require('path').join(__dirname, '..').replace(/\\/g, '/');
const BEFORE_A_PIECE = `Before changing a mockup or promo, read its doc (list_frames gives the path), ${DOCS}/piece-docs.md and ${DOCS}/motion-authoring.md, and for a promo load the hyperframes skill first, they are hyperframes compositions. Log the user's feedback in the piece's doc in the same turn you act on it. Keep the canvas organized: every piece is a source in ${DOCS}/local/sources.json with a label and a note (what it is for, what is open), its files sit in named groups with a note on what differs, and every alternative has a name and a one line caption in items. Variants of one piece share a family, groups nobody picked are dropped (see "Boxes and groups" in ${DOCS}/README.md). A new file goes into a group with its name and caption in the same turn, the page lays itself out again.`;
// a live frame's view needs a moment after navigation before a capture means anything
const SETTLE_MS = 1500;
const MCP_IMAGE_WIDTH = 1400;

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });

function frameSummary(h, f) {
  const g = h.guestForFrame(f.id);
  return { id: f.id, page: f.page, title: f.title, view: f.view, scenario: f.scenario, size: `${f.w}x${f.h}`, ...(f.short ? { name: f.short } : {}), ...(f.caption ? { caption: f.caption } : {}), ...(f.box ? { box: f.box.title } : {}), ...(f.group ? { group: f.group.title + (f.group.dropped ? ' (dropped)' : '') } : {}), live: Boolean(g), ready: Boolean(g && g.readyAt), capturedAt: f.capturedAt || null, ...(f.file && f.file.doc ? { doc: f.file.doc.path, docExists: fs.existsSync(f.file.doc.path) } : {}) };
}

async function ensureLive(h, frameId) {
  if (!h.frameById(frameId)) throw new Error(`no frame '${frameId}', list_frames shows the ids`);
  let g = h.guestForFrame(frameId);
  if (!g) {
    await h.askUi('wake', { frameId });
  }
  const until = Date.now() + 45000;
  for (;;) {
    g = h.guestForFrame(frameId);
    if (g && g.readyAt) break;
    if (Date.now() > until) throw new Error(`frame '${frameId}' did not come up in 45 s`);
    await new Promise((r) => setTimeout(r, 200));
  }
  const age = Date.now() - g.readyAt;
  if (age < SETTLE_MS) await new Promise((r) => setTimeout(r, SETTLE_MS - age));
  return g;
}

const VIEW = {
  route: z.enum(['library', 'feed', 'playtime', 'mix', 'settings', 'profile']).describe('app route'),
  section: z.string().optional().describe('settings section id, e.g. "audio" or "clipdip-video"'),
  userId: z.string().optional().describe('profile user id for route "profile"'),
  clip: z.union([z.number(), z.string()]).optional().describe('open the player on this clip: index in newest-first order, or an originalName'),
  run: z.string().optional().describe('JS run in the frame once the view is up, e.g. "__showOnboarding()". Saved with the frame'),
  states: z.array(z.string()).optional().describe('state ids from list_views, run in order after the view is up (hover, context menu, update available...)'),
};

const viewOf = ({ route, section, userId, clip, run, states }) => ({ route, ...(section ? { section } : {}), ...(userId ? { userId } : {}), ...(clip !== undefined ? { clip } : {}), ...(run ? { run } : {}), ...(states && states.length ? { states } : {}) });

function build(h) {
  const server = new McpServer(
    { name: 'setsu-studio', version: '0.1.0' },
    {
      instructions:
        "Setsu's design studio. Frames are live copies of the real Setsu renderer on the user's real library, read only: anything done inside a frame (renames, tags, settings, deletes) lands in that frame's scenario overlay and never on disk. Pages group frames by area. Capture a frame to see it; evaluate_in_frame runs JS in its renderer (window.clips is the app's ipc facade). " + BEFORE_A_PIECE,
    },
  );

  server.registerTool('list_pages', { title: 'List pages', description: 'The canvas pages and how many frames each has.', inputSchema: {} }, async () =>
    text(h.doc.pages.map((p) => ({ id: p.id, title: p.title, frames: h.doc.frames.filter((f) => f.page === p.id).length, ...(p.later ? { later: p.later } : {}) }))),
  );

  server.registerTool(
    'list_frames',
    { title: 'List frames', description: 'Frames on the canvas with their view, scenario, size and whether they are live right now. Mockup and promo frames carry doc, their own DESIGN.md with the feedback and style so far. ' + BEFORE_A_PIECE, inputSchema: { page: z.string().optional().describe('only this page') } },
    async ({ page }) => text(h.doc.frames.filter((f) => !page || f.page === page).map((f) => frameSummary(h, f))),
  );

  server.registerTool(
    'capture_frame',
    {
      title: 'Capture frame',
      description: 'Screenshot a frame. Wakes it first if it is asleep, which takes a few seconds while the app boots. An html page (mockup, promo) is played by the studio the way its canvas and motion editor play it, so this is the check that a composition works in the studio and not only in a hyperframes render: pass at to see a given second.',
      inputSchema: { frame: z.string().describe('frame id'), at: z.number().optional().describe('html pages: the second to show, default the page\'s poster time (data-poster, else 40%)') },
    },
    async ({ frame, at }) => {
      const f = h.frameById(frame);
      // file frames have no guest to wake, their still comes from a hidden window
      if (f && f.file && at !== undefined) {
        let img = nativeImage.createFromBuffer(await h.captureFileAt(frame, at));
        if (img.getSize().width > MCP_IMAGE_WIDTH) img = img.resize({ width: MCP_IMAGE_WIDTH, quality: 'best' });
        return { content: [{ type: 'image', data: img.toPNG().toString('base64'), mimeType: 'image/png' }] };
      }
      if (f && f.file) await h.capture(frame);
      else {
        await ensureLive(h, frame);
        // the ui does the capture: it puts the frame at 1:1 for a moment so the shot is sharp
        await h.askUi('capture', { frameId: frame }, 30000);
      }
      let img = nativeImage.createFromPath(h.capturePath(frame));
      if (img.getSize().width > MCP_IMAGE_WIDTH) img = img.resize({ width: MCP_IMAGE_WIDTH, quality: 'best' });
      return { content: [{ type: 'image', data: img.toPNG().toString('base64'), mimeType: 'image/png' }] };
    },
  );

  server.registerTool(
    'tidy_page',
    { title: 'Tidy page', description: 'Lay a page out again: one box per source in sources.json order, its groups inside, rows of four (five for tall frames). Happens by itself when a page gains, loses or regroups a file.', inputSchema: { page: z.string() } },
    async ({ page }) => {
      if (!h.doc.pages.some((p) => p.id === page)) throw new Error(`no page '${page}', list_pages shows the ids`);
      h.tidy(page);
      return text('done');
    },
  );

  server.registerTool(
    'evaluate_in_frame',
    {
      title: 'Evaluate in frame',
      description: 'Run JavaScript in a frame\'s renderer and return the result as JSON. Async code: wrap it in an async IIFE. Use it to hover, click, scroll, read DOM or call window.clips.*',
      inputSchema: { frame: z.string(), script: z.string() },
    },
    async ({ frame, script }) => {
      const g = await ensureLive(h, frame);
      const value = await g.wc.executeJavaScript(script, true);
      return text(value === undefined ? 'undefined' : value);
    },
  );

  server.registerTool(
    'navigate_frame',
    { title: 'Navigate frame', description: 'Point a frame at a view. Saved with the frame, so it comes back there after reloads.', inputSchema: { frame: z.string(), ...VIEW } },
    async ({ frame, ...v }) => {
      const view = viewOf(v);
      h.updateFrame(frame, { view });
      const g = h.guestForFrame(frame);
      if (g && g.readyAt) await h.reapply(g, h.frameById(frame));
      return text(frameSummary(h, h.frameById(frame)));
    },
  );

  server.registerTool(
    'create_frame',
    {
      title: 'Create frame',
      description: 'Add a frame to a page.',
      inputSchema: {
        page: z.string(),
        title: z.string(),
        ...VIEW,
        width: z.number().optional().describe('css px, default 1600'),
        height: z.number().optional().describe('css px, default 900'),
        scenario: z.string().optional().describe('default "live"'),
      },
    },
    async ({ page, title, width, height, scenario, ...v }) => {
      const view = viewOf(v);
      const f = h.addFrame({ page, title, view, w: width || 1600, h: height || 900, scenario: scenario || 'live' });
      return text(frameSummary(h, f));
    },
  );

  server.registerTool(
    'update_frame',
    {
      title: 'Update frame',
      description: 'Move, resize, retitle or change the scenario of a frame.',
      inputSchema: { frame: z.string(), title: z.string().optional(), x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(), scenario: z.string().optional() },
    },
    async ({ frame, title, x, y, width, height, scenario }) => {
      const patch = {};
      if (title !== undefined) patch.title = title;
      if (x !== undefined) patch.x = x;
      if (y !== undefined) patch.y = y;
      if (width !== undefined) patch.w = width;
      if (height !== undefined) patch.h = height;
      if (scenario !== undefined) {
        h.addScenario(scenario);
        patch.scenario = scenario;
      }
      return text(frameSummary(h, h.updateFrame(frame, patch)));
    },
  );

  server.registerTool('capture_studio', { title: 'Capture studio', description: 'Screenshot the whole studio window: canvas, rails and inspector as the user sees them.', inputSchema: {} }, async () => {
    const png = await h.captureStudio();
    return { content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] };
  });

  server.registerTool('remove_frame', { title: 'Remove frame', description: 'Take a frame off the canvas.', inputSchema: { frame: z.string() } }, async ({ frame }) => {
    h.removeFrame(frame);
    return text(`removed ${frame}`);
  });

  server.registerTool('reload_frame', { title: 'Reload frame', description: 'Reload a live frame\'s renderer.', inputSchema: { frame: z.string() } }, async ({ frame }) => {
    const g = h.guestForFrame(frame);
    if (!g) return text(`${frame} is asleep, nothing to reload`);
    g.wc.reloadIgnoringCache();
    return text(`reloading ${frame}`);
  });

  const STEP = z
    .object({
      hover: z.string().optional().describe('css selector to move the mouse over'),
      click: z.string().optional().describe('css selector to click'),
      rightClick: z.string().optional().describe('css selector to right click'),
      index: z.number().optional().describe('which match of the selector, default 0'),
      mods: z.array(z.enum(['shift', 'control', 'alt', 'meta'])).optional(),
      key: z.string().optional().describe('a key like F2, Enter, Escape, Delete, ArrowDown'),
      type: z.string().optional().describe('text typed into the focused element'),
      send: z.array(z.any()).optional().describe('[channel, ...args] sent to the renderer as if from main'),
      eval: z.string().optional().describe('js run in the frame, awaited'),
      wait: z.number().optional().describe('ms'),
      move: z.literal('away').optional().describe('mouse to the top left corner'),
    })
    .describe('one step: exactly one of hover, click, rightClick, key, type, send, eval, wait, move');

  server.registerTool(
    'interact',
    {
      title: 'Interact',
      description: 'Real mouse and keyboard input in a live frame, in order: hover, click, right click (with modifiers), keys, typing, plus ipc sends and js. Unlike evaluate_in_frame clicks, :hover and the app\'s own handlers behave as with a real mouse. Not saved with the frame; for that put a state on it with navigate_frame.',
      inputSchema: { frame: z.string(), steps: z.array(STEP) },
    },
    async ({ frame, steps }) => {
      const g = await ensureLive(h, frame);
      await h.runSteps(g, steps);
      return text(`ran ${steps.length} step${steps.length === 1 ? '' : 's'} in ${frame}`);
    },
  );

  server.registerTool(
    'list_views',
    {
      title: 'List views',
      description: 'Every screen a frame can show (route, settings section, player, overlays) and the states a frame can be put in on top (interaction like hover or context menu, app events like update available). Pass a view to create_frame or navigate_frame, states as their states list.',
      inputSchema: {},
    },
    async () => text({ views: h.doc.catalog.views, states: h.doc.catalog.states }),
  );

  server.registerTool(
    'demo_cast',
    {
      title: 'Demo cast',
      description: 'Real people in frames (discord participants, the account, share and feed users) shown under made up names and avatars, in every frame and capture. Read the mapping, turn it on or off, keep or swap your own name, or rename one person.',
      inputSchema: {
        on: z.boolean().optional(),
        self: z.boolean().optional().describe('swap the signed in account too'),
        rename: z.object({ id: z.string(), name: z.string() }).optional(),
      },
    },
    async (args) => {
      const st = Object.keys(args).length ? h.setCast(args) : h.castState();
      // ids and made up names only, the real names stay out of agent transcripts
      return text({ on: st.on, self: st.self, people: st.people.map((p) => ({ id: p.id, name: p.name, self: p.id === st.selfId })) });
    },
  );

  server.registerTool(
    'scenario_traits',
    {
      title: 'Scenario traits',
      description: "Read or set what a scenario starts from: library real/few/empty, account in/out, network online/offline, experiments forced on (ids, empty list for all off). Setting restarts the scenario's backend and reloads its frames. Nothing is written to the real library.",
      inputSchema: {
        scenario: z.string().describe('scenario name, created when missing'),
        library: z.enum(['real', 'few', 'empty']).optional(),
        account: z.enum(['in', 'out']).optional(),
        network: z.enum(['online', 'offline']).optional(),
        experiments: z.array(z.string()).optional(),
      },
    },
    async ({ scenario, ...t }) => {
      if (!Object.keys(t).length) return text({ scenario, traits: h.doc.traits[scenario] || {}, options: h.doc.catalog.traits, experiments: h.doc.catalog.experiments });
      h.addScenario(scenario);
      return text({ scenario, traits: await h.setTraits(scenario, { ...(h.doc.traits[scenario] || {}), ...t }) });
    },
  );

  server.registerTool(
    'scenario_state',
    {
      title: 'Scenario state',
      description: "What a scenario faked so far: writes that went to its overlay instead of disk, and what the guards blocked (processes, network, pipes).",
      inputSchema: { scenario: z.string().optional().describe('default "live"') },
    },
    async ({ scenario }) => text(await h.backendState(scenario || 'live')),
  );

  server.registerTool(
    'reset_scenario',
    { title: 'Reset scenario', description: 'Drop every fake change in a scenario and reload its frames on the real library again.', inputSchema: { scenario: z.string() } },
    async ({ scenario }) => {
      await h.restartScenario(scenario, true);
      return text(`reset ${scenario}`);
    },
  );

  server.registerTool(
    'fake_clips',
    {
      title: 'Fake clips',
      description:
        "Fake clips in a scenario, for states the real library doesn't have. A fake clip points at a real video (nothing is copied) with its own name, date and favorite, and keeps the source's game and tags. op list: fake clips so far. clips: recent clips with their file names, to use as source. add: one clip. generate: count random ones dated over the last spanHours, longNames for name overflow. remove: one fake by file. info: one clip's name, date, favorite, tags, game and people in the call (ids). edit: any of those on any clip, real ones too, it lands in the overlay. games: game ids to pass to edit. people: ids for edit, with made up names. friend: a made up friend by name. Frames of the scenario reload after a change.",
      inputSchema: {
        scenario: z.string().optional().describe('default "live"'),
        op: z.enum(['list', 'clips', 'add', 'generate', 'remove', 'info', 'edit', 'games', 'people', 'friend']),
        source: z.string().optional().describe('add: clip file name from op clips, or an absolute .mp4/.mov/.avi path'),
        name: z.string().optional().describe('add, edit: shown name. friend: the made up name'),
        date: z.string().optional().describe('add: ISO date, default now'),
        favorite: z.boolean().optional(),
        count: z.number().optional().describe('generate, default 6'),
        spanHours: z.number().optional().describe('generate, default 3'),
        longNames: z.boolean().optional(),
        file: z.string().optional().describe('remove, info, edit: the clip file'),
        tags: z.array(z.string()).optional().describe('edit: the whole tag list'),
        game: z.string().nullable().optional().describe('edit: a game id from op games, null for none'),
        people: z.array(z.string()).optional().describe('edit: everyone in the call, ids from op people'),
        channel: z.string().optional().describe('edit: voice channel name, info and edit only say whether one is set'),
        limit: z.number().optional().describe('clips, default 300'),
      },
    },
    async ({ scenario, op, ...args }) => {
      const value = await h.scenarioData(scenario || 'live', op, args);
      if (op === 'info' || op === 'edit') {
        // the voice channel name is the user's own data, agents get whether there is one
        const { channel, ...rest } = value;
        return text({ ...rest, channel: channel ? 'set' : null });
      }
      if (op !== 'people') return text(value);
      // real gamertags stay out of agent transcripts, same as demo_cast
      const named = new Map(h.castState().people.map((p) => [p.id, p.name]));
      return text(value.map((p, i) => ({ id: p.id, name: p.id.startsWith('studio-') ? p.global_name : named.get(p.id) || `person ${i + 1}`, clips: p.count })));
    },
  );

  // what the user points at: the element picked in the studio, comments and requests on elements

  const elementBrief = (info) =>
    info && {
      path: info.path,
      tag: info.tag,
      classes: info.classes,
      text: info.text,
      components: info.components,
      source: info.source,
      ownerSource: info.ownerSource,
      rect: info.rect,
      // writable rules first: those come from a css file, tailwind's generated ones do not
      rules: (info.rules || []).slice(0, 8).map((r) => ({ selector: r.selector, file: r.file, media: r.media, decls: r.decls.map((d) => `${d.name}: ${d.value}`) })),
      computed: info.computed,
    };

  server.registerTool(
    'get_selection',
    {
      title: 'Get selection',
      description: 'The element the user selected in the studio (Inspect tool), plus any more picked with shift under also: its frame, React component chain, JSX source file:line, matched CSS rules with their files, computed styles, and a crop of it. Use this when the user says "this", "the selected element" or "what I picked".',
      inputSchema: {},
    },
    async () => {
      const sel = h.selection();
      if (!sel) return text('nothing selected. ask the user to pick an element with the Inspect tool (I)');
      const also = (sel.more || []).map(elementBrief);
      const content = [{ type: 'text', text: JSON.stringify({ frameId: sel.frameId, element: elementBrief(sel.info), ...(also.length ? { also } : {}) }, null, 1) }];
      const png = await h.cropElement(sel.frameId, sel.info.rect);
      if (png) content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
      return { content };
    },
  );

  server.registerTool(
    'list_requests',
    {
      title: 'List requests',
      description: 'Comments and agent requests the user pinned to elements in the studio. Open ones are work for you; each comes with the element, its source and a prompt.',
      inputSchema: { status: z.enum(['open', 'resolved', 'all']).optional().describe('default open') },
    },
    async ({ status }) => {
      const want = status || 'open';
      const list = h.comments.all().filter((c) => want === 'all' || c.status === want);
      return text(list.map((c) => ({ id: c.id, kind: c.kind, status: c.status, frameId: c.frameId, text: c.text, replies: c.replies, prompt: h.promptFor(c) })));
    },
  );

  server.registerTool(
    'get_request',
    { title: 'Get request', description: 'One comment or request with its element details and the crop the user saw.', inputSchema: { id: z.string() } },
    async ({ id }) => {
      const c = h.comments.get(id);
      if (!c) throw new Error(`no request ${id}`);
      const content = [{ type: 'text', text: JSON.stringify({ ...c, element: elementBrief(c.element), prompt: h.promptFor(c) }, null, 1) }];
      if (c.crop) {
        try {
          content.push({ type: 'image', data: require('fs').readFileSync(c.crop).toString('base64'), mimeType: 'image/png' });
        } catch (_) {}
      }
      return { content };
    },
  );

  server.registerTool(
    'resolve_request',
    { title: 'Resolve request', description: 'Mark a comment or request done, optionally with a short note the user sees in the studio.', inputSchema: { id: z.string(), note: z.string().optional() } },
    async ({ id, note }) => {
      if (note) h.comments.reply(id, note, 'agent');
      h.comments.update(id, { status: 'resolved' });
      return text(`resolved ${id}`);
    },
  );

  server.registerTool(
    'reply_request',
    { title: 'Reply to request', description: 'Answer a comment or request in the studio without resolving it, e.g. to ask a question.', inputSchema: { id: z.string(), text: z.string() } },
    async ({ id, text: body }) => {
      h.comments.reply(id, body, 'agent');
      return text(`replied to ${id}`);
    },
  );

  server.registerTool(
    'set_css',
    {
      title: 'Set CSS',
      description: 'Set or remove one declaration in a rule of a renderer .css file, edited in place. Goes in the studio journal so the user can undo it there; live frames update over hmr. An empty value removes the declaration.',
      inputSchema: {
        file: z.string().describe('absolute path or repo relative, under src/renderer'),
        selector: z.string().describe('the rule selector exactly as a rule in that file'),
        media: z.string().optional().describe('media condition when the rule sits in an @media block, e.g. "(max-width: 900px)"'),
        prop: z.string(),
        value: z.string(),
      },
    },
    async ({ file, selector, media, prop, value }) => {
      const abs = require('path').isAbsolute(file) ? file : require('path').join(h.source.REPO, file);
      return text(h.source.setCss({ file: abs, selector, media, prop, value, by: 'agent' }));
    },
  );

  server.registerTool(
    'studio_metrics',
    {
      title: 'Studio metrics',
      description: 'Memory (working set, MB) and cpu per studio process: each running app copy with the frame it shows, each scenario backend, and the studio window itself. For checking what the guest pool costs.',
      inputSchema: {},
    },
    async () => text(await h.metrics()),
  );

  server.registerTool(
    'evaluate_in_studio',
    {
      title: 'Evaluate in studio',
      description: "Run JavaScript in the studio's own ui (the canvas window, not a frame). window.studio is its bridge to the host. For driving or checking the studio itself.",
      inputSchema: { script: z.string() },
    },
    async ({ script }) => {
      const value = await h.studioEval(script);
      return text(value === undefined ? 'undefined' : value);
    },
  );

  server.registerTool(
    'undo_edit',
    { title: 'Undo edit', description: 'Undo (or redo, if already undone) one journal entry by id. Refuses when the file changed since that edit.', inputSchema: { id: z.string().describe('journal entry id from the journal tool') } },
    async ({ id }) => text(h.source.undo(id)),
  );

  server.registerTool('list_tokens', { title: 'List tokens', description: 'CSS custom properties from @theme and :root in the renderer css, with file and line.', inputSchema: {} }, async () => text(h.source.tokens()));

  server.registerTool(
    'journal',
    { title: 'Edit journal', description: 'Recent design edits written to the source from the studio (by the user or an agent), newest first, and the checkpoints.', inputSchema: {} },
    async () => {
      const j = h.source.entries();
      return text({ entries: j.entries.slice(0, 40).map(({ id, at, file, kind, summary, by, undone, line }) => ({ id, at: new Date(at).toISOString(), file, line, kind, summary, by, undone: Boolean(undone) })), checkpoints: j.checkpoints.map(({ id, at, name }) => ({ id, at: new Date(at).toISOString(), name })) });
    },
  );

  return server;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1 << 20) {
        reject(new Error('body over 1 MB'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : undefined);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function start(h) {
  const srv = http.createServer(async (req, res) => {
    if (req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    if (!req.url || !req.url.startsWith('/mcp')) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    try {
      const body = await readBody(req);
      // stateless: a server and transport per request, the studio state lives in the host anyway
      const server = build(h);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: error.message }, id: null }));
    }
  });
  srv.on('error', (error) => console.warn(`studio mcp: ${error.message}`));
  srv.listen(PORT, '127.0.0.1', () => console.log(`studio mcp on http://127.0.0.1:${PORT}/mcp`));
  return srv;
}

module.exports = { start };
