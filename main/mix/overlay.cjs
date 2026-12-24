'use strict';
// the volume keys. the engine takes them from windows for as long as this holds the "keys" line
// (openwave/src/keys.rs), the page draws what they do. it stays loaded and hidden, so the first press
// has nothing to wait for. without a page that works the keys go back to windows
const path = require('node:path');
const fs = require('node:fs');
const { BaseWindow, BrowserWindow, ipcMain, screen } = require('electron');
const { line } = require('./client.cjs');
const { engineFile } = require('./paths.cjs');
const store = require('./overlay-prefs.cjs');

const DIM = 0.58;
const DIM_MS = 260;

module.exports = function start(log) {
  let prefs = store.get();
  let win = null;
  let dim = null;
  let keys = null;
  let retry = 0;
  let ready = false;
  let count = 6;
  let crashes = [];

  let shown = false;
  // where the mouse counts, in the window: `near` keeps it open, on `hits` a click is ours
  let near = null;
  let hits = [];
  let held = false;
  let solid = false;
  let mouse = 0;
  let inside = false;
  // a mouse that only happened to be there when it came up does not count
  let rest = null;

  // the setup page says it is open, for ten minutes at most. it darkens itself and shows all looks
  const setup = () => prefs.setup > Date.now();
  const send = (message) => win?.webContents.send('overlay', message);

  function windows() {
    if (win) return;
    const flat = {
      show: false, frame: false, thickFrame: false, hasShadow: false, roundedCorners: false, resizable: false, minimizable: false,
      maximizable: false, focusable: false, skipTaskbar: true, type: 'toolbar',
    };
    dim = new BaseWindow({ ...flat, backgroundColor: '#030406' });
    win = new BrowserWindow({
      ...flat,
      transparent: true,
      width: 1000,
      height: 132,
      title: 'Setsu Mix volume',
      webPreferences: {
        preload: path.join(__dirname, 'overlay-preload.cjs'),
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        // chromium stops drawing a hidden page, waking it up again costs the first frames of the press
        backgroundThrottling: false,
      },
    });
    for (const w of [dim, win]) {
      w.setAlwaysOnTop(true, 'screen-saver');
      w.setIgnoreMouseEvents(true);
      // nobody wants it in a clip or on stream
      if (!process.env.SETSU_OVERLAY_SEEN) w.setContentProtection(true);
    }
    dim.setOpacity(0);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('render-process-gone', (_e, { reason }) => {
      log('overlay-gone', { reason });
      crashes = [...crashes.filter((t) => Date.now() - t < 300000), Date.now()];
      stop();
      if (crashes.length < 4) setTimeout(apply, 2000);
    });
    win.loadFile(path.join(__dirname, '..', '..', 'renderer-dist', 'mix-app', 'overlay.html'));
  }

  // small windows, a clear one over the whole screen costs a game more than these
  function place() {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const area = display.workArea;
    const at = prefs.place[prefs.look];
    let box = area;
    if (!setup()) {
      if (prefs.look === 'dock') box = { ...area, height: 132, y: at === 'b' ? area.y + area.height - 132 : area.y };
      if (prefs.look === 'strips') {
        const width = Math.min(area.width, Math.max(760, count * 93 + 90));
        box = { x: at === 'b' ? area.x : area.x + area.width - width, y: area.y + area.height - 350, width, height: 350 };
      }
      if (prefs.look === 'side') box = { ...area, width: 390, x: at === 'b' ? area.x + area.width - 390 : area.x };
    }
    // on a screen with another scale the first call only moves it there
    for (let i = 0; i < 2; i++) win.setBounds(box);
    for (let i = 0; i < 2; i++) dim.setBounds(display.bounds);
    return { width: box.width, height: box.height };
  }

  function open(message = {}) {
    if (!win || !ready) return;
    const size = place();
    if (!shown) {
      shown = true;
      rest = screen.getCursorScreenPoint();
      win.showInactive();
      win.moveTop();
      mouse = setInterval(follow, 15);
    }
    send({ ...message, open: true, ...size, setup: setup(), prefs });
  }

  function close() {
    if (!shown) return;
    shown = held = inside = false;
    near = null;
    clearInterval(mouse);
    click(false);
    win?.hide();
    dark(false);
  }

  function click(on) {
    if (on === solid || !win) return;
    solid = on;
    win.setIgnoreMouseEvents(!on);
  }
  // asked for, not hooked. a mouse hook sits in the way of every game's mouse
  function follow() {
    if (!win) return;
    const p = screen.getCursorScreenPoint();
    if (rest && Math.hypot(p.x - rest.x, p.y - rest.y) < 3) return;
    rest = null;
    const b = win.getBounds();
    const [x, y] = [p.x - b.x, p.y - b.y];
    const on = ([left, top, right, bottom]) => x >= left && x <= right && y >= top && y <= bottom;
    click(held || hits.some(on));
    const now = held || (near ? on(near) : false);
    if (now !== inside) send({ mouse: (inside = now), x, y });
  }

  let shade = 0;
  let shadeTimer = 0;
  function dark(on) {
    const want = on && prefs.dark && !setup() ? DIM : 0;
    clearInterval(shadeTimer);
    if (!dim || want === shade) return;
    if (!dim.isVisible()) {
      dim.setOpacity(0);
      dim.showInactive();
      win.moveTop();
    }
    const [from, began] = [shade, Date.now()];
    shadeTimer = setInterval(() => {
      const t = Math.min(1, (Date.now() - began) / DIM_MS);
      shade = from + (want - from) * (1 - (1 - t) ** 3);
      dim?.setOpacity(shade);
      if (t < 1) return;
      clearInterval(shadeTimer);
      if (!want) dim?.hide();
    }, 16);
  }

  ipcMain.on('overlay', (event, message) => {
    if (event.sender !== win?.webContents) return;
    if (message.ready !== undefined) {
      ready = message.ready;
      ready ? take() : drop();
    }
    if (message.count) count = message.count;
    if (message.near) [near, hits] = [message.near, message.hits];
    if (message.held !== undefined) held = message.held;
    if (message.dark !== undefined) dark(message.dark);
    if (message.gone) close();
  });

  function take() {
    clearTimeout(retry);
    if (keys || !ready || !prefs.on) return;
    let info;
    try {
      info = JSON.parse(fs.readFileSync(engineFile('control.json'), 'utf8').replace(/^﻿/, ''));
    } catch {
      retry = setTimeout(take, 2000);
      return;
    }
    let step = 0;
    const mine = (keys = line(info.port, info.token, (reply) => {
      if (step === 0) {
        step = 1;
        if (!reply.ok) return mine.destroy();
        mine.write(JSON.stringify({ cmd: 'keys' }) + '\n');
        return;
      }
      if (step === 1) {
        step = 2;
        // an engine from before eval.30 does not know the command
        if (prefs.taken !== !!reply.error) prefs = store.set({ taken: !!reply.error });
        log('keys', reply.error ? { error: reply.error } : {});
        if (reply.error) return mine.destroy();
        if (setup()) mine.write('{"setup":true}\n');
        return;
      }
      if (reply.key && !reply.up && !shown) open(reply);
      else send(reply);
    }, () => {
      if (keys !== mine) return;
      keys = null;
      if (prefs.on && ready) retry = setTimeout(take, step === 2 ? 1500 : 10000);
    }));
  }
  function drop() {
    clearTimeout(retry);
    const line = keys;
    keys = null;
    line?.destroy();
  }

  function stop() {
    drop();
    clearInterval(mouse);
    clearInterval(shadeTimer);
    win?.destroy();
    dim?.destroy();
    win = dim = null;
    ready = shown = solid = held = inside = false;
    shade = 0;
  }

  function apply() {
    if (!prefs.on) return stop();
    windows();
    take();
  }

  store.watch((next) => {
    const was = prefs;
    const wasSetup = keys && was.setup > Date.now();
    prefs = next;
    apply();
    send({ prefs });
    if (!prefs.on) return;
    if (setup() !== !!wasSetup) keys?.write(JSON.stringify({ setup: setup() }) + '\n');
    // a look picked on the setup or settings page shows itself
    const again = setup() && wasSetup && prefs.setup !== was.setup;
    const other = again || prefs.look !== was.look || prefs.place[prefs.look] !== was.place[prefs.look];
    if (was.on && other) open({ look: true });
  });
  // made after logon settled, like a kept window
  setTimeout(apply, process.argv.includes('--background') ? 4000 : 500);
  return { stop };
};
