'use strict';
// design studio host: the canvas window, the webview guests that run the real renderer, and the
// router that sends each guest's ipc to the backend of its scenario. started by design/run.mjs.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, protocol, session, net, shell } = require('electron');
const { pathToFileURL } = require('url');
const { Backend } = require('./backend.cjs');
const catalog = require('./catalog.cjs');

const REPO = path.resolve(__dirname, '..', '..');
const LOCAL = path.join(REPO, 'design', 'local');
const RENDERER_URL = process.env.STUDIO_RENDERER_URL || 'http://127.0.0.1:5173';
const UI_URL = process.env.STUDIO_UI_URL || 'http://127.0.0.1:5174';
const PRELOAD = path.join(REPO, 'preload.js');
const REAL_PROFILE = path.join(app.getPath('appData'), 'Clips');
const CAPTURES = path.join(LOCAL, 'captures');
const DOC_PATH = path.join(LOCAL, 'canvas.json');
const CHANNELS_PATH = path.join(LOCAL, 'channels.json');
// the app plays its boot sound on every load; a wall of frames booting at once is noise
const BOOT_MUTE_MS = 5000;
// how long a frame waits for main.js's own reveal before the host sends one, and how long the
// reveal takes to settle before the frame counts as ready
const REVEAL_WAIT_MS = 4000;
const REVEAL_SETTLE_MS = 900;

app.setPath('userData', path.join(LOCAL, 'host'));
protocol.registerSchemesAsPrivileged([{ scheme: 'studio', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);

let win = null;
const backends = new Map();
const guests = new Map(); // webContents id -> { wc, scenario, frameId, readyAt }
const sessions = new Map(); // session storagePath -> scenario
const scenarioSessions = new Map(); // scenario -> Set of sessions
const partitions = new Map(); // scenario:frame -> partition name
const routed = new Set();
// main.js reveals its one window once per process; frames that boot after that get the reveal from us
const revealed = new Set();
const launchStamp = Date.now().toString(36);
const blockedRequests = [];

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
  frames: [],
};

function buildFrames() {
  const removed = new Set(saved.removed || []);
  const frames = [...catalog.defaultFrames(), ...(saved.added || [])].filter((f) => !removed.has(f.id));
  for (const f of frames) Object.assign(f, saved.frames[f.id] || {});
  doc.frames = catalog.layout(frames);
}
buildFrames();

let saveTimer = null;
function saveDoc() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(LOCAL, { recursive: true });
    fs.writeFileSync(DOC_PATH, JSON.stringify(saved, null, 1));
  }, 300);
}

function pushDoc() {
  if (win && !win.isDestroyed()) win.webContents.send('studio:doc', doc);
}

function frameById(id) {
  return doc.frames.find((f) => f.id === id) || null;
}

function updateFrame(id, patch) {
  const f = frameById(id);
  if (!f) throw new Error(`no frame ${id}`);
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
  b = new Backend({ name, dir: scenarioDir(name), realProfile: REAL_PROFILE, logDir: path.join(LOCAL, 'logs') });
  b.on('channels', (list) => routeChannels(list));
  b.on('send', (to, channel, args) => {
    if (channel === 'boot-reveal') {
      revealed.add(name);
      for (const g of guests.values()) if (g.scenario === name && (to === '*' || to === g.wc.id)) reveal(g, true);
    }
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
  const part = `studio-${name}-${String(frameId).replace(/[^a-z0-9-]/gi, '')}-${launchStamp}`;
  const dir = path.join(app.getPath('userData'), 'Partitions', part);
  for (const sub of ['Local Storage', 'IndexedDB']) {
    const src = path.join(REAL_PROFILE, sub);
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
    if (local || /^(GET|HEAD|OPTIONS)$/.test(d.method) || !/^(https?|wss?):/.test(d.url)) return cb({});
    blockedRequests.push({ scenario: name, method: d.method, url: d.url, t: Date.now() });
    if (blockedRequests.length > 200) blockedRequests.shift();
    cb({ cancel: true });
  });
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));
  if (!scenarioSessions.has(name)) scenarioSessions.set(name, new Set());
  scenarioSessions.get(name).add(ses);
  installHooks(ses, name);
  partitions.set(key, part);
  backendFor(name);
  return part;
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
  revealed.delete(name);
  if (b) await b.stop();
  if (wipe) fs.rmSync(path.join(scenarioDir(name), 'overlay'), { recursive: true, force: true });
  backendFor(name);
  for (const g of guests.values()) if (g.scenario === name && !g.wc.isDestroyed()) g.wc.reloadIgnoringCache();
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
  const g = { wc, scenario, frameId: null, readyAt: 0, loadedAt: 0 };
  guests.set(wc.id, g);
  const id = wc.id;
  wc.setAudioMuted(true);
  wc.on('preload-error', (_e, file, error) => console.warn(`studio: preload in ${g.frameId || id} failed (${file}):`, error));
  wc.on('console-message', (e) => {
    if (e.level === 'error') console.warn(`[${g.frameId || id}] ${e.message}`);
  });
  wc.on('ipc-message', (_e, channel, ...args) => {
    if (channel === 'renderer-ready') awaitReveal(g);
    backendFor(g.scenario).emitToMain(id, channel, args);
  });
  wc.on('ipc-message-sync', (e) => {
    e.returnValue = null;
  });
  wc.on('did-start-loading', () => {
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

// the renderer holds its first paint behind 'boot-reveal'. main.js sends it once per process, to
// whichever frames are up by then; any frame after that, or one main.js is slow for, gets it here
function awaitReveal(g) {
  if (revealed.has(g.scenario)) return reveal(g);
  const load = g.loadId;
  setTimeout(() => {
    if (g.loadId === load && !g.revealAt && !g.wc.isDestroyed()) reveal(g);
  }, REVEAL_WAIT_MS);
}

function reveal(g, fromMain = false) {
  if (g.revealAt) return;
  g.revealAt = Date.now();
  if (!fromMain && !g.wc.isDestroyed()) g.wc.send('boot-reveal', { animate: false, logo: null });
  setTimeout(() => onRendererReady(g), REVEAL_SETTLE_MS);
}

async function onRendererReady(g) {
  if (g.readyAt || g.wc.isDestroyed()) return;
  g.readyAt = Date.now();
  setTimeout(() => {
    if (!g.wc.isDestroyed()) g.wc.setAudioMuted(false);
  }, Math.max(0, BOOT_MUTE_MS - (Date.now() - g.loadedAt)));
  const f = g.frameId && frameById(g.frameId);
  if (f) await applyView(g, f.view).catch((error) => console.warn(`studio: navigate ${f.id}: ${error.message}`));
  if (win && !win.isDestroyed()) win.webContents.send('studio:frame-ready', { frameId: g.frameId });
}

async function applyView(g, view) {
  if (!view) return;
  const { route, section, userId, clip, run } = view;
  if (route && route !== 'library') g.wc.send('cliplib-navigate', { view: route, section, userId });
  else if (route === 'library') g.wc.send('cliplib-navigate', { view: 'library' });
  if (typeof clip === 'number' || typeof clip === 'string') {
    const pick = JSON.stringify(clip);
    await g.wc.executeJavaScript(`(async () => {
      for (let i = 0; i < 50 && !window.legacyPlayer; i++) await new Promise((r) => setTimeout(r, 100));
      const list = (await window.clips.getClips()).slice().sort((a, b) => b.createdAt - a.createdAt);
      const pick = ${pick};
      const c = typeof pick === 'number' ? list[pick] : list.find((x) => x.originalName === pick);
      if (c && window.legacyPlayer) await window.legacyPlayer.openClip(c.originalName, c.customName);
      return c ? c.originalName : null;
    })()`, true);
  }
  if (typeof run === 'string' && run.trim()) {
    // after the route switch has painted
    await new Promise((r) => setTimeout(r, 600));
    await g.wc.executeJavaScript(`(async () => { ${run} })()`, true).catch((error) => console.warn(`studio: run in ${g.frameId}: ${error.message}`));
  }
}

function guestForFrame(frameId) {
  for (const g of guests.values()) if (g.frameId === frameId && !g.wc.isDestroyed()) return g;
  return null;
}

async function capture(frameId) {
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
ipcMain.handle('studio:zoom', fromUi((frameId, factor) => {
  const g = guestForFrame(frameId);
  if (g) g.wc.setZoomFactor(Math.min(5, Math.max(0.25, Number(factor) || 1)));
}));
ipcMain.handle('studio:frame-attached', fromUi((frameId, wcId) => {
  const g = guests.get(wcId);
  if (g) g.frameId = frameId;
  return Boolean(g);
}));
ipcMain.handle('studio:capture', fromUi(async (frameId) => {
  const { url, at } = await capture(frameId);
  return { url, at };
}));
ipcMain.handle('studio:navigate', fromUi(async (frameId) => {
  const g = guestForFrame(frameId);
  const f = frameById(frameId);
  if (g && f) await applyView(g, f.view);
}));
ipcMain.handle('studio:devtools', fromUi((frameId) => {
  const g = guestForFrame(frameId);
  if (g) g.wc.openDevTools({ mode: 'detach' });
}));
ipcMain.handle('studio:reset-scenario', fromUi((name) => restartScenario(name, true)));
ipcMain.handle('studio:add-scenario', fromUi((name) => {
  const clean = String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
  if (!clean) throw new Error('scenario needs a name');
  if (!doc.scenarios.includes(clean)) doc.scenarios.push(clean);
  saved.scenarios = doc.scenarios;
  saveDoc();
  pushDoc();
  return clean;
}));
ipcMain.handle('studio:open-log', fromUi((scenario) => shell.openPath(path.join(LOCAL, 'logs', `${scenario}.log`))));
ipcMain.handle('studio:reply', fromUi((id, ok, value) => {
  const call = uiCalls.get(id);
  if (!call) return;
  uiCalls.delete(id);
  if (ok) call.resolve(value);
  else call.reject(new Error(String(value)));
}));

// captures go stale when the renderer source changes; the ui re-captures what is visible
function watchSources() {
  let timer = null;
  try {
    fs.watch(path.join(REPO, 'src', 'renderer'), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.send('studio:source-changed', { at: Date.now() });
      }, 400);
    });
  } catch (error) {
    console.warn(`studio: no source watch: ${error.message}`);
  }
}

function cleanOldPartitions() {
  const dir = path.join(app.getPath('userData'), 'Partitions');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('studio-') && !name.endsWith(launchStamp)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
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
    },
  });
  win.webContents.on('will-attach-webview', (event, prefs, params) => {
    const part = String(params.partition || '');
    if (!String(params.src || '').startsWith(RENDERER_URL) || !part.startsWith('persist:studio-')) {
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
    if (u.host !== 'capture') return new Response('not found', { status: 404 });
    const file = path.join(CAPTURES, path.basename(decodeURIComponent(u.pathname)));
    return net.fetch(pathToFileURL(file).href);
  });
  cleanOldPartitions();
  routeChannels(readJson(CHANNELS_PATH, []));
  backendFor('live');
  createWindow();
  watchSources();
  require('./mcp.cjs').start({
    doc,
    frameById,
    addFrame,
    updateFrame,
    removeFrame,
    guestForFrame,
    capture,
    capturePath: (frameId) => path.join(CAPTURES, `${frameId}.png`),
    captureStudio: async () => {
      if (!win || win.isDestroyed()) throw new Error('studio window is closed');
      return (await win.webContents.capturePage()).toPNG();
    },
    askUi,
    applyView,
    restartScenario,
    backendState: async (name) => {
      const b = backends.get(name);
      const s = b ? await b.state() : { changes: [], blocked: [] };
      return { ...s, blockedRequests: blockedRequests.filter((r) => r.scenario === name) };
    },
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

