'use strict';
// design studio host: the canvas window, the webview guests that run the real renderer, and the
// router that sends each guest's ipc to the backend of its scenario. started by design/run.mjs.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, protocol, session, net, shell, clipboard, nativeImage, screen } = require('electron');
const { spawn } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');
const { Readable } = require('stream');
const { Backend } = require('./backend.cjs');
const catalog = require('./catalog.cjs');
const files = require('./files.cjs');
const source = require('./source.cjs');
const comments = require('./comments.cjs');
const watch = require('./watch.cjs');

const REPO = path.resolve(__dirname, '..', '..');
const LOCAL = path.join(REPO, 'design', 'local');
const RENDERER_URL = process.env.STUDIO_RENDERER_URL || 'http://127.0.0.1:5173';
const UI_URL = process.env.STUDIO_UI_URL || 'http://127.0.0.1:5174';
const PRELOAD = path.join(REPO, 'design', 'guest', 'preload.cjs');
const PICKER = path.join(REPO, 'design', 'guest', 'picker.js');
const CAST = path.join(REPO, 'design', 'guest', 'cast.js');
const PICK_TAG = '__studio__';
const REAL_PROFILE = path.join(app.getPath('appData'), 'Clips');
const CAPTURES = path.join(LOCAL, 'captures');
const DOC_PATH = path.join(LOCAL, 'canvas.json');
const SOURCES_PATH = path.join(LOCAL, 'sources.json');
let sources = files.readSources(SOURCES_PATH);
// T3's approval page in a window of its own, signed in with the paired session's cookie. the
// redirect to the studio's loopback ends it
let t3Window = null;
async function openT3Approval(url, st) {
  if (!st.cookie) return shell.openExternal(url);
  const ses = session.fromPartition('persist:t3');
  for (const pair of st.cookie.split('; ')) {
    const i = pair.indexOf('=');
    await ses.cookies.set({ url: st.origin || new URL(url).origin, name: pair.slice(0, i), value: pair.slice(i + 1), httpOnly: true });
  }
  if (t3Window && !t3Window.isDestroyed()) t3Window.close();
  t3Window = new BrowserWindow({ width: 560, height: 720, title: 'Connect the studio to T3 Code', parent: win || undefined, autoHideMenuBar: true, webPreferences: { partition: 'persist:t3' } });
  t3Window.webContents.on('did-navigate', (_e, to) => {
    if (/^http:\/\/127\.0\.0\.1:\d+\/callback/.test(to)) setTimeout(() => t3Window && !t3Window.isDestroyed() && t3Window.close(), 1200);
  });
  const code = await t3.signInCode();
  // the page is react, so the value goes through the native setter and an input event
  if (code) {
    t3Window.webContents.on('did-finish-load', () => {
      t3Window.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 50; i++) {
          const el = document.querySelector('input[placeholder="Paste a code"]') || document.querySelector('form input[type="text"], form input:not([type])');
          if (el) {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(code)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        return false;
      })()`).catch(() => {});
    });
  }
  t3Window.loadURL(url);
}
const t3 = require('./t3.cjs').makeT3({ statePath: path.join(LOCAL, 't3.json'), openExternal: (url, st) => openT3Approval(url, st) });
const agent = require('./agent.cjs').makeAgent({ t3, repo: REPO, capturesDir: CAPTURES, frameById: (id) => frameById(id), comments });
// a thread opened in T3's own web app, signed in with the paired session
let threadWindow = null;
function openThread(link) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(link || '')) throw new Error('not a local T3 link');
  if (!threadWindow || threadWindow.isDestroyed()) {
    threadWindow = new BrowserWindow({ width: 1100, height: 820, title: 'T3 Code', autoHideMenuBar: true, webPreferences: { partition: 'persist:t3' } });
  }
  threadWindow.loadURL(link);
  threadWindow.focus();
}
const CHANNELS_PATH = path.join(LOCAL, 'channels.json');
// the app plays its boot sound on every load; a wall of frames booting at once is noise
const BOOT_MUTE_MS = 5000;
// one sound setting for the whole studio, on or off and a volume, set only from the top bar and
// kept across launches. app frames follow on and off, everything the studio plays itself (pages,
// videos, the motion editor, sound previews) follows both
const SOUND_PATH = path.join(LOCAL, 'sound.json');
let sound = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(SOUND_PATH, 'utf8'));
    return { on: Boolean(j.on), volume: Number.isFinite(j.volume) ? Math.min(1, Math.max(0, j.volume)) : 0.8 };
  } catch (_) {
    return { on: false, volume: 0.8 };
  }
})();
// how long the unanimated reveal takes to settle before the frame counts as ready
const REVEAL_SETTLE_MS = 300;
// longest wait for a switched view's on-screen images before it counts as ready
const SETTLE_CAP_MS = 350;
const RAF_CAP_MS = 80;

app.setPath('userData', path.join(LOCAL, 'host'));
protocol.registerSchemesAsPrivileged([
  { scheme: 'studio', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  // mockups and promos from local/sources.json. standard so their relative css, fonts and scripts
  // resolve, stream for video seeking
  { scheme: 'studio-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // frames' file:// goes through serveFile, and the player's hover scrub video loads it with
  // crossOrigin anonymous, which chromium refuses for a scheme outside its cors list
  { scheme: 'file', privileges: { supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let win = null;
const backends = new Map();
const guests = new Map(); // webContents id -> { wc, scenario, frameId, readyAt }
const sessions = new Map(); // session storagePath -> scenario
const scenarioSessions = new Map(); // scenario -> Set of sessions
const partitions = new Map(); // scenario:frame -> partition name
const routed = new Set();
const blockedRequests = [];
// the canvas tool, mirrored into every frame's picker
let tool = 'use';
// last element picked in any frame, for get_selection over mcp
let selection = null;
// privacy mask, applied in every frame. avatars come from discord's cdn
const MASK_PATH = path.join(LOCAL, 'mask.json');
const DEFAULT_MASK = ['img[src*="cdn.discordapp.com"]', 'img[src*="/avatars/"]'];
let mask = (() => {
  try {
    return JSON.parse(fs.readFileSync(MASK_PATH, 'utf8'));
  } catch (_) {
    return { on: false, selectors: DEFAULT_MASK };
  }
})();
function setMask(next) {
  mask = { on: Boolean(next.on), selectors: [...new Set((next.selectors || []).map(String).filter(Boolean))] };
  fs.mkdirSync(LOCAL, { recursive: true });
  fs.writeFileSync(MASK_PATH, JSON.stringify(mask, null, 1));
  for (const g of guests.values()) applyMask(g);
  return mask;
}
function applyMask(g) {
  if (!g.wc.isDestroyed()) g.wc.executeJavaScript(`window.__studio && window.__studio.setMask(${JSON.stringify(mask.on)}, ${JSON.stringify(mask.selectors)})`).catch(() => {});
}

// demo cast: every real person a frame shows gets one made up name and colour, the same in every
// frame and every session. frames report who they found, the mapping lives here
const CAST_PATH = path.join(LOCAL, 'cast.json');
const DEMO_NAMES = ['Nova', 'Pixel', 'Juno', 'Kestrel', 'Rook', 'Mochi', 'Vex', 'Ember', 'Atlas', 'Wren', 'Sable', 'Orbit', 'Tofu', 'Quill', 'Lumen', 'Basil', 'Cinder', 'Echo', 'Fable', 'Glint', 'Haze', 'Indigo', 'Jinx', 'Koda', 'Lark', 'Miso', 'Nimbus', 'Onyx', 'Pico', 'Rumble', 'Sprout', 'Talon', 'Umbra', 'Vesper', 'Waffle', 'Yeti', 'Zephyr', 'Bramble', 'Comet', 'Dune'];
let cast = (() => {
  try {
    return { on: false, self: true, people: {}, ...JSON.parse(fs.readFileSync(CAST_PATH, 'utf8')) };
  } catch (_) {
    return { on: false, self: true, people: {}, selfId: null };
  }
})();
const hueOf = (id) => {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
};
function saveCast() {
  fs.mkdirSync(LOCAL, { recursive: true });
  fs.writeFileSync(CAST_PATH, JSON.stringify(cast, null, 1));
}
function castFor() {
  const people = Object.entries(cast.people)
    .filter(([id]) => cast.self || id !== cast.selfId)
    .map(([id, p]) => ({ id, names: p.names, name: p.name, hue: p.hue }));
  return { on: cast.on, people };
}
function applyCast(g) {
  if (!g.wc.isDestroyed()) g.wc.executeJavaScript(`window.__studioCast && window.__studioCast.set(${JSON.stringify(castFor())})`).catch(() => {});
}
function pushCast(retake) {
  for (const g of guests.values()) applyCast(g);
  toUi('studio:cast', castState());
  // captures show whatever names were on screen, they are retaken like after a source edit
  if (retake) toUi('studio:source-changed', { at: Date.now() });
}
function castState() {
  return { on: cast.on, self: cast.self, selfId: cast.selfId, people: Object.entries(cast.people).map(([id, p]) => ({ id, ...p })).sort((a, b) => a.name.localeCompare(b.name)) };
}
function learnPeople(list, selfId) {
  let changed = false;
  if (selfId && cast.selfId !== String(selfId)) {
    cast.selfId = String(selfId);
    changed = true;
  }
  const used = new Set(Object.values(cast.people).map((p) => p.name));
  for (const { id, names } of list || []) {
    const key = String(id);
    // made up friends from the data tab are already fake
    if (key.startsWith('studio-')) continue;
    const cur = cast.people[key];
    if (cur) {
      const more = (names || []).filter((n) => !cur.names.includes(n));
      if (more.length) {
        cur.names.push(...more);
        changed = true;
      }
      continue;
    }
    // deterministic start, then the next free name, so two people never share one
    let i = hueOf(key) % DEMO_NAMES.length;
    let name = DEMO_NAMES[i];
    for (let n = 0; used.has(name) && n < DEMO_NAMES.length; n++) name = DEMO_NAMES[(i = (i + 1) % DEMO_NAMES.length)];
    if (used.has(name)) name = `${DEMO_NAMES[hueOf(key) % DEMO_NAMES.length]} ${used.size}`;
    used.add(name);
    cast.people[key] = { name, names: [...new Set(names || [])], hue: hueOf(key) };
    changed = true;
  }
  if (!changed) return;
  saveCast();
  pushCast(cast.on);
}
function setCast(next) {
  if (typeof next.on === 'boolean') cast.on = next.on;
  if (typeof next.self === 'boolean') cast.self = next.self;
  if (next.rename && cast.people[next.rename.id] && String(next.rename.name || '').trim()) cast.people[next.rename.id].name = String(next.rename.name).trim();
  saveCast();
  pushCast(true);
  return castState();
}

// canvas document

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

const saved = readJson(DOC_PATH, { frames: {}, added: [], removed: [], scenarios: ['live'] });
const doc = {
  pages: catalog.PAGES,
  scenarios: saved.scenarios && saved.scenarios.length ? saved.scenarios : ['live'],
  traits: saved.traits || {},
  frames: [],
  catalog: null,
};

function buildCatalog() {
  doc.catalog = { views: catalog.views(), states: catalog.STATES.map(({ id, group, label, routes }) => ({ id, group, label, routes: routes || null })), traits: catalog.TRAITS, experiments: catalog.experiments() };
}
buildCatalog();

// a scenario's traits as the backend reads them (backend/entry.cjs applyTraits)
function traitsFor(name) {
  const t = doc.traits[name] || {};
  return {
    library: t.library || 'real',
    signedOut: t.account === 'out',
    offline: t.network === 'offline',
    ...(Array.isArray(t.experiments) ? { experiments: t.experiments } : {}),
  };
}

function setTraits(name, next) {
  if (!doc.scenarios.includes(name)) throw new Error(`no scenario ${name}`);
  const clean = {};
  for (const [k, def] of Object.entries(catalog.TRAITS)) if (next[k] && def.options.some((o) => o.id === next[k])) clean[k] = next[k];
  if (Array.isArray(next.experiments)) clean.experiments = next.experiments.map(String);
  doc.traits[name] = clean;
  saved.traits = doc.traits;
  saveDoc();
  pushDoc();
  return restartScenario(name, false).then(() => clean);
}

// a release note in the corner of a real library frame, read from the setsu-messages clone the
// way the app's designer previews a draft (setFeedOverride, setMediaOverride, showInCorner).
// open also expands the first details block, after the typing dots are gone
function noteRun(dir, version, open) {
  return `const repo = await import('/messages/designer/repo.ts');
const feed = await import('/messages/feed.ts');
const corner = await import('/messages/Corner.tsx');
const dir = ${JSON.stringify(dir)};
const draft = repo.readDraft(dir);
feed.setFeedOverride(draft);
feed.setMediaOverride((src) => repo.localMedia(dir, src));
const note = draft.notes.find((n) => n.version === ${JSON.stringify(version)});
for (let i = 0; i < 50 && !document.querySelector('.msg-corner'); i++) {
  corner.showInCorner([{ id: 'studio-note', kind: 'notes', notes: [note] }]);
  await new Promise((r) => setTimeout(r, 100));
}
// the card types for a moment before the text shows
await new Promise((r) => setTimeout(r, 300));
for (let i = 0; i < 60 && document.querySelector('.msg-corner .msg-typing'); i++) await new Promise((r) => setTimeout(r, 100));
await new Promise((r) => setTimeout(r, 400));
${open ? "document.querySelector('.msg-corner .msg-details-sum[aria-expanded=false]')?.click(); await new Promise((r) => setTimeout(r, 600));" : ''}`;
}

function noteFrames() {
  const out = [];
  for (const s of sources.filter((x) => x.notes)) {
    const feedPath = path.join(s.dir, 'feed.json');
    let feed;
    try {
      feed = JSON.parse(fs.readFileSync(feedPath, 'utf8'));
    } catch (_) {
      continue;
    }
    const at = fs.statSync(feedPath).mtimeMs;
    for (const n of feed.notes || []) {
      const v = String(n.version);
      const box = { key: s.id, title: s.label || 'release notes' };
      const group = { key: `${s.id}/v${v}`, title: `v${v}` };
      out.push({ id: `note-${v}`, page: s.page, title: `v${v}`, view: { route: 'library', run: noteRun(s.dir, v, false) }, w: 1600, h: 900, scenario: 'live', note: v, feedAt: at, box, group });
      out.push({ id: `note-${v}-open`, page: s.page, title: `v${v}, first details open`, view: { route: 'library', run: noteRun(s.dir, v, true) }, w: 1600, h: 900, scenario: 'live', note: v, feedAt: at, box, group });
    }
  }
  return out;
}

const HTML_POSTER_FROM = 1797079163416;
// page and video stills before this came from a window windows had clamped to the screen, a
// 1080x1920 page was cut to 1080x1032
const FILE_FIT_FROM = 1797381000000;
// bumped when catalog.arrange lays pages out differently, every boxed page gets tidied once
const LAYOUT = 2;
function buildFrames() {
  const removed = new Set(saved.removed || []);
  const frames = [...catalog.defaultFrames(), ...noteFrames(), ...files.framesFor(sources), ...(saved.added || [])].filter((f) => !removed.has(f.id));
  for (const f of frames) {
    const fresh = { file: f.file, view: f.view };
    Object.assign(f, saved.frames[f.id] || {});
    // the file and the note text come from disk, a saved copy of them would be old
    if (fresh.file) f.file = fresh.file;
    if (f.note) f.view = { ...(f.view || {}), run: fresh.view.run };
    // an edited mockup or draft makes the capture old. page stills before HTML_POSTER_FROM were
    // taken at the first frame, which is empty for most compositions
    const at = Math.max((f.file && f.file.mtime) || f.feedAt || 0, f.file && f.file.kind === 'html' ? HTML_POSTER_FROM : 0, f.file && f.file.kind !== 'image' ? FILE_FIT_FROM : 0);
    if (at > (f.changedAt || 0)) f.changedAt = at;
  }
  doc.frames = catalog.layout(frames);
  // a page whose boxes changed (a file or a group came, went or moved) is laid out again box by box,
  // so a piece an agent adds to never ends up as frames lying round the page
  saved.pageSig = saved.pageSig || {};
  for (const page of new Set(doc.frames.filter((f) => f.box).map((f) => f.page))) {
    const sig = `${LAYOUT}|` + doc.frames.filter((f) => f.page === page).map((f) => `${f.id}:${f.group ? f.group.key : f.box ? f.box.key : ''}${f.caption ? ':c' : ''}`).join('|');
    if (saved.pageSig[page] === sig) continue;
    saved.pageSig[page] = sig;
    tidy(page);
  }
}

// every frame of a page back to its spot from catalog.arrange: boxes in source order, groups inside
function tidy(page) {
  const list = doc.frames.filter((f) => f.page === page);
  const spots = catalog.arrange(list);
  for (const f of list) {
    const at = spots.get(f);
    if (!at) continue;
    f.x = at.x;
    f.y = at.y;
    const added = (saved.added || []).find((a) => a.id === f.id);
    if (added) Object.assign(added, at);
    else saved.frames[f.id] = { ...(saved.frames[f.id] || {}), ...at };
  }
  saveDoc();
}

let saveTimer = null;
function saveDoc() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(LOCAL, { recursive: true });
    fs.writeFileSync(DOC_PATH, JSON.stringify(saved, null, 1));
  }, 300);
}
// after saveDoc's timer exists, a tidy on the first build saves
buildFrames();

function pushDoc() {
  if (win && !win.isDestroyed()) win.webContents.send('studio:doc', doc);
}

function frameById(id) {
  return doc.frames.find((f) => f.id === id) || null;
}

function updateFrame(id, patch) {
  const f = frameById(id);
  if (!f) throw new Error(`no frame ${id}`);
  // what it shows changed, its capture is of something else now and the sweep retakes it
  if ((patch.view && JSON.stringify(patch.view) !== JSON.stringify(f.view)) || (patch.scenario && patch.scenario !== f.scenario) || (patch.w && patch.w !== f.w) || (patch.h && patch.h !== f.h)) patch = { ...patch, changedAt: Date.now() };
  Object.assign(f, patch);
  const added = (saved.added || []).find((a) => a.id === id);
  if (added) Object.assign(added, patch);
  else saved.frames[id] = { ...(saved.frames[id] || {}), ...patch };
  saveDoc();
  pushDoc();
  return f;
}

function addFrame(def) {
  const base = String(def.id || def.title || 'frame').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'frame';
  let id = base;
  for (let i = 2; frameById(id); i++) id = `${base}-${i}`;
  const f = { scenario: 'live', w: 1600, h: 900, view: { route: 'library' }, ...def, id };
  if (typeof f.x !== 'number') {
    const same = doc.frames.filter((o) => o.page === f.page);
    const bottom = same.reduce((m, o) => Math.max(m, o.y + o.h), 0);
    f.x = 0;
    f.y = same.length ? bottom + 160 : 0;
  }
  saved.removed = (saved.removed || []).filter((r) => r !== id);
  saved.added = [...(saved.added || []), f];
  doc.frames.push(f);
  saveDoc();
  pushDoc();
  return f;
}

function removeFrame(id) {
  doc.frames = doc.frames.filter((f) => f.id !== id);
  saved.added = (saved.added || []).filter((f) => f.id !== id);
  if (!saved.removed.includes(id)) saved.removed.push(id);
  delete saved.frames[id];
  saveDoc();
  pushDoc();
}

// scenarios and backends

const scenarioDir = (name) => path.join(LOCAL, 'scenarios', name);

function backendFor(name) {
  let b = backends.get(name);
  if (b) return b;
  b = new Backend({ name, dir: scenarioDir(name), realProfile: REAL_PROFILE, logDir: path.join(LOCAL, 'logs'), traits: traitsFor(name) });
  b.on('channels', (list) => routeChannels(list));
  b.on('send', (to, channel, args) => {
    // frames reveal themselves on renderer-ready, main's later reveal (with its splash logo) is dropped
    if (channel === 'boot-reveal') return;
    for (const g of guests.values()) {
      if (g.scenario !== name || g.wc.isDestroyed()) continue;
      if (to === '*' || to === g.wc.id) g.wc.send(channel, ...args);
    }
  });
  b.on('relaunch', () => restartScenario(name, false));
  b.on('webrequest', () => {
    for (const ses of scenarioSessions.get(name) || []) installHooks(ses, name);
  });
  b.on('exit', (code) => {
    if (backends.get(name) === b) backends.delete(name);
    if (win && !win.isDestroyed()) win.webContents.send('studio:backend', { scenario: name, state: 'exited', code });
  });
  backends.set(name, b);
  return b;
}

// one partition per frame: chromium keeps zoom per partition and origin, and each frame renders at
// its own zoom factor. localStorage (grid density, boot prefs, last tab...) is copied from the real
// profile each launch, so a frame starts where the app is; changes in a frame last until relaunch
function preparePartition(name, frameId) {
  const key = `${name}:${frameId}`;
  if (partitions.has(key)) return partitions.get(key);
  // one partition per frame that lives across launches, so the http cache (vite deps, thumbnails)
  // stays warm. storage is taken fresh from the real profile once per launch, before the session opens
  const part = partitionName(name, frameId);
  const dir = path.join(app.getPath('userData'), 'Partitions', part);
  for (const sub of ['Local Storage', 'IndexedDB']) {
    const src = path.join(REAL_PROFILE, sub);
    fs.rmSync(path.join(dir, sub), { recursive: true, force: true });
    if (fs.existsSync(src)) {
      try {
        fs.cpSync(src, path.join(dir, sub), { recursive: true });
      } catch (error) {
        console.warn(`studio: could not copy ${sub}: ${error.message}`);
      }
    }
  }
  const ses = session.fromPartition(`persist:${part}`);
  sessions.set(ses.storagePath, name);
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => {
    const local = d.url.startsWith(RENDERER_URL) || d.url.startsWith(RENDERER_URL.replace('http', 'ws'));
    const offline = doc.traits[name] && doc.traits[name].network === 'offline';
    if (local || !/^(https?|wss?):/.test(d.url) || (!offline && /^(GET|HEAD|OPTIONS)$/.test(d.method))) return cb({});
    blockedRequests.push({ scenario: name, method: d.method, url: d.url, t: Date.now() });
    if (blockedRequests.length > 200) blockedRequests.shift();
    cb({ cancel: true });
  });
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));
  if (!scenarioSessions.has(name)) scenarioSessions.set(name, new Set());
  scenarioSessions.get(name).add(ses);
  installHooks(ses, name);
  ses.protocol.handle('file', (req) => serveFile(name, req));
  partitions.set(key, part);
  backendFor(name);
  return part;
}

// the app loads clips, thumbnails and audio as file:// urls. in a frame those go through the
// scenario's overlay the way the backend's fs does, or a thumbnail made for a fake clip would 404.
// ranges are answered here since video seeking needs them

const overlayIndex = new Map(); // scenario -> { mtimeMs, redirects, gone }
function overlayIndexOf(name) {
  const p = path.join(scenarioDir(name), 'overlay', 'index.json');
  let st;
  try {
    st = fs.statSync(p);
  } catch (_) {
    return { redirects: new Map(), gone: new Set() };
  }
  const cached = overlayIndex.get(name);
  if (cached && cached.mtimeMs === st.mtimeMs) return cached;
  const data = readJson(p, {});
  const v = { mtimeMs: st.mtimeMs, redirects: new Map(Object.entries(data.redirects || {})), gone: new Set(data.gone || []) };
  overlayIndex.set(name, v);
  return v;
}

// same order as cow-fs readTarget: redirect, overlay copy, deleted, real file
function overlayTarget(name, abs) {
  const idx = overlayIndexOf(name);
  const k = abs.toLowerCase();
  const r = idx.redirects.get(k);
  if (r) return r;
  const parsed = path.parse(abs);
  const up = path.join(scenarioDir(name), 'overlay', 'files', parsed.root.replace(/[:\\/]+/g, '') || 'root', abs.slice(parsed.root.length));
  if (fs.existsSync(up)) return up;
  for (let p = k; ; ) {
    if (idx.gone.has(p)) return null;
    const d = path.dirname(p);
    if (d === p) break;
    p = d;
  }
  return abs;
}

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.json': 'application/json', '.txt': 'text/plain', '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
};

function serveFile(name, req) {
  let abs;
  try {
    abs = fileURLToPath(req.url.replace(/[?#].*$/, ''));
  } catch (_) {
    return new Response('bad file url', { status: 400 });
  }
  return sendFile(overlayTarget(name, abs), req);
}

// byte ranges answered here, chromium only seeks a video or audio element when it gets a 206
function sendFile(file, req) {
  let st;
  try {
    st = file && fs.statSync(file);
  } catch (_) {}
  if (!st || !st.isFile()) return new Response('not found', { status: 404 });
  const headers = { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (m && st.size > 0) {
    let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${st.size}` } });
    const body = Readable.toWeb(fs.createReadStream(file, { start, end }));
    return new Response(body, { status: 206, headers: { ...headers, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${st.size}` } });
  }
  if (req.method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(st.size) } });
  return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers: { ...headers, 'content-length': String(st.size) } });
}

// '<all_urls>' or 'https://host/path*' style patterns, enough for what main.js registers
function patternToRegex(p) {
  if (p === '<all_urls>') return /^[a-z]+:/;
  return new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

// one listener per event per session (electron replaces older ones), dispatching to the backend's hooks
function installHooks(ses, name) {
  const b = backends.get(name);
  if (!b) return;
  for (const event of ['onBeforeSendHeaders', 'onHeadersReceived']) {
    const hooks = b.hooks.filter((h) => h.event === event).map((h) => ({ ...h, res: h.urls.map(patternToRegex) }));
    if (!hooks.length) continue;
    const urls = [...new Set(hooks.flatMap((h) => h.urls))];
    ses.webRequest[event]({ urls }, (details, cb) => {
      const h = hooks.find((x) => x.res.some((r) => r.test(details.url)));
      if (!h) return cb({});
      const plain = { url: details.url, method: details.method, resourceType: details.resourceType, requestHeaders: details.requestHeaders, responseHeaders: details.responseHeaders, statusCode: details.statusCode };
      b.callHook(h.id, plain).then((r) => cb(r || {}));
    });
  }
}

async function restartScenario(name, wipe) {
  const b = backends.get(name);
  backends.delete(name);
  if (b) await b.stop();
  if (wipe) fs.rmSync(path.join(scenarioDir(name), 'overlay'), { recursive: true, force: true });
  backendFor(name);
  for (const g of guests.values()) if (g.scenario === name && !g.wc.isDestroyed()) g.wc.reloadIgnoringCache();
}

// fake data ops run inside the scenario's backend, where the overlay fs is. frames reload after a
// change since the app only rescans on its own file watcher, which never sees the overlay
const DATA_WRITES = new Set(['add', 'remove', 'generate', 'edit']);
async function scenarioData(name, op, args) {
  if (!doc.scenarios.includes(name)) throw new Error(`no scenario ${name}`);
  const value = await backendFor(name).data(op, args);
  if (DATA_WRITES.has(op)) for (const g of guests.values()) if (g.scenario === name && !g.wc.isDestroyed()) g.wc.reload();
  return value;
}

// ipc routing. invoke channels come from the backends as main.js registers them; sends are caught
// per guest with 'ipc-message', which sees every channel

function routeChannels(list) {
  let added = false;
  for (const channel of list) {
    if (routed.has(channel) || channel.startsWith('studio:')) continue;
    routed.add(channel);
    added = true;
    ipcMain.handle(channel, async (event, ...args) => {
      const g = guests.get(event.sender.id);
      if (!g) throw new Error(`'${channel}' from something that is not a studio frame`);
      return backendFor(g.scenario).invoke(event.sender.id, channel, args);
    });
  }
  if (added) {
    fs.mkdirSync(LOCAL, { recursive: true });
    fs.writeFileSync(CHANNELS_PATH, JSON.stringify([...routed].sort(), null, 1));
  }
}

function attachGuest(wc) {
  const scenario = sessions.get(wc.session.storagePath);
  if (!scenario) return;
  const g = { wc, scenario, frameId: null, readyAt: 0, loadedAt: 0, startedAt: Date.now() };
  guests.set(wc.id, g);
  const id = wc.id;
  wc.setAudioMuted(true);
  wc.on('preload-error', (_e, file, error) => console.warn(`studio: preload in ${g.frameId || id} failed (${file}):`, error));
  wc.on('console-message', (e) => {
    const msg = String(e.message || '');
    if (msg.startsWith(PICK_TAG)) return onPick(g, msg.slice(PICK_TAG.length));
    if (e.level === 'error') console.warn(`[${g.frameId || id}] ${msg}`);
  });
  wc.on('dom-ready', () => injectPicker(g));
  wc.on('ipc-message', (_e, channel, ...args) => {
    // the renderer holds its first paint behind 'boot-reveal'. main.js sends one per process and
    // waits on window opacity for it, a frame gets its own right away
    if (channel === 'renderer-ready') reveal(g);
    backendFor(g.scenario).emitToMain(id, channel, args);
  });
  // space held in a focused guest still pans the canvas. outside Use the app does not get it
  wc.on('before-input-event', (e, input) => {
    if (input.code !== 'Space') return;
    if (!input.isAutoRepeat) toUi('studio:space', { down: input.type === 'keyDown' });
    if (tool !== 'use') e.preventDefault();
  });
  wc.on('ipc-message-sync', (e) => {
    e.returnValue = null;
  });
  wc.on('did-start-loading', () => {
    g.pointer = null;
    g.startedAt = Date.now();
    g.readyAt = 0;
    g.revealAt = 0;
    g.loadId = (g.loadId || 0) + 1;
    wc.setAudioMuted(true);
  });
  wc.on('did-finish-load', () => {
    g.loadedAt = Date.now();
    backendFor(g.scenario).guest('load', id, wc.getURL());
    // renderer-ready can be skipped (crash overlay, slow scan); reveal and navigate anyway
    const load = g.loadId;
    setTimeout(() => {
      if (g.loadId === load && !g.revealAt && !wc.isDestroyed()) reveal(g);
    }, 12000);
  });
  wc.on('destroyed', () => {
    guests.delete(id);
    const b = backends.get(g.scenario);
    if (b) b.guest('gone', id);
  });
}

function reveal(g) {
  if (g.revealAt) return;
  g.revealAt = Date.now();
  if (!g.wc.isDestroyed()) g.wc.send('boot-reveal', { animate: false, logo: null });
  setTimeout(() => onRendererReady(g), REVEAL_SETTLE_MS);
}

async function onRendererReady(g) {
  if (g.readyAt || g.wc.isDestroyed()) return;
  g.readyAt = Date.now();
  setTimeout(() => {
    if (!g.wc.isDestroyed()) g.wc.setAudioMuted(!sound.on);
  }, Math.max(0, BOOT_MUTE_MS - (Date.now() - g.loadedAt)));
  const f = g.frameId && frameById(g.frameId);
  if (f) await applyView(g, f.view, { booted: bootedOn(g, f.view) }).catch((error) => console.warn(`studio: navigate ${f.id}: ${error.message}`));
  if (f && frameState.has(f.id)) await restoreFrameState(g, f.id);
  const ms = Date.now() - g.startedAt;
  console.log(`studio: ${g.frameId} ready in ${ms} ms`);
  toUi('studio:frame-ready', { frameId: g.frameId, wcId: g.wc.id, ms });
}

// the url a guest boots on to land on a view right away (see startNav in src/renderer/App.tsx)
function urlFor(view) {
  const { route, section, userId } = view || {};
  if (!route || route === 'library') return RENDERER_URL;
  return `${RENDERER_URL}${RENDERER_URL.includes('?') ? '&' : '?'}nav=${encodeURIComponent(JSON.stringify({ view: route, section, userId }))}`;
}

// views that leave state behind when switched away from: an open player, an onboarding overlay
const leavesState = (view) => Boolean(view && ((typeof view.clip === 'number' || typeof view.clip === 'string') || (typeof view.run === 'string' && view.run.trim()) || (Array.isArray(view.states) && view.states.length)));

// a running guest takes over another frame of its scenario. switching the view is a few ms where
// a boot is seconds; after a view with a player or an overlay it reloads on the new one instead
async function assignGuest(wcId, frameId) {
  const g = guests.get(wcId);
  const f = frameById(frameId);
  if (!g || g.wc.isDestroyed() || !f) throw new Error(`no guest ${wcId} or frame ${frameId}`);
  if (g.scenario !== f.scenario) throw new Error(`guest is in ${g.scenario}, frame ${frameId} in ${f.scenario}`);
  const before = g.view;
  if (g.frameId && g.frameId !== frameId && g.readyAt) await saveFrameState(g);
  bindFrame(g, frameId);
  if (selection && selection.frameId !== frameId && guestForFrame(selection.frameId) === null) selection = null;
  g.wc.executeJavaScript('window.__studio && window.__studio.clear()').catch(() => {});
  // still booting: onRendererReady applies whatever frame it has by then
  if (!g.readyAt) return { switched: false };
  if (leavesState(before)) {
    g.view = null;
    g.wc.loadURL(urlFor(f.view));
    return { switched: false };
  }
  const t0 = Date.now();
  await applyView(g, f.view);
  const t1 = Date.now();
  await settled(g);
  await restoreFrameState(g, frameId);
  console.log(`studio: ${frameId} switched in ${Date.now() - t0} ms (view ${t1 - t0}, paint ${Date.now() - t1})`);
  toUi('studio:frame-ready', { frameId, wcId: g.wc.id, ms: Date.now() - t0 });
  return { switched: true };
}

// scroll positions per frame, so a frame looks the way it was left when a pooled copy comes back to it
const frameState = new Map();
async function saveFrameState(g) {
  const list = await g.wc.executeJavaScript('window.__studio ? window.__studio.leave() : null', true).catch(() => null);
  if (g.frameId && Array.isArray(list)) frameState.set(g.frameId, list);
}
function restoreFrameState(g, frameId) {
  return g.wc.executeJavaScript(`window.__studio && window.__studio.arrive(${JSON.stringify(frameState.get(frameId) || [])})`, true).catch(() => {});
}

// two animation frames and the images in view, capped. a parked guest gets no animation frames,
// so that part only waits RAF_CAP_MS
function settled(g) {
  return g.wc
    .executeJavaScript(
      `Promise.race([new Promise((r) => setTimeout(r, ${SETTLE_CAP_MS})), (async () => {
        await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, ${RAF_CAP_MS}))]);
        // only images on screen: a lazy one scrolled past or hidden never loads and would hold the cap
        const imgs = [...document.images].filter((i) => {
          if (i.complete) return false;
          const r = i.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
        });
        await Promise.all(imgs.map((i) => new Promise((r) => { i.onload = i.onerror = r; })));
      })()])`,
      true,
    )
    .catch(() => {});
}

// a guest started from ?nav= on this view needs no navigate. a reload keeps the url, so it can be stale
function bootedOn(g, view) {
  let nav = null;
  try {
    nav = JSON.parse(new URL(g.wc.getURL()).searchParams.get('nav') || 'null');
  } catch (_) {}
  const want = view.route || 'library';
  if (!nav) return want === 'library';
  return nav.view === want && (nav.section || null) === (view.section || null) && (nav.userId || null) === (view.userId || null);
}

async function applyView(g, view, { booted = false } = {}) {
  if (!view) return;
  g.view = view;
  const { route, section, userId, clip, run } = view;
  if (!booted) g.wc.send('cliplib-navigate', { view: route || 'library', section, userId });
  if (typeof clip === 'number' || typeof clip === 'string') {
    const pick = JSON.stringify(clip);
    await g.wc.executeJavaScript(`(async () => {
      for (let i = 0; i < 50 && !window.legacyPlayer; i++) await new Promise((r) => setTimeout(r, 100));
      const list = (await window.clips.getClips()).slice().sort((a, b) => b.createdAt - a.createdAt);
      const pick = ${pick};
      const c = typeof pick === 'number' ? list[pick < 0 ? list.length + pick : pick] : list.find((x) => x.originalName === pick);
      if (c && window.legacyPlayer) await window.legacyPlayer.openClip(c.originalName, c.customName);
      return c ? c.originalName : null;
    })()`, true);
  }
  if (typeof run === 'string' && run.trim()) {
    // after the route switch has painted
    await new Promise((r) => setTimeout(r, 600));
    await g.wc.executeJavaScript(`(async () => { ${run} })()`, true).catch((error) => console.warn(`studio: run in ${g.frameId}: ${error.message}`));
  }
  const states = (Array.isArray(view.states) ? view.states : []).map((id) => catalog.STATES.find((x) => x.id === id)).filter(Boolean);
  if (states.length) {
    // a cold library is still streaming cards in, and a selection made mid-stream gets dropped.
    // wait until the element count holds for 400 ms, 5 s at most
    await g.wc.executeJavaScript(`(async () => {
      let n = -1, since = performance.now();
      const end = since + 5000;
      while (performance.now() < end) {
        const now = document.getElementsByTagName('*').length;
        if (now !== n) { n = now; since = performance.now(); }
        else if (performance.now() - since > 400) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    })()`, true).catch(() => {});
    for (const st of states) await runSteps(g, st.steps).catch((error) => console.warn(`studio: state ${st.id} in ${g.frameId}: ${error.message}`));
  }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// the centre of the index-th match in css px, waiting up to 5 s for it to mount. a card scrolled
// into view swaps its placeholder thumbnail a moment later, and a press on the node being swapped
// out never reaches the app, so the same node has to be under the point twice 80 ms apart
function pointOf(g, sel, index = 0) {
  return g.wc.executeJavaScript(
    `(async () => {
      let last = null;
      for (let i = 0; i < 50; i++) {
        const el = document.querySelectorAll(${JSON.stringify(sel)})[${Number(index) || 0}];
        if (el) {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const r = el.getBoundingClientRect();
          if (r.width && r.height) {
            const p = { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 40) };
            const hit = document.elementFromPoint(p.x, p.y);
            const ok = hit && (hit === el || el.contains(hit));
            if (ok && last && last.hit === hit && last.x === p.x && last.y === p.y) return p;
            last = ok ? { hit, x: p.x, y: p.y } : null;
          }
        }
        await new Promise((r) => setTimeout(r, last ? 80 : 100));
      }
      return last;
    })()`,
    true,
  );
}

// input events are in the guest's window coordinates, css px times its zoom factor
function moveTo(g, p) {
  g.pointer = p;
  const zf = g.wc.getZoomFactor();
  g.wc.sendInputEvent({ type: 'mouseMove', x: Math.round(p.x * zf), y: Math.round(p.y * zf) });
}

async function runSteps(g, steps) {
  // the picker swallows clicks in Inspect and Comment, these are the app's own
  await g.wc.executeJavaScript('window.__studio && window.__studio.passthrough(true)').catch(() => {});
  try {
    for (const st of steps || []) {
      if (g.wc.isDestroyed()) return;
      if (st.wait) await pause(st.wait);
      else if (st.send) g.wc.send(st.send[0], ...st.send.slice(1));
      else if (st.eval) await g.wc.executeJavaScript(`(async () => { ${st.eval} })()`, true);
      else if (st.move === 'away') moveTo(g, { x: 2, y: 2 });
      else if (st.key) {
        g.wc.focus();
        g.wc.sendInputEvent({ type: 'keyDown', keyCode: st.key, modifiers: st.mods || [] });
        g.wc.sendInputEvent({ type: 'keyUp', keyCode: st.key, modifiers: st.mods || [] });
        await pause(60);
      } else if (st.type) {
        g.wc.focus();
        for (const ch of st.type) {
          g.wc.sendInputEvent({ type: 'keyDown', keyCode: ch });
          g.wc.sendInputEvent({ type: 'char', keyCode: ch });
          g.wc.sendInputEvent({ type: 'keyUp', keyCode: ch });
        }
      } else {
        const sel = st.hover || st.click || st.rightClick;
        const p = await pointOf(g, sel, st.index);
        if (!p) {
          console.warn(`studio: state step found no ${sel} in ${g.frameId}`);
          continue;
        }
        moveTo(g, p);
        await pause(40);
        if (st.click || st.rightClick) {
          const zf = g.wc.getZoomFactor();
          const ev = { x: Math.round(p.x * zf), y: Math.round(p.y * zf), button: st.rightClick ? 'right' : 'left', clickCount: 1, modifiers: st.mods || [] };
          g.wc.sendInputEvent({ ...ev, type: 'mouseDown' });
          g.wc.sendInputEvent({ ...ev, type: 'mouseUp' });
          // windows raises contextmenu from the os message, a synthetic right button up doesn't
          if (st.rightClick) g.wc.sendInputEvent({ ...ev, type: 'contextMenu' });
          await pause(120);
        } else await pause(250);
      }
    }
  } finally {
    await g.wc.executeJavaScript('window.__studio && window.__studio.passthrough(false)').catch(() => {});
  }
}

// a frame is shown by one guest at most. a reload re-reports its frame on dom-ready, and a stale
// second owner would send mcp evals and picks to the wrong copy
function bindFrame(g, frameId) {
  for (const o of guests.values()) if (o !== g && o.frameId === frameId) o.frameId = null;
  g.frameId = frameId;
}

// a frame's view changed: states and players don't stack, so those reload on the new view
async function reapply(g, f) {
  if (leavesState(g.view) || leavesState(f.view)) {
    g.view = null;
    g.wc.loadURL(urlFor(f.view));
    return;
  }
  await applyView(g, f.view);
}

function guestForFrame(frameId) {
  for (const g of guests.values()) if (g.frameId === frameId && !g.wc.isDestroyed()) return g;
  return null;
}

function injectPicker(g) {
  let code;
  try {
    code = fs.readFileSync(PICKER, 'utf8');
  } catch (error) {
    return console.warn(`studio: no picker: ${error.message}`);
  }
  let castCode = '';
  try {
    castCode = fs.readFileSync(CAST, 'utf8');
  } catch (error) {
    console.warn(`studio: no cast: ${error.message}`);
  }
  g.wc.executeJavaScript(`${castCode};${code};window.__studio && window.__studio.setTool(${JSON.stringify(tool)})`).then(() => {
    applyMask(g);
    applyCast(g);
  }, () => {});
}

function toUi(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function onPick(g, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_) {
    return;
  }
  if (msg.t === 'people') return learnPeople(msg.list, msg.self);
  if (msg.t === 'select') selection = msg.info ? { frameId: g.frameId, info: msg.info, more: msg.more || [], at: Date.now() } : null;
  toUi('studio:pick', { frameId: g.frameId, ...msg });
}

const PICK_CMDS = new Set(['selectPath', 'parent', 'child', 'refresh', 'preview', 'clearPreview', 'editText', 'clear', 'rectOf']);
async function pickCmd(frameId, cmd, arg) {
  if (!PICK_CMDS.has(cmd)) throw new Error(`unknown picker command ${cmd}`);
  const g = guestForFrame(frameId);
  if (!g) throw new Error(`frame ${frameId} is not live`);
  const call = `window.__studio ? window.__studio.${cmd}(${arg === undefined ? '' : JSON.stringify(arg)}) : null`;
  return g.wc.executeJavaScript(call, true);
}

function setTool(next) {
  tool = String(next || 'use');
  for (const g of guests.values()) {
    if (!g.wc.isDestroyed()) g.wc.executeJavaScript(`window.__studio && window.__studio.setTool(${JSON.stringify(tool)})`).catch(() => {});
  }
}

// an element's crop at the frame's current zoom, padded a little for context
async function cropElement(frameId, rect) {
  const g = guestForFrame(frameId);
  if (!g || !rect) return null;
  const zf = g.wc.getZoomFactor();
  const pad = 16;
  const x = Math.max(0, Math.floor((rect.x - pad) * zf));
  const y = Math.max(0, Math.floor((rect.y - pad) * zf));
  const width = Math.max(1, Math.ceil((rect.w + pad * 2) * zf));
  const height = Math.max(1, Math.ceil((rect.h + pad * 2) * zf));
  await g.wc.executeJavaScript('window.__studio && window.__studio.overlay(false)').catch(() => {});
  try {
    await new Promise((r) => setTimeout(r, 50));
    return (await g.wc.capturePage({ x, y, width, height })).toPNG();
  } catch (_) {
    return null;
  } finally {
    g.wc.executeJavaScript('window.__studio && window.__studio.overlay(true)').catch(() => {});
  }
}

function openInEditor(file, line) {
  const abs = path.isAbsolute(file) ? file : path.join(REPO, file);
  const target = `${abs}${line ? `:${line}` : ''}`;
  // STUDIO_EDITOR like "cursor" or "code"; both take -g file:line
  const editor = process.env.STUDIO_EDITOR || 'code';
  const child = spawn(editor, ['-g', target], { shell: true, detached: true, stdio: 'ignore' });
  child.on('error', () => shell.openPath(abs));
  child.on('exit', (code) => {
    if (code) shell.openPath(abs);
  });
  child.unref();
}

async function addComment({ frameId, kind, text, element }) {
  if (element && element.rule && element.rule.file) {
    const r = await Promise.resolve().then(() => source.readRule(element.rule)).catch(() => null);
    if (r) element.rule = { ...element.rule, file: r.file, line: r.line };
  }
  const crop = element && element.rect ? await cropElement(frameId, element.rect) : null;
  const c = comments.add({ frameId, kind, text, element, crop });
  if (kind === 'prompt') clipboard.writeText(comments.promptFor(c, frameById(frameId)));
  return c;
}

// stills for file frames from hidden offscreen windows at frame size, FILE_PARALLEL at once (one
// takes about 2.3 s, mostly the settle). html gets a moment for fonts and entry animations, a video
// is seeked a little in so it isn't black
const FILE_SETTLE_MS = 1500;
const FILE_PARALLEL = 3;
let fileRunning = 0;
const fileWaiting = [];
const STILL_MAX = 1600;
// at: seconds to seek an html page to, for a check at one moment (mcp), else its poster time
function captureFile(f, at) {
  const run = async () => {
    const abs = files.resolve(sources, f.file.url);
    if (!abs) throw new Error(`${f.file.url} is outside the folders in local/sources.json`);
    // stills stand in for the file on the canvas, so a 3492 px master or a 10 MB animated webp is
    // only decoded once the frame is clicked. nativeImage does png and jpeg, the rest goes through a page
    if (f.file.kind === 'image' && /\.(png|jpe?g)$/i.test(abs)) {
      const img = nativeImage.createFromPath(abs);
      return (img.getSize().width > STILL_MAX ? img.resize({ width: STILL_MAX, quality: 'good' }) : img).toPNG();
    }
    // windows clamps even an offscreen window to the work area, a 1080x1920 page came out 1080x1032
    // with its bottom cut off. a smaller window with the page zoomed out still lays out at frame size
    const area = screen.getPrimaryDisplay().workAreaSize;
    const k = Math.min(1, STILL_MAX / f.w, (area.width - 16) / f.w, (area.height - 16) / f.h);
    const w = new BrowserWindow({ show: false, width: Math.round(f.w * k), height: Math.round(f.h * k), useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, zoomFactor: k } });
    try {
      w.webContents.setAudioMuted(true);
      w.webContents.setFrameRate(30);
      if (f.file.kind === 'video') {
        const page = `<body style="margin:0;background:#000"><video id=v src="${f.file.url}" muted preload=auto style="width:100vw;height:100vh;object-fit:contain"></video></body>`;
        await w.loadURL(`data:text/html,${encodeURIComponent(page)}`);
        await w.webContents.executeJavaScript(`new Promise((r) => { const v = document.getElementById('v'); const go = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); v.addEventListener('seeked', () => requestAnimationFrame(() => requestAnimationFrame(r)), { once: true }); }; if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true }); setTimeout(r, 5000); })`);
      } else if (f.file.kind === 'image') {
        const page = `<body style="margin:0;background:transparent"><img id=i src="${f.file.url}" style="width:100vw;height:100vh;object-fit:contain"></body>`;
        await w.loadURL(`data:text/html,${encodeURIComponent(page)}`);
        await w.webContents.executeJavaScript(`document.getElementById('i').decode().catch(() => {}).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`);
      } else {
        // through the motion runtime, a composition is held at 40% (or its data-poster time) instead
        // of its first frame, which is usually empty
        await w.loadURL(`${f.file.url}?motion=1&player=1`);
        await new Promise((r) => setTimeout(r, FILE_SETTLE_MS));
        const show = Number.isFinite(at) ? `window.postMessage({ studioMotion: true, type: 'seek', t: ${Number(at)} }, '*')` : 'm.poster()';
        await w.webContents.executeJavaScript(`new Promise((r) => { let n = 0; const go = () => { const m = window.__studioMotion; if (m && m.ready) { ${show}; setTimeout(r, 400); } else if (n++ < 30) setTimeout(go, 100); else r(); }; go(); })`);
      }
      return (await w.webContents.capturePage()).toPNG();
    } finally {
      w.destroy();
    }
  };
  return new Promise((resolve, reject) => {
    const go = () => {
      fileRunning++;
      run()
        .then(resolve, reject)
        .finally(() => {
          fileRunning--;
          if (fileWaiting.length) fileWaiting.shift()();
        });
    };
    if (fileRunning < FILE_PARALLEL) go();
    else fileWaiting.push(go);
  });
}

async function capture(frameId) {
  const ff = frameById(frameId);
  if (ff && ff.file) {
    const png = await captureFile(ff);
    fs.mkdirSync(CAPTURES, { recursive: true });
    fs.writeFileSync(path.join(CAPTURES, `${frameId}.png`), png);
    const at = Date.now();
    updateFrame(frameId, { capturedAt: at });
    return { url: `studio://capture/${encodeURIComponent(frameId)}.png?v=${at}`, at, png };
  }
  const g = guestForFrame(frameId);
  if (!g) throw new Error(`frame ${frameId} is not live`);
  // the ui puts the guest at zoom 1 before asking, so this is frame size and sharp
  const png = (await g.wc.capturePage()).toPNG();
  fs.mkdirSync(CAPTURES, { recursive: true });
  const file = path.join(CAPTURES, `${frameId}.png`);
  fs.writeFileSync(file, png);
  const at = Date.now();
  const f = frameById(frameId);
  if (f) updateFrame(frameId, { capturedAt: at });
  return { url: `studio://capture/${encodeURIComponent(frameId)}.png?v=${at}`, at, png };
}

// ui <-> host

const uiCalls = new Map();
let uiCallId = 1;
function askUi(cmd, args, ms = 20000) {
  if (!win || win.isDestroyed()) return Promise.reject(new Error('studio window is closed'));
  const id = uiCallId++;
  return new Promise((resolve, reject) => {
    uiCalls.set(id, { resolve, reject });
    win.webContents.send('studio:cmd', { id, cmd, args });
    setTimeout(() => {
      if (uiCalls.delete(id)) reject(new Error(`studio ui did not answer ${cmd}`));
    }, ms);
  });
}

function fromUi(handler) {
  return (event, ...args) => {
    if (!win || event.sender !== win.webContents) throw new Error('not the studio window');
    return handler(...args);
  };
}

ipcMain.handle('studio:doc', fromUi(() => ({ ...doc, rendererUrl: RENDERER_URL, preload: pathToFileURL(PRELOAD).href })));
ipcMain.handle('studio:update-frame', fromUi((id, patch) => updateFrame(id, patch)));
ipcMain.handle('studio:add-frame', fromUi((def) => addFrame(def)));
ipcMain.handle('studio:remove-frame', fromUi((id) => removeFrame(id)));
ipcMain.handle('studio:partition', fromUi((scenario, frameId) => preparePartition(scenario, frameId)));
const HOLD_MS = 500;
const holdGuest = (g) => g.wc.executeJavaScript(`window.__studio && window.__studio.hold(${HOLD_MS})`).catch(() => {});
ipcMain.handle('studio:hold', fromUi(async (frameId) => {
  const g = guestForFrame(frameId);
  if (g) await holdGuest(g);
}));
ipcMain.handle('studio:zoom', fromUi(async (frameId, factor) => {
  const g = guestForFrame(frameId);
  if (!g) return;
  await holdGuest(g);
  g.wc.setZoomFactor(Math.min(5, Math.max(0.25, Number(factor) || 1)));
  // a hover state keeps its spot in css px, the window coordinates under it just changed
  if (g.pointer) setTimeout(() => !g.wc.isDestroyed() && g.pointer && moveTo(g, g.pointer), 30);
}));
ipcMain.handle('studio:frame-attached', fromUi((frameId, wcId) => {
  const g = guests.get(wcId);
  if (g) bindFrame(g, frameId);
  return Boolean(g);
}));
ipcMain.handle('studio:release', fromUi(async (wcId) => {
  const g = guests.get(wcId);
  if (!g || g.wc.isDestroyed()) return;
  if (g.frameId && g.readyAt) await saveFrameState(g);
  g.frameId = null;
  g.wc.executeJavaScript('window.__studio && window.__studio.clear()').catch(() => {});
}));
// a picture of the guest as it is, held over it while its zoom factor and size change together
ipcMain.handle('studio:snap', fromUi(async (frameId) => {
  const g = guestForFrame(frameId);
  if (!g || !g.readyAt) return null;
  const img = await g.wc.capturePage();
  return img.isEmpty() ? null : `data:image/jpeg;base64,${img.toJPEG(90).toString('base64')}`;
}));
// two animation frames in the guest, so a size or zoom change has painted
ipcMain.handle('studio:painted', fromUi(async (frameId) => {
  const g = guestForFrame(frameId);
  if (!g) return;
  await g.wc
    .executeJavaScript(`Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, ${RAF_CAP_MS * 2}))])`, true)
    .catch(() => {});
}));
ipcMain.handle('studio:assign', fromUi((wcId, frameId) => assignGuest(wcId, frameId)));
ipcMain.handle('studio:capture', fromUi(async (frameId) => {
  const { url, at } = await capture(frameId);
  return { url, at };
}));
ipcMain.handle('studio:navigate', fromUi(async (frameId) => {
  const g = guestForFrame(frameId);
  const f = frameById(frameId);
  if (g && f) await reapply(g, f);
}));
// the agent tab talks to T3 Code threads, see host/t3.cjs
ipcMain.handle('studio:t3', fromUi((op, args) => {
  if (op === 'status') return t3.status();
  if (op === 'connect') return t3.connect();
  if (op === 'disconnect') return t3.disconnect();
  if (op === 'pair') return t3.pair(args.link);
  // what the approval window shows, when a sign in hangs
  if (op === 'approval') {
    if (!t3Window || t3Window.isDestroyed()) return null;
    return t3Window.webContents.executeJavaScript('({ url: location.href, text: document.body.innerText.slice(0, 600) })');
  }
  if (op === 'tools') return t3.tools();
  if (op === 'call') return t3.call(args.name, args.args);
  throw new Error(`unknown t3 op ${op}`);
}));
ipcMain.handle('studio:agent', fromUi((op, args) => {
  if (op === 'threads') return agent.threads();
  if (op === 'read') return agent.read(args.threadId);
  if (op === 'send') return agent.send(args);
  if (op === 'interrupt') return agent.interrupt(args.threadId);
  if (op === 'open') return openThread(args.link);
  if (op === 'skills') return agent.skills();
  throw new Error(`unknown agent op ${op}`);
}));
const motion = require('./motion.cjs').makeMotion({ resolve: (url) => files.resolve(sources, url) });
const online = require('./soundsearch.cjs').makeSoundSearch({ local: LOCAL, allow: files.allowSound, BrowserWindow });
ipcMain.handle('studio:motion', fromUi((op, args) => {
  if (op === 'tween') return motion.editTween(args.site, args.change);
  if (op === 'clip') return motion.editClip(args.url, args.clip, args.change);
  if (op === 'remove') return motion.removeTween(args.site);
  if (op === 'addClip') return motion.addClip(args.url, args.attrs);
  if (op === 'removeClip') return motion.removeClip(args.url, args.clip);
  if (op === 'sounds') return files.sounds(sources, args.url).map(({ abs, ...s }) => ({ ...s, id: abs }));
  if (op === 'useSound') return files.useSound(sources, args.url, args.id);
  if (op === 'credit') return files.credit(sources, args.url, args.src);
  if (op === 'soundSearch') return online.search(args);
  if (op === 'soundSimilar') return online.similar(args);
  if (op === 'soundFetch') return online.fetchSound(args);
  if (op === 'soundStatus') return online.status();
  if (op === 'soundLogin') return online.login(win);
  if (op === 'soundLogout') return online.logout();
  if (op === 'add') return motion.addTween(args);
  if (op === 'css') return motion.editCss(args.url, args.name, args.change);
  if (op === 'source') return motion.source(args.site);
  if (op === 'sections') return motion.sections(args.url);
  if (op === 'undo') return motion.undo(args.url);
  throw new Error(`unknown motion op ${op}`);
}));
ipcMain.handle('studio:reveal', fromUi((frameId) => {
  const f = frameById(frameId);
  const abs = f && f.file && files.resolve(sources, f.file.url);
  if (abs) shell.showItemInFolder(abs);
}));
ipcMain.handle('studio:devtools', fromUi((frameId) => {
  const g = guestForFrame(frameId);
  if (g) g.wc.openDevTools({ mode: 'detach' });
}));
ipcMain.handle('studio:reset-scenario', fromUi((name) => restartScenario(name, true)));
ipcMain.handle('studio:add-scenario', fromUi((name, traits) => {
  const clean = String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
  if (!clean) throw new Error('scenario needs a name');
  if (!doc.scenarios.includes(clean)) doc.scenarios.push(clean);
  saved.scenarios = doc.scenarios;
  if (traits) {
    doc.traits[clean] = traits;
    saved.traits = doc.traits;
  }
  saveDoc();
  pushDoc();
  return clean;
}));
ipcMain.handle('studio:set-traits', fromUi((name, traits) => setTraits(name, traits)));
ipcMain.handle('studio:data', fromUi((name, op, args) => scenarioData(name, op, args)));
ipcMain.handle('studio:tool', fromUi((next) => setTool(next)));
ipcMain.handle('studio:mask', fromUi((next) => (next ? setMask(next) : mask)));
ipcMain.handle('studio:cast', fromUi((next) => (next ? setCast(next) : castState())));
ipcMain.handle('studio:sound', fromUi((next) => {
  if (next && typeof next === 'object') {
    sound = { on: typeof next.on === 'boolean' ? next.on : sound.on, volume: Number.isFinite(next.volume) ? Math.min(1, Math.max(0, next.volume)) : sound.volume };
    fs.mkdirSync(LOCAL, { recursive: true });
    fs.writeFileSync(SOUND_PATH, JSON.stringify(sound));
    for (const g of guests.values()) if (!g.wc.isDestroyed() && g.readyAt && Date.now() - g.loadedAt > BOOT_MUTE_MS) g.wc.setAudioMuted(!sound.on);
  }
  return sound;
}));
ipcMain.handle('studio:tidy', fromUi((page) => {
  tidy(page);
  pushDoc();
}));
ipcMain.handle('studio:metrics', fromUi(() => studioMetrics()));
ipcMain.handle('studio:pick-cmd', fromUi((frameId, cmd, arg) => pickCmd(frameId, cmd, arg)));
ipcMain.handle('studio:css-set', fromUi((args) => source.setCss(args)));
ipcMain.handle('studio:css-read', fromUi((args) => source.readRule(args)));
ipcMain.handle('studio:css-add-rule', fromUi((args) => source.addRule(args)));
ipcMain.handle('studio:text-set', fromUi((args) => source.setText(args)));
ipcMain.handle('studio:tokens', fromUi(() => source.tokens()));
ipcMain.handle('studio:token-set', fromUi((args) => source.setToken(args)));
ipcMain.handle('studio:journal', fromUi(() => source.entries()));
ipcMain.handle('studio:undo', fromUi((id, force) => source.undo(id, force)));
ipcMain.handle('studio:undo-last', fromUi(() => {
  const e = source.lastUndoable();
  return e ? source.undo(e.id) : null;
}));
ipcMain.handle('studio:checkpoint', fromUi((name) => source.checkpoint(name)));
ipcMain.handle('studio:restore', fromUi((id) => source.restore(id)));
ipcMain.handle('studio:open-source', fromUi((file, line) => openInEditor(file, line)));
ipcMain.handle('studio:comments', fromUi(() => comments.all()));
ipcMain.handle('studio:comment-add', fromUi((c) => addComment(c)));
ipcMain.handle('studio:comment-update', fromUi((id, patch) => comments.update(id, patch)));
ipcMain.handle('studio:comment-remove', fromUi((id) => comments.remove(id)));
ipcMain.handle('studio:comment-copy', fromUi((id) => {
  const c = comments.get(id);
  if (c) clipboard.writeText(comments.promptFor(c, frameById(c.frameId)));
}));
ipcMain.handle('studio:open-log', fromUi((scenario) => shell.openPath(path.join(LOCAL, 'logs', `${scenario}.log`))));
ipcMain.handle('studio:reply', fromUi((id, ok, value) => {
  const call = uiCalls.get(id);
  if (!call) return;
  uiCalls.delete(id);
  if (ok) call.resolve(value);
  else call.reject(new Error(String(value)));
}));

// memory and cpu per studio process: the window, each guest with the frame it shows, each backend
async function studioMetrics() {
  const byPid = new Map(app.getAppMetrics().map((m) => [m.pid, m]));
  const mb = (m) => (m ? Math.round(m.memory.workingSetSize / 1024) : null);
  const cpu = (m) => (m ? Math.round(m.cpu.percentCPUUsage * 10) / 10 : null);
  const guestRows = [...guests.values()]
    .filter((g) => !g.wc.isDestroyed())
    .map((g) => {
      const m = byPid.get(g.wc.getOSProcessId());
      return { wcId: g.wc.id, scenario: g.scenario, frame: g.frameId, ready: Boolean(g.readyAt), mb: mb(m), cpu: cpu(m) };
    });
  const used = new Set([...guests.values()].filter((g) => !g.wc.isDestroyed()).map((g) => g.wc.getOSProcessId()));
  const host = [...byPid.values()].filter((m) => !used.has(m.pid)).map((m) => ({ type: m.type, mb: mb(m), cpu: cpu(m) }));
  const backendRows = [];
  for (const [name, b] of backends) {
    const r = await b.metrics().catch((error) => ({ error: error.message }));
    backendRows.push({ scenario: name, ...r, mb: r.procs ? r.procs.reduce((n, p) => n + p.mb, 0) : null });
  }
  const sum = (rows) => rows.reduce((n, r) => n + (r.mb || 0), 0);
  return { totalMb: sum(guestRows) + sum(host) + sum(backendRows), guests: guestRows, host, backends: backendRows };
}

// an edited mockup, a new render or a changed draft feed rebuilds the frames, captures older than the
// file are retaken by the sweep
let sourceWatchers = [];
function watchSources() {
  for (const w of sourceWatchers) w.close();
  sourceWatchers = [];
  let t = null;
  const changed = (src, name) => {
    clearTimeout(t);
    t = setTimeout(() => {
      buildFrames();
      pushDoc();
      // a live note frame shows the new draft right away
      if (src.notes && /feed\.json$/.test(String(name || ''))) {
        for (const g of guests.values()) {
          const f = g.frameId && frameById(g.frameId);
          if (f && f.note && !g.wc.isDestroyed()) reapply(g, f).catch(() => {});
        }
      }
    }, 400);
  };
  for (const s of sources) {
    try {
      sourceWatchers.push(fs.watch(s.dir, { recursive: true }, (_, name) => changed(s, name)));
    } catch (error) {
      console.warn(`studio: can't watch ${s.dir}: ${error.message}`);
    }
  }
}

// sources.json is read again when it changes: agents add pieces and groups there and can't restart
// the studio
let sourceListTimer = null;
function watchSourceList() {
  try {
    fs.watch(LOCAL, (_, name) => {
      if (name !== 'sources.json') return;
      clearTimeout(sourceListTimer);
      sourceListTimer = setTimeout(() => {
        const next = files.readSources(SOURCES_PATH);
        if (JSON.stringify(next) === JSON.stringify(sources)) return;
        sources = next;
        watchSources();
        buildFrames();
        pushDoc();
        toUi('studio:note', { text: 'sources.json changed, pages rebuilt' });
      }, 400);
    });
  } catch (error) {
    console.warn(`studio: can't watch sources.json: ${error.message}`);
  }
}

function startWatching() {
  watchSourceList();
  watch.start({
    // captures go stale, live frames already have it over hmr
    onRenderer: () => toUi('studio:source-changed', { at: Date.now() }),
    onCatalog: () => {
      buildFrames();
      buildCatalog();
      pushDoc();
      toUi('studio:note', { text: 'settings sections changed, frames rebuilt' });
    },
    onMain: (files) => {
      const names = [...backends.keys()];
      toUi('studio:note', { text: `${files.slice(0, 2).join(', ')}${files.length > 2 ? ` and ${files.length - 2} more` : ''} changed, restarting ${names.length} backend${names.length === 1 ? '' : 's'}` });
      for (const name of names) restartScenario(name, false).catch((error) => console.warn(`studio: restart ${name}: ${error.message}`));
    },
    onPreload: (files) => {
      toUi('studio:note', { text: `${files[0]} changed, frames reload` });
      for (const g of guests.values()) if (!g.wc.isDestroyed()) g.wc.reloadIgnoringCache();
    },
  });
  source.onChange(() => toUi('studio:journal', source.entries()));
  comments.onChange((list) => toUi('studio:comments', list));
}

// guests are pooled per scenario (ui/pool.ts), each slot keeps its partition and cache across launches
const MAX_GUESTS = 6;
const partitionName = (scenario, frameId) => `frame-${scenario}-${String(frameId).replace(/[^a-z0-9-]/gi, '')}`.toLowerCase();

// partitions of frames and scenarios that are gone, and the per launch ones from before
function cleanOldPartitions() {
  const dir = path.join(app.getPath('userData'), 'Partitions');
  if (!fs.existsSync(dir)) return;
  const keep = new Set(doc.scenarios.flatMap((sc) => Array.from({ length: MAX_GUESTS }, (_, i) => partitionName(sc, `slot${i}`))));
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('studio-') || (name.startsWith('frame-') && !keep.has(name))) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1720,
    height: 1040,
    backgroundColor: '#050608',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#050608', symbolColor: '#c8c8c8', height: 39 },
    title: 'Setsu studio',
    icon: path.join(REPO, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'ui-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      spellcheck: false,
      // the motion editor plays a composition's audio from a click in the studio, not in its frame
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.webContents.on('will-attach-webview', (event, prefs, params) => {
    const part = String(params.partition || '');
    if (!String(params.src || '').startsWith(RENDERER_URL) || !part.startsWith('persist:frame-')) {
      event.preventDefault();
      return;
    }
    // same preferences as setsu's own window (main.js createWindow), webSecurity off like dev
    delete prefs.preloadURL;
    prefs.preload = PRELOAD;
    prefs.nodeIntegration = true;
    // a sandboxed preload's require only knows electron's own modules, player-legacy/* fails
    prefs.sandbox = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = false;
    prefs.webSecurity = false;
    prefs.spellcheck = false;
    prefs.backgroundThrottling = false;
  });
  win.webContents.on('did-attach-webview', (_e, wc) => attachGuest(wc));
  // mouse side buttons arrive as app commands for the whole window, frames and the editor's stage
  // included, which a mouseup listener in the ui never sees
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward' || cmd === 'browser-forward') win.webContents.send('studio:nav', cmd === 'browser-backward' ? 'back' : 'fwd');
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  win.loadURL(UI_URL);
  win.on('closed', () => {
    win = null;
  });
}

app.whenReady().then(() => {
  protocol.handle('studio', (req) => {
    const u = new URL(req.url);
    const dirs = { capture: CAPTURES, comment: path.join(LOCAL, 'comments') };
    // sounds the motion editor listed, some live next to a composition rather than in a source
    if (u.host === 'sound') {
      const abs = files.soundFile(decodeURIComponent(u.pathname.slice(1)));
      return abs ? sendFile(abs, req) : new Response('not found', { status: 404 });
    }
    if (!dirs[u.host]) return new Response('not found', { status: 404 });
    const file = path.join(dirs[u.host], path.basename(decodeURIComponent(u.pathname)));
    return net.fetch(pathToFileURL(file).href);
  });
  protocol.handle('studio-file', (req) => {
    const abs = files.resolve(sources, req.url);
    if (!abs) return new Response('not in local/sources.json', { status: 404 });
    // the motion editor's copy gets guest/motion.js first. same line as <head>, so the page's own
    // line numbers (which tweens are traced back by) stay put
    if (new URL(req.url).searchParams.has('motion') && /\.html?$/i.test(abs)) {
      const html = fs.readFileSync(abs, 'utf8');
      const tag = `<script src="data:text/javascript;base64,${fs.readFileSync(path.join(__dirname, '..', 'guest', 'motion.js')).toString('base64')}"></script>`;
      const at = /<head\b[^>]*>/i.exec(html) || /<html\b[^>]*>/i.exec(html) || /<!doctype[^>]*>/i.exec(html);
      const out = at ? html.slice(0, at.index + at[0].length) + tag + html.slice(at.index + at[0].length) : tag + html;
      return new Response(out, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }
    return sendFile(abs, req);
  });
  watchSources();
  cleanOldPartitions();
  routeChannels(readJson(CHANNELS_PATH, []));
  backendFor('live');
  createWindow();
  startWatching();
  require('./mcp.cjs').start({
    doc,
    frameById,
    addFrame,
    updateFrame,
    removeFrame,
    guestForFrame,
    capture,
    captureFileAt: (frameId, at) => captureFile(frameById(frameId), at),
    tidy: (page) => {
      tidy(page);
      pushDoc();
    },
    capturePath: (frameId) => path.join(CAPTURES, `${frameId}.png`),
    captureStudio: async () => {
      if (!win || win.isDestroyed()) throw new Error('studio window is closed');
      return (await win.webContents.capturePage()).toPNG();
    },
    askUi,
    applyView,
    reapply,
    runSteps,
    restartScenario,
    scenarioData,
    setTraits,
    setCast,
    castState,
    catalog,
    backendState: async (name) => {
      const b = backends.get(name);
      const s = b ? await b.state() : { changes: [], blocked: [] };
      return { ...s, blockedRequests: blockedRequests.filter((r) => r.scenario === name) };
    },
    selection: () => selection,
    metrics: studioMetrics,
    studioEval: (script) => {
      if (!win || win.isDestroyed()) throw new Error('studio window is closed');
      return win.webContents.executeJavaScript(script, true);
    },
    pickCmd,
    cropElement,
    source,
    comments,
    promptFor: (c) => comments.promptFor(c, frameById(c.frameId)),
    addScenario: (name) => {
      if (!doc.scenarios.includes(name)) doc.scenarios.push(name);
      saved.scenarios = doc.scenarios;
      saveDoc();
      pushDoc();
    },
  });
});

app.on('window-all-closed', async () => {
  await Promise.all([...backends.values()].map((b) => b.stop()));
  app.quit();
});

app.on('before-quit', () => {
  for (const b of backends.values()) b.stop();
});

