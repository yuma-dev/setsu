// main/mix/overlay.cjs with a pretend electron and a pretend engine: who has the volume keys, and when
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const until = async (what, check) => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(what);
};

const windows = [];
class Win extends EventEmitter {
  constructor(options) {
    super();
    Object.assign(this, { options, visible: false, ignores: true, opacity: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, said: [], webContents: Object.assign(new EventEmitter(), { send: (_c, m) => this.said.push(m), setWindowOpenHandler() {} }) });
    windows.push(this);
  }
  loadFile(file) { this.file = file; }
  setBounds(b) { this.bounds = b; }
  getBounds() { return this.bounds; }
  setIgnoreMouseEvents(on) { this.ignores = on; }
  setOpacity(v) { this.opacity = v; }
  isVisible() { return this.visible; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() { this.gone = true; }
  setAlwaysOnTop() {}
  setContentProtection(on) { this.hidden = on; }
  moveTop() {}
}
let mouse = { x: 2500, y: 600 };
const second = { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } };
const ipcMain = new EventEmitter();
const electron = { BaseWindow: Win, BrowserWindow: Win, ipcMain, screen: { getCursorScreenPoint: () => mouse, getDisplayNearestPoint: () => second } };

let folder, engine, store, overlay;
const lines = [];
let sockets = [];
before(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "setsu-overlay-"));
  process.env.APPDATA = folder;
  engine = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (d) => {
      for (const text of d.toString().split("\n").filter(Boolean)) {
        const m = JSON.parse(text);
        lines.push(m);
        if (m.token || m.cmd === "keys") socket.write('{"ok":true}\n');
      }
    });
    socket.on("close", () => (sockets = sockets.filter((s) => s !== socket)));
  });
  await new Promise((done) => engine.listen(0, "127.0.0.1", done));
  fs.mkdirSync(path.join(folder, "Setsu Mix", "engine"), { recursive: true });
  fs.writeFileSync(path.join(folder, "Setsu Mix", "engine", "control.json"), JSON.stringify({ port: engine.address().port, token: "t", pid: process.pid }));
  const load = Module._load;
  Module._load = (name, ...rest) => (name === "electron" ? electron : load(name, ...rest));
  store = require("../../main/mix/overlay-prefs.cjs");
  overlay = require("../../main/mix/overlay.cjs")(() => {});
});
after(() => {
  overlay.stop();
  engine.close();
  // the watcher on the folder has no other end
  setTimeout(() => process.exit(), 50).unref();
});
const page = () => windows.findLast((w) => w.options.webPreferences);
const dim = () => windows.findLast((w) => !w.options.webPreferences);
const tell = (m) => ipcMain.emit("overlay", { sender: page().webContents }, m);
const press = (m) => sockets.at(-1).write(JSON.stringify(m) + "\n");

test("off is off: no window and nobody asks for the keys", async () => {
  await new Promise((done) => setTimeout(done, 650));
  assert.equal(windows.length, 0);
  assert.equal(lines.length, 0);
});

test("the keys are only taken once the page can show something", async () => {
  store.set({ on: true });
  await until("no window", () => page());
  assert.equal(page().visible, false);
  assert.equal(page().hidden, true);
  assert.equal(lines.length, 0);
  tell({ ready: true });
  await until("keys not asked for", () => lines.some((l) => l.cmd === "keys"));
});

test("a press shows it where the mouse is, the screen goes dark behind it", async () => {
  await until("not listening", () => sockets.length === 1);
  press({ key: "up", shift: false, loud: { a: 1 } });
  await until("not shown", () => page().visible);
  assert.deepEqual(page().bounds, { x: 1920, y: 0, width: 1920, height: 132 });
  const m = page().said.at(-1);
  assert.equal(m.key, "up");
  assert.equal(m.open, true);
  assert.equal(m.width, 1920);
  tell({ dark: true });
  await until("not dark", () => Math.abs(dim().opacity - 0.58) < 0.001);
  assert.deepEqual(dim().bounds, second.bounds);
});

test("clicks go through until the mouse moves onto something", async () => {
  mouse = { x: 2880, y: 40 };
  await new Promise((done) => setTimeout(done, 60));
  tell({ near: [700, 0, 1200, 120], hits: [[800, 20, 1100, 80]] });
  mouse = { x: 2900, y: 45 };
  await until("not clickable", () => !page().ignores);
  assert.ok(page().said.some((m) => m.mouse === true));
  mouse = { x: 2900, y: 700 };
  await until("still clickable", () => page().ignores);
  tell({ dark: false });
  tell({ gone: true });
  assert.equal(page().visible, false);
  await until("still dark", () => !dim().visible);
});

test("the keys are windows' again when the page is gone or it is switched off", async () => {
  tell({ ready: false });
  await until("still has them", () => sockets.length === 0);
  tell({ ready: true });
  await until("did not take them back", () => sockets.length === 1);
  store.set({ on: false });
  await until("still has them", () => sockets.length === 0);
  assert.equal(page().gone, true);
});
