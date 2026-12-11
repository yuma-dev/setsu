'use strict';
// mcp server for agents (t3 threads, claude code): see, drive and capture studio frames.
// http on 127.0.0.1 only, requests carrying an Origin are refused so no web page can reach it.
//   claude mcp add --transport http setsu-studio http://127.0.0.1:47830/mcp

const http = require('http');
const { nativeImage } = require('electron');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const PORT = Number(process.env.STUDIO_MCP_PORT || 47830);
// a live frame's view needs a moment after navigation before a capture means anything
const SETTLE_MS = 1500;
const MCP_IMAGE_WIDTH = 1400;

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });

function frameSummary(h, f) {
  const g = h.guestForFrame(f.id);
  return { id: f.id, page: f.page, title: f.title, view: f.view, scenario: f.scenario, size: `${f.w}x${f.h}`, live: Boolean(g), ready: Boolean(g && g.readyAt), capturedAt: f.capturedAt || null };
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
  route: z.enum(['library', 'feed', 'playtime', 'settings', 'profile']).describe('app route'),
  section: z.string().optional().describe('settings section id, e.g. "audio" or "clipdip-video"'),
  userId: z.string().optional().describe('profile user id for route "profile"'),
  clip: z.union([z.number(), z.string()]).optional().describe('open the player on this clip: index in newest-first order, or an originalName'),
  run: z.string().optional().describe('JS run in the frame once the view is up, e.g. "__showOnboarding()". Saved with the frame'),
};

function build(h) {
  const server = new McpServer(
    { name: 'setsu-studio', version: '0.1.0' },
    {
      instructions:
        "Setsu's design studio. Frames are live copies of the real Setsu renderer on the user's real library, read only: anything done inside a frame (renames, tags, settings, deletes) lands in that frame's scenario overlay and never on disk. Pages group frames by area. Capture a frame to see it; evaluate_in_frame runs JS in its renderer (window.clips is the app's ipc facade).",
    },
  );

  server.registerTool('list_pages', { title: 'List pages', description: 'The canvas pages and how many frames each has.', inputSchema: {} }, async () =>
    text(h.doc.pages.map((p) => ({ id: p.id, title: p.title, frames: h.doc.frames.filter((f) => f.page === p.id).length, ...(p.later ? { later: p.later } : {}) }))),
  );

  server.registerTool(
    'list_frames',
    { title: 'List frames', description: 'Frames on the canvas with their view, scenario, size and whether they are live right now.', inputSchema: { page: z.string().optional().describe('only this page') } },
    async ({ page }) => text(h.doc.frames.filter((f) => !page || f.page === page).map((f) => frameSummary(h, f))),
  );

  server.registerTool(
    'capture_frame',
    {
      title: 'Capture frame',
      description: 'Screenshot a frame. Wakes it first if it is asleep, which takes a few seconds while the app boots.',
      inputSchema: { frame: z.string().describe('frame id') },
    },
    async ({ frame }) => {
      await ensureLive(h, frame);
      // the ui does the capture: it puts the frame at 1:1 for a moment so the shot is sharp
      await h.askUi('capture', { frameId: frame }, 30000);
      let img = nativeImage.createFromPath(h.capturePath(frame));
      if (img.getSize().width > MCP_IMAGE_WIDTH) img = img.resize({ width: MCP_IMAGE_WIDTH, quality: 'best' });
      return { content: [{ type: 'image', data: img.toPNG().toString('base64'), mimeType: 'image/png' }] };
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
    async ({ frame, route, section, userId, clip, run }) => {
      const view = { route, ...(section ? { section } : {}), ...(userId ? { userId } : {}), ...(clip !== undefined ? { clip } : {}), ...(run ? { run } : {}) };
      h.updateFrame(frame, { view });
      const g = h.guestForFrame(frame);
      if (g && g.readyAt) await h.applyView(g, view);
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
    async ({ page, title, route, section, userId, clip, run, width, height, scenario }) => {
      const view = { route, ...(section ? { section } : {}), ...(userId ? { userId } : {}), ...(clip !== undefined ? { clip } : {}), ...(run ? { run } : {}) };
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
