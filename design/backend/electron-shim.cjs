'use strict';
// what setsu's main process sees as `require('electron')` inside a studio backend. windows are
// fakes: the renderers are webview guests in the studio host, so webContents.send and event.sender
// route back over the bridge. app.getPath('userData') answers the real profile (reads go through
// the overlay), while chromium itself runs on a scratch profile.

const path = require('path');
const { EventEmitter } = require('events');
const real = require('electron');

const REPO = path.resolve(__dirname, '..', '..');
const pkg = require(path.join(REPO, 'package.json'));

let bridge = null;
let virtualUserData = null;
const windows = [];
let mainWindow = null;
const senders = new Map();

// unknown members become no-ops so a call we did not think of cannot crash main.js. never `then`,
// an `await` on a window would hang
function lenient(target) {
  return new Proxy(target, {
    get(t, k, r) {
      if (k in t || typeof k === 'symbol' || k === 'then' || k === 'toJSON') return Reflect.get(t, k, r);
      return () => undefined;
    },
  });
}

// webRequest hooks main.js puts on its window's session (feed media auth). the host installs them
// on every frame's session and calls back here per request
const webRequestHooks = new Map();
let nextHookId = 1;
function hook(event) {
  return (filter, listener) => {
    if (typeof filter === 'function') {
      listener = filter;
      filter = { urls: ['<all_urls>'] };
    }
    if (!listener) return;
    const id = nextHookId++;
    webRequestHooks.set(id, listener);
    if (bridge) bridge.webRequest({ id, event, urls: (filter && filter.urls) || ['<all_urls>'] });
  };
}

const fakeSession = lenient(
  Object.assign(new EventEmitter(), {
    webRequest: lenient({ onBeforeSendHeaders: hook('onBeforeSendHeaders'), onHeadersReceived: hook('onHeadersReceived') }),
    protocol: lenient({}),
    clearCache: async () => {},
    clearStorageData: async () => {},
    getUserAgent: () => real.session.defaultSession.getUserAgent(),
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
  }),
);

const fakeDebugger = lenient(
  Object.assign(new EventEmitter(), {
    attach: () => {},
    detach: () => {},
    isAttached: () => false,
    sendCommand: async () => ({}),
  }),
);

class FakeWebContents extends EventEmitter {
  constructor(win, broadcast) {
    super();
    this.id = -1000 - windows.length;
    this._win = win;
    this._broadcast = broadcast;
    this._url = '';
    this.session = fakeSession;
    this.debugger = fakeDebugger;
  }
  send(channel, ...args) {
    if (this._broadcast && bridge) bridge.send('*', channel, args);
  }
  isDestroyed() {
    return false;
  }
  isLoading() {
    return false;
  }
  getURL() {
    return this._url;
  }
  getOwnerBrowserWindow() {
    return this._win;
  }
  getType() {
    return 'window';
  }
  getOSProcessId() {
    return 0;
  }
  async executeJavaScript() {
    return undefined;
  }
  async capturePage() {
    return real.nativeImage.createEmpty();
  }
  setWindowOpenHandler() {}
  getUserAgent() {
    return real.session.defaultSession.getUserAgent();
  }
}

class FakeBrowserWindow extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.id = 9000 + windows.length;
    // the window that loads preload.js is setsu's main window; its sends reach every guest
    const isMain = !mainWindow && Boolean(opts.webPreferences && /preload\.js$/.test(String(opts.webPreferences.preload || '')));
    this.webContents = lenient(new FakeWebContents(this, isMain));
    this._bounds = { x: 0, y: 0, width: opts.width || 1600, height: opts.height || 900 };
    this._destroyed = false;
    const self = lenient(this);
    this.webContents._win = self;
    windows.push(self);
    if (isMain) mainWindow = self;
    return self;
  }
  static getAllWindows() {
    return windows.filter((w) => !w._destroyed);
  }
  static getFocusedWindow() {
    return mainWindow;
  }
  static fromWebContents(wc) {
    if (!wc) return null;
    if (wc._win) return wc._win;
    return mainWindow;
  }
  static fromId(id) {
    return windows.find((w) => w.id === id) || null;
  }
  async loadURL(url) {
    this.webContents._url = url;
    if (this === mainWindow && bridge) bridge.mainLoaded();
  }
  async loadFile(file) {
    return this.loadURL(`file://${file}`);
  }
  isDestroyed() {
    return this._destroyed;
  }
  destroy() {
    this._destroyed = true;
    this.emit('closed');
  }
  close() {
    this.destroy();
  }
  isVisible() {
    return true;
  }
  isMinimized() {
    return false;
  }
  isMaximized() {
    return true;
  }
  isFocused() {
    return true;
  }
  isFullScreen() {
    return false;
  }
  getBounds() {
    return { ...this._bounds };
  }
  getContentBounds() {
    return { ...this._bounds };
  }
  setBounds(b) {
    Object.assign(this._bounds, b);
  }
  getSize() {
    return [this._bounds.width, this._bounds.height];
  }
  getContentSize() {
    return this.getSize();
  }
  getPosition() {
    return [this._bounds.x, this._bounds.y];
  }
  getNativeWindowHandle() {
    return Buffer.alloc(8);
  }
  getTitle() {
    return 'Setsu';
  }
}

// event.sender for a guest: sends go to that guest only
function senderFor(id) {
  let s = senders.get(id);
  if (s) return s;
  const ee = new EventEmitter();
  s = lenient(
    Object.assign(ee, {
      id,
      _guest: true,
      _destroyed: false,
      send: (channel, ...args) => {
        if (!s._destroyed && bridge) bridge.send(id, channel, args);
      },
      isDestroyed: () => s._destroyed,
      isLoading: () => false,
      getOwnerBrowserWindow: () => mainWindow,
      getType: () => 'window',
      getURL: () => s._url || '',
      getOSProcessId: () => 0,
      session: fakeSession,
      debugger: fakeDebugger,
      startDrag: () => {},
      executeJavaScript: async () => undefined,
      capturePage: async () => real.nativeImage.createEmpty(),
    }),
  );
  s._win = null;
  senders.set(id, s);
  return s;
}

function guestGone(id) {
  const s = senders.get(id);
  if (!s) return;
  s._destroyed = true;
  s.emit('destroyed');
  senders.delete(id);
}

class FakeIpcMain extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this._handlers = new Map();
    this._waiters = new Map();
  }
  handle(channel, fn) {
    if (this._handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
    this._handlers.set(channel, fn);
    if (bridge) bridge.channelAdded(channel);
    const waiting = this._waiters.get(channel);
    if (waiting) {
      this._waiters.delete(channel);
      for (const w of waiting) w();
    }
  }
  handleOnce(channel, fn) {
    this.handle(channel, (...args) => {
      this.removeHandler(channel);
      return fn(...args);
    });
  }
  removeHandler(channel) {
    this._handlers.delete(channel);
  }
  // a guest may invoke before a lazily registered handler exists, wait a bit like a slow main would
  async waitForHandler(channel, ms) {
    if (this._handlers.has(channel)) return this._handlers.get(channel);
    await new Promise((resolve) => {
      const list = this._waiters.get(channel) || [];
      list.push(resolve);
      this._waiters.set(channel, list);
      setTimeout(resolve, ms);
    });
    return this._handlers.get(channel) || null;
  }
}

const ipcMain = new FakeIpcMain();

const app = new Proxy(real.app, {
  get(t, k) {
    switch (k) {
      case 'getPath':
        return (name) => (name === 'userData' ? virtualUserData : t.getPath(name));
      case 'setPath':
        return (name, value) => {
          if (name === 'userData') virtualUserData = value;
        };
      case 'getVersion':
        return () => pkg.version;
      case 'getName':
        return () => pkg.name;
      case 'getAppPath':
        return () => REPO;
      case 'requestSingleInstanceLock':
        return () => true;
      case 'releaseSingleInstanceLock':
      case 'setAsDefaultProtocolClient':
      case 'removeAsDefaultProtocolClient':
      case 'setLoginItemSettings':
      case 'setJumpList':
      case 'setUserTasks':
      case 'focus':
      case 'quit':
      case 'exit':
      case 'setBadgeCount':
        return () => true;
      case 'isDefaultProtocolClient':
        return () => false;
      case 'getLoginItemSettings':
        return () => ({ openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] });
      case 'relaunch':
        return () => bridge && bridge.relaunch();
      default: {
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      }
    }
  },
});

const fakeImageResult = (filePaths) => ({ canceled: true, filePaths: filePaths || [], filePath: undefined });
const dialog = lenient({
  showOpenDialog: async () => fakeImageResult(),
  showOpenDialogSync: () => undefined,
  showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
  showSaveDialogSync: () => undefined,
  showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
  showMessageBoxSync: () => 0,
  showErrorBox: () => {},
});

const shell = lenient({
  openExternal: async () => {},
  openPath: async () => '',
  showItemInFolder: () => {},
  trashItem: async (p) => {
    // a trashed clip disappears from the studio's view only
    require('fs').rmSync(p, { force: true, recursive: true });
  },
  beep: () => {},
  writeShortcutLink: () => true,
  readShortcutLink: () => ({ target: '' }),
});

class FakeTray extends EventEmitter {}
const Tray = new Proxy(FakeTray, { construct: () => lenient(new FakeTray()) });

class FakeNotification extends EventEmitter {
  static isSupported() {
    return true;
  }
  show() {}
  close() {}
}

const Menu = lenient({
  setApplicationMenu: () => {},
  getApplicationMenu: () => null,
  buildFromTemplate: () => lenient({ popup: () => {}, closePopup: () => {}, items: [] }),
});

function makeNet(guardFetch) {
  return new Proxy(real.net, {
    get(t, k) {
      if (k === 'fetch') return guardFetch(t.fetch.bind(t), 'net.fetch');
      if (k === 'request') {
        return (opts) => {
          const method = String((opts && opts.method) || 'GET').toUpperCase();
          if (method !== 'GET' && method !== 'HEAD') {
            const req = lenient(new EventEmitter());
            req.end = () => process.nextTick(() => req.emit('error', new Error(`blocked by the design studio: net ${method}`)));
            return req;
          }
          return t.request(opts);
        };
      }
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

function build({ guardFetch }) {
  const overrides = {
    app,
    BrowserWindow: FakeBrowserWindow,
    ipcMain,
    dialog,
    shell,
    Tray,
    Menu,
    Notification: FakeNotification,
    net: makeNet(guardFetch),
    globalShortcut: lenient({ register: () => true, isRegistered: () => false, unregister: () => {}, unregisterAll: () => {} }),
    autoUpdater: lenient(new EventEmitter()),
    crashReporter: lenient({}),
    powerSaveBlocker: lenient({ start: () => 0, stop: () => {}, isStarted: () => false }),
    protocol: lenient({ registerSchemesAsPrivileged: () => {}, handle: () => {}, isProtocolHandled: () => false }),
    session: new Proxy(real.session, { get: (t, k) => (k === 'defaultSession' ? fakeSession : k === 'fromPartition' ? () => fakeSession : Reflect.get(t, k)) }),
    webContents: lenient({ getAllWebContents: () => [], fromId: (id) => senders.get(id) || null, getFocusedWebContents: () => null }),
  };
  return new Proxy(real, { get: (t, k) => (k in overrides ? overrides[k] : Reflect.get(t, k)) });
}

function attachBridge(b) {
  bridge = b;
}

function setVirtualUserData(p) {
  virtualUserData = p;
}

module.exports = {
  build,
  attachBridge,
  setVirtualUserData,
  ipcMain,
  senderFor,
  guestGone,
  getMainWindow: () => mainWindow,
  webRequestHooks,
};
