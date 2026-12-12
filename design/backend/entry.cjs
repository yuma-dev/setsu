'use strict';
// one studio backend = setsu's real main.js for one scenario, in its own electron process, started
// by the host with an ipc channel. order matters: overlay fs and guards go in before main.js or
// any of its modules load, so even their top-level requires get the wrapped versions.

const path = require('path');
const os = require('os');
const Module = require('module');
const electron = require('electron');

const REPO = path.resolve(__dirname, '..', '..');
const scenarioDir = process.env.STUDIO_SCENARIO_DIR;
const realProfile = process.env.STUDIO_REAL_PROFILE;
if (!scenarioDir || !realProfile || typeof process.send !== 'function') {
  console.error('studio backend: started without STUDIO_SCENARIO_DIR, STUDIO_REAL_PROFILE or an ipc channel');
  process.exit(2);
}

const chromiumDir = path.join(scenarioDir, 'chromium');
electron.app.setPath('userData', chromiumDir);
electron.app.setPath('sessionData', chromiumDir);

const cow = require('./cow-fs.cjs');
cow.install({ overlayDir: path.join(scenarioDir, 'overlay'), scratch: [os.tmpdir(), chromiumDir, electron.app.getPath('temp')] });

const guards = require('./guards.cjs');
guards.install({ cow });

const shim = require('./electron-shim.cjs');
shim.setVirtualUserData(realProfile);
const fakeElectron = shim.build({ guardFetch: guards.guardFetch });

const updaterStub = {
  init() {},
  async checkForUpdates() {
    return { updateAvailable: false, currentVersion: require(path.join(REPO, 'package.json')).version };
  },
  async checkPostUpdateMarker() {
    return null;
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const from = parent && parent.filename ? parent.filename : '';
  if (request === 'electron' && !from.startsWith(__dirname)) return fakeElectron;
  if (request === 'electron-reloader') return () => {};
  if (request.endsWith('/updater') || request.endsWith('/updater.js')) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === path.join(REPO, 'main', 'updater.js')) return updaterStub;
  }
  return origLoad.apply(this, arguments);
};

const pendingChannels = new Set();
let channelTimer = null;

const bridge = {
  send(to, channel, args) {
    post({ t: 'send', to, channel, args });
  },
  channelAdded(channel) {
    pendingChannels.add(channel);
    if (!channelTimer) {
      channelTimer = setTimeout(() => {
        channelTimer = null;
        post({ t: 'channels', handle: [...pendingChannels] });
        pendingChannels.clear();
      }, 20);
    }
  },
  mainLoaded() {
    post({ t: 'ready' });
  },
  relaunch() {
    post({ t: 'relaunch' });
  },
  webRequest(hook) {
    post({ t: 'webrequest', hook });
  },
};
shim.attachBridge(bridge);

function post(msg) {
  try {
    process.send(msg);
  } catch (error) {
    // a payload v8 can't clone (functions, native handles) would kill the channel, send it as JSON
    try {
      process.send(JSON.parse(JSON.stringify(msg)));
    } catch (_) {
      console.error(`studio backend: dropped ${msg.t} ${msg.channel || ''}: ${error.message}`);
    }
  }
}

function makeEvent(senderId) {
  const sender = shim.senderFor(senderId);
  return {
    sender,
    senderFrame: { url: sender.getURL(), routingId: 0, processId: 0, frameTreeNodeId: 0 },
    frameId: 0,
    processId: 0,
    ports: [],
    reply: (channel, ...args) => sender.send(channel, ...args),
    returnValue: undefined,
    preventDefault() {},
  };
}

function errorOut(error) {
  if (!error || typeof error !== 'object') return { message: String(error) };
  return { message: error.message, code: error.code, stack: error.stack };
}

// loaded on first use, after main.js, so library-fs comes from the same module cache
let data = null;
function fakeData() {
  if (data) return data;
  data = require('./fake-data.cjs').makeData({
    cow,
    overlayDir: path.join(scenarioDir, 'overlay'),
    getSettings: async () => {
      const handler = await shim.ipcMain.waitForHandler('get-settings', 5000);
      return handler ? handler({}) : null;
    },
    // main.js's own handlers, so a write goes where and how the app writes it
    invoke: async (channel, ...args) => {
      const handler = await shim.ipcMain.waitForHandler(channel, 5000);
      if (!handler) throw new Error(`main.js has no ${channel} handler`);
      return handler({}, ...args);
    },
  });
  return data;
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'invoke') {
    const handler = await shim.ipcMain.waitForHandler(msg.channel, 5000);
    if (!handler) {
      post({ t: 'reply', id: msg.id, ok: false, error: { message: `No handler registered for '${msg.channel}'` } });
      return;
    }
    try {
      const value = await handler(makeEvent(msg.sender), ...(msg.args || []));
      post({ t: 'reply', id: msg.id, ok: true, value });
    } catch (error) {
      post({ t: 'reply', id: msg.id, ok: false, error: errorOut(error) });
    }
  } else if (msg.t === 'emit') {
    shim.ipcMain.emit(msg.channel, makeEvent(msg.sender), ...(msg.args || []));
  } else if (msg.t === 'guest') {
    const main = shim.getMainWindow();
    if (msg.op === 'load') {
      shim.senderFor(msg.sender)._url = msg.url || '';
      if (main) {
        if (!main._shownOnce) {
          main._shownOnce = true;
          main.emit('ready-to-show');
          main.emit('show');
        }
        main.webContents.emit('dom-ready');
        main.webContents.emit('did-finish-load');
      }
    } else if (msg.op === 'gone') {
      shim.guestGone(msg.sender);
    }
  } else if (msg.t === 'webrequest-call') {
    const listener = shim.webRequestHooks.get(msg.hook);
    if (!listener) return post({ t: 'reply', id: msg.id, ok: true, value: {} });
    try {
      listener(msg.details, (result) => post({ t: 'reply', id: msg.id, ok: true, value: result || {} }));
    } catch (error) {
      post({ t: 'reply', id: msg.id, ok: true, value: {} });
    }
  } else if (msg.t === 'data') {
    try {
      const fn = fakeData()[msg.op];
      if (typeof fn !== 'function') throw new Error(`unknown data op ${msg.op}`);
      post({ t: 'reply', id: msg.id, ok: true, value: await fn(msg.args || {}) });
    } catch (error) {
      post({ t: 'reply', id: msg.id, ok: false, error: errorOut(error) });
    }
  } else if (msg.t === 'state') {
    post({ t: 'state', id: msg.id, changes: cow.changes(), blocked: guards.blocked() });
  } else if (msg.t === 'metrics') {
    const procs = electron.app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, mb: Math.round(m.memory.workingSetSize / 1024), cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10 }));
    post({ t: 'reply', id: msg.id, ok: true, value: { heapMb: Math.round(process.memoryUsage().heapUsed / 1048576), procs } });
  }
});

process.on('uncaughtException', (error) => console.error('studio backend uncaught:', error));
process.on('unhandledRejection', (error) => console.error('studio backend unhandled:', error));
process.on('disconnect', () => process.exit(0));

// scenario traits from the host, fixed for this process: a change restarts the backend
function applyTraits(t) {
  const hide = [];
  if (t.signedOut) {
    // main/cliplib-auth-store.js keeps the token here; without it the app is signed out
    const auth = path.join(realProfile, 'cliplib-auth.json').toLowerCase();
    hide.push((k) => k === auth);
  }
  if (t.library === 'empty' || t.library === 'few') {
    let loc = null;
    try {
      loc = JSON.parse(cow.orig.readFileSync(path.join(realProfile, 'settings.json'), 'utf8')).clipLocation;
    } catch (_) {}
    if (loc) {
      const { VIDEO_EXTENSIONS } = require(path.join(REPO, 'main', 'library-fs.js'));
      const dir = path.resolve(loc).toLowerCase();
      const keep = new Set();
      if (t.library === 'few') {
        const vids = [];
        for (const name of cow.orig.readdirSync(loc)) {
          if (!VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
          try {
            vids.push({ k: path.join(dir, name.toLowerCase()), at: cow.orig.statSync(path.join(loc, name)).mtimeMs });
          } catch (_) {}
        }
        vids.sort((a, b) => b.at - a.at);
        for (const v of vids.slice(0, Math.max(1, Number(t.few) || 6))) keep.add(v.k);
      }
      hide.push((k) => path.dirname(k) === dir && VIDEO_EXTENSIONS.has(path.extname(k)) && !keep.has(k));
    } else console.warn('studio backend: no clipLocation in the real settings, library trait skipped');
  }
  if (hide.length) cow.hide((abs) => hide.some((h) => h(abs.toLowerCase())));
  if (t.offline) guards.setOffline(true);
  // main/experiments.js: a set env forces exactly that set, an unknown id forces none
  if (Array.isArray(t.experiments)) process.env.SETSU_EXPERIMENTS = t.experiments.length ? t.experiments.join(',') : 'none';
}
try {
  applyTraits(JSON.parse(process.env.STUDIO_TRAITS || '{}'));
} catch (error) {
  console.error(`studio backend: traits not applied: ${error.message}`);
}

process.chdir(REPO);
require(path.join(REPO, 'main.js'));
