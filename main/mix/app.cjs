'use strict';
// Setsu Mix as `Setsu.exe --mix` (main.js hands over before anything else loads): tray icon,
// Ctrl+Alt+M and one window with the same page as the Mix tab in setsu. runs at logon with
// --background (tray only). closing the window only hides it, audio never depends on this process,
// the engine runs on its own. setsu sets it up and starts it, main/mix/setsu.js
//
// the service starts the engine at logon, long before windows gets to this one. it also looks at the
// run value below, so autostart off means no engine either. this starts it when that did not work

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, screen } = require('electron');

const HOTKEY = 'Control+Alt+M';
const RUN_NAME = 'SetsuAudio';
const ENGINE = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Setsu Audio', 'Setsu Audio.exe');
const { engineFile } = require('./paths.cjs');
const DATA = path.join(process.env.APPDATA, 'Setsu Mix');
// dev runs as `electron . --mix`, the app path has to stay in the run value
const ARGS = app.isPackaged ? ['--mix', '--background'] : [app.getAppPath(), '--mix', '--background'];
// a real file for the tray and the window, outside the asar (scripts/vendor-mix.mjs)
const ICON = app.isPackaged ? path.join(process.resourcesPath, 'mix', 'mix.ico') : path.join(__dirname, 'mix.ico');

app.setName('Setsu Mix');
app.setAppUserModelId('com.setsu.mix');
app.setPath('userData', path.join(DATA, 'app'));
// one renderer, no spellcheck, no autofill, nothing that wakes up while the window is hidden
app.commandLine.appendSwitch('disable-features', 'SpellCheck,AutofillServerCommunication,MediaRouter');

let win = null;
let tray = null;
let quitting = false;
const startedAt = Date.now();

const log = (event, data = {}) => {
  try {
    const file = path.join(DATA, 'app.jsonl');
    if (fs.existsSync(file) && fs.statSync(file).size > 2 ** 20) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\n');
  } catch {}
};

let launches = [];
function engineAlive() {
  try {
    const { pid } = JSON.parse(fs.readFileSync(engineFile('control.json'), 'utf8').replace(/^\uFEFF/, ''));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function supervise() {
  if (fs.existsSync(path.join(DATA, 'paused')) || engineAlive() || !fs.existsSync(ENGINE)) return;
  const now = Date.now();
  launches = launches.filter((t) => now - t < 300000);
  // the service watchdog may be relaunching it already, and the engine is single instance
  if (launches.length >= 3 || (launches.length && now - launches[launches.length - 1] < 15000)) return;
  launches.push(now);
  // its own folder as working directory, this one would stay locked for as long as it runs
  const child = spawn(ENGINE, ['--headless'], { cwd: path.dirname(ENGINE), detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', (e) => log('launch-error', { code: e.code }));
  child.unref();
  log('launch', { pid: child.pid });
}

const boundsFile = () => path.join(app.getPath('userData'), 'window.json');
function savedBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'));
    const area = screen.getDisplayMatching(b).workArea;
    if (b.x >= area.x - 40 && b.y >= area.y - 10 && b.x < area.x + area.width - 100 && b.y < area.y + area.height - 60) return b;
  } catch {}
  return { width: 1180, height: 720 };
}
let saveTimer = 0;
function saveBounds() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!win || win.isMinimized() || win.isMaximized()) return;
    try {
      fs.writeFileSync(boundsFile(), JSON.stringify(win.getBounds()));
    } catch {}
  }, 400);
}

function makeWindow() {
  win = new BrowserWindow({
    ...savedBounds(),
    minWidth: 760,
    minHeight: 480,
    show: false,
    title: 'Setsu Mix',
    icon: ICON,
    backgroundColor: '#050608',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#050608', symbolColor: '#a9a9b4', height: 38 },
    webPreferences: {
      preload: path.join(__dirname, 'app-preload.cjs'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: true,
    },
  });
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  win.on('hide', () => {
    clearTimeout(idleTimer);
    if (!prefs.keepReady) idleTimer = setTimeout(() => win && !win.isVisible() && win.destroy(), IDLE_MS);
  });
  win.on('show', () => clearTimeout(idleTimer));
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('closed', () => {
    win = null;
    ready = false;
  });
  win.once('ready-to-show', () => (ready = true));
  win.loadFile(path.join(__dirname, '..', '..', 'renderer-dist', 'mix-app', 'index.html'));
}

// a hidden window costs its renderer (~110 MB), after this long it goes. a kept one shows in ~10 ms, a
// fresh one paints in ~0.5 s (measured 532 ms, app.jsonl "shown"). "Keep window ready" in the tray
// menu trades the memory for always instant: made hidden at start and never dropped
const IDLE_MS = 10 * 60 * 1000;
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json');
let prefs = { keepReady: false };
try {
  prefs = { ...prefs, ...JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) };
} catch {}
function setKeepReady(on) {
  prefs.keepReady = on;
  try {
    fs.writeFileSync(prefsFile(), JSON.stringify(prefs));
  } catch {}
  clearTimeout(idleTimer);
  if (on && !win) makeWindow();
  else if (!on && win && !win.isVisible()) win.destroy();
  tray?.setContextMenu(menu());
}
let idleTimer = 0;
let ready = false;

function show() {
  const asked = Date.now();
  const fresh = !win;
  if (fresh) makeWindow();
  const reveal = () => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    log('shown', { ms: Date.now() - asked, fresh });
  };
  if (!ready) win.once('ready-to-show', reveal);
  else reveal();
}
function toggle() {
  if (win && win.isVisible() && win.isFocused() && !win.isMinimized()) win.hide();
  else show();
}

const runsAtLogon = () => app.getLoginItemSettings({ path: process.execPath, args: ARGS, name: RUN_NAME }).openAtLogin;
function setLogon(on) {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: ARGS, name: RUN_NAME });
  tray?.setContextMenu(menu());
}
function menu() {
  return Menu.buildFromTemplate([
    { label: 'Open Setsu Mix', click: show },
    // same exe without --mix, setsu's own single instance lock brings an open window forward
    ...(app.isPackaged ? [{ label: 'Open Setsu', click: () => spawn(process.execPath, [], { detached: true, stdio: 'ignore' }).unref() }] : []),
    { type: 'separator' },
    { label: 'Start with Windows', type: 'checkbox', checked: runsAtLogon(), click: (item) => setLogon(item.checked) },
    { label: 'Keep window ready', sublabel: 'Opens instantly, uses about 100 MB more', type: 'checkbox', checked: prefs.keepReady, click: (item) => setKeepReady(item.checked) },
    { label: 'Quit', sublabel: 'Audio keeps playing', click: () => ((quitting = true), app.quit()) },
  ]);
}

// setsu reads this to know the tray app runs and which exe it came from (an older setsu install)
const PID_FILE = path.join(DATA, 'app.json');

if (process.argv.includes('--quit') || !app.requestSingleInstanceLock()) app.quit();
else {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, exe: process.execPath }));
  } catch {}
  app.on('second-instance', (_e, argv) => {
    if (argv.includes('--quit')) return void ((quitting = true), app.quit());
    // a logon start racing one setsu already made
    if (!argv.includes('--background')) show();
  });
  // the window hides instead of closing, so this only runs on quit
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => (quitting = true));
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    try {
      if (JSON.parse(fs.readFileSync(PID_FILE, 'utf8')).pid === process.pid) fs.rmSync(PID_FILE);
    } catch {}
  });
  app.whenReady().then(() => {
    supervise();
    setInterval(supervise, 5000);
    require('./app-icon').register(ipcMain, app);
    require('./backup').register(ipcMain, app);

    tray = new Tray(nativeImage.createFromPath(ICON));
    tray.setToolTip('Setsu Mix');
    tray.on('click', toggle);
    // set, not popped up: windows then places it at the tray. rebuilt whenever a checkbox changes
    tray.setContextMenu(menu());
    if (!globalShortcut.register(HOTKEY, toggle)) log('hotkey-taken', { hotkey: HOTKEY });

    if (!process.argv.includes('--background')) show();
    // after logon settles, a window made right at login competes with everything else starting
    else if (prefs.keepReady) setTimeout(() => !win && makeWindow(), 15000);
    require('./overlay.cjs')(log);
    log('start', { ms: Date.now() - startedAt, background: process.argv.includes('--background') });
  });
}
