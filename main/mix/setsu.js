'use strict';
// setsu's side of Setsu Mix, the counterpart of main/clipdip.js for the recorder. the engine ships
// in resources/mix (scripts/vendor-mix.mjs), the tray app is this same exe with --mix
// (main/mix/app.cjs). nothing here runs unless the setsu_mix experiment is on.
//
// - setup: the bundled `Setsu Audio.exe --setup`, one uac prompt. it installs the engine to
//   Program Files and the SetsuAudio service, then autostart and the tray app follow
// - updates: a newer bundled engine is staged in %LOCALAPPDATA%\Setsu Audio\update and the service
//   swaps it in (--apply-update, no uac). the running engine keeps going on the old file until
//   the user restarts it, a restart is ~3 s of silence and drops the devices for a moment
// - the service exe and the device helper only change through --repair (uac), so that is a button
//
// the engine is never restarted from here without a click

const { app, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const logger = require('../../utils/logger');
const { engineFile } = require('./paths.cjs');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
// same name the standalone build used, so the old value gets repointed instead of doubled
const RUN_VALUE = 'SetsuAudio';
const ENGINE_EXE = 'Setsu Audio.exe';
// what --apply-update takes, the rest needs --repair (openwave src/vdev/service.rs UPDATABLE)
const VST_EXE = 'Setsu Mix VST.exe';
const UPDATABLE = [ENGINE_EXE, VST_EXE];
const SERVICE_EXE = 'Setsu Mix Service.exe';
// names from before eval.13. an install keeps them until its next --repair, and its service only
// takes the plugin worker under the old one
const OLD_NAMES = { [VST_EXE]: 'openwave-vst-worker.exe', [SERVICE_EXE]: 'openwave-vdev-svc.exe' };
const RESTART_REQUIRED = 3010;
const CANCELLED = 1223;

const bundleDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'mix') : path.join(app.getAppPath(), 'vendor', 'mix'));
const installDir = () => path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Setsu Audio');
const mixData = () => path.join(process.env.APPDATA, 'Setsu Mix');
const updateDir = () => path.join(process.env.LOCALAPPDATA, 'Setsu Audio', 'update');
// the standalone build from scripts/install-mix-app.ps1, before the tray app moved into setsu
const legacyDir = () => path.join(process.env.LOCALAPPDATA, 'Programs', 'Setsu Mix');
const shortcutPath = () => path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Setsu Mix.lnk');
// dev runs as `electron . --mix`
const appArgs = (...rest) => (app.isPackaged ? ['--mix', ...rest] : [app.getAppPath(), '--mix', ...rest]);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const manifest = () => readJson(path.join(bundleDir(), 'manifest.json'));
const engineRunning = () => pidAlive(readJson(engineFile('control.json'))?.pid);
const appRunning = () => pidAlive(readJson(path.join(mixData(), 'app.json'))?.pid);
const installedName = (name) => (OLD_NAMES[name] && !fs.existsSync(path.join(installDir(), name)) ? OLD_NAMES[name] : name);
const installed = () => fs.existsSync(path.join(installDir(), ENGINE_EXE));

// numeric parts compare as numbers, so eval.10 > eval.9. a plain release beats its prereleases
function compareVersions(a, b) {
  const [coreA, preA] = String(a).split('-', 2);
  const [coreB, preB] = String(b).split('-', 2);
  const parts = (s) => s.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const cmp = (x, y) => {
    const px = parts(x);
    const py = parts(y);
    for (let i = 0; i < Math.max(px.length, py.length); i++) {
      const l = px[i] ?? 0;
      const r = py[i] ?? 0;
      if (l === r) continue;
      if (typeof l === 'number' && typeof r === 'number') return l < r ? -1 : 1;
      return String(l) < String(r) ? -1 : 1;
    }
    return 0;
  };
  const core = cmp(coreA, coreB);
  if (core || preA === preB) return core;
  if (!preA) return 1;
  if (!preB) return -1;
  return cmp(preA, preB);
}

function sha256(file) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', () => resolve(null));
  });
}

// which bundled files differ from the installed ones. size first, a 21 MB hash only when it matches
async function differing(names) {
  const want = manifest()?.sha256 || {};
  const out = [];
  for (const name of names) {
    const installedFile = path.join(installDir(), installedName(name));
    const bundled = path.join(bundleDir(), name);
    const [a, b] = await Promise.all([fsp.stat(installedFile).catch(() => null), fsp.stat(bundled).catch(() => null)]);
    if (!b) continue;
    if (!a || a.size !== b.size || (await sha256(installedFile)) !== (want[name] || (await sha256(bundled)))) out.push(name);
  }
  return out;
}

// openwave build.rs stamps ServiceRevision into the service exes' version resource, bumped only when
// the service changes. hashes differ on every build because the package version is in there too.
// service exes from before the stamp count as revision 1
async function serviceRevision(file) {
  const bytes = await fsp.readFile(file).catch(() => null);
  if (!bytes) return null;
  const key = Buffer.from('ServiceRevision\0', 'utf16le');
  let at = bytes.indexOf(key);
  if (at < 0) return 1;
  at += key.length;
  while (at + 1 < bytes.length && bytes.readUInt16LE(at) === 0) at += 2;
  let text = '';
  for (; at + 1 < bytes.length && bytes.readUInt16LE(at) !== 0; at += 2) text += String.fromCharCode(bytes.readUInt16LE(at));
  return Number(text) || 1;
}

// the engine answers the token line with a hello that carries its version
function runningVersion() {
  const info = readJson(engineFile('control.json'));
  if (!info?.port || !pidAlive(info.pid)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = require('net').connect(info.port, '127.0.0.1');
    let buffer = '';
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(1500, () => done(null));
    socket.on('error', () => done(null));
    socket.on('connect', () => socket.write(JSON.stringify({ token: info.token }) + '\n'));
    socket.on('data', (d) => {
      buffer += d;
      for (const line of buffer.split('\n').slice(0, -1)) {
        try {
          const msg = JSON.parse(line);
          if (msg.version) return done(String(msg.version));
        } catch {}
      }
    });
  });
}

function reg(args) {
  return new Promise((resolve) => execFile('reg', args, { windowsHide: true }, (error, stdout) => resolve(error ? null : stdout)));
}
async function runValue() {
  const match = /REG_\w+\s+(.+)$/m.exec((await reg(['query', RUN_KEY, '/v', RUN_VALUE])) || '');
  return match ? match[1].trim() : null;
}
const wantedRunValue = () => [process.execPath, ...appArgs('--background')].map((a) => (a.startsWith('--') ? a : `"${a}"`)).join(' ');
async function setAutostart(on) {
  if (on) await reg(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', wantedRunValue(), '/f']);
  else await reg(['delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
  return { success: true };
}

function startApp({ background = true } = {}) {
  if (appRunning()) {
    // a second instance with no --background brings the window up
    if (!background) spawn(process.execPath, appArgs(), { detached: true, stdio: 'ignore' }).unref();
    return { success: true, alreadyRunning: true };
  }
  if (!installed()) return { success: false, error: 'not_installed' };
  spawn(process.execPath, appArgs(...(background ? ['--background'] : [])), { detached: true, stdio: 'ignore' }).unref();
  return { success: true };
}

function quitApp() {
  if (!appRunning()) return Promise.resolve({ success: true, alreadyStopped: true });
  return new Promise((resolve) => execFile(process.execPath, appArgs('--quit'), { windowsHide: true }, () => resolve({ success: true })));
}

function shortcut() {
  try {
    shell.writeShortcutLink(shortcutPath(), fs.existsSync(shortcutPath()) ? 'replace' : 'create', {
      target: process.execPath,
      args: appArgs().map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' '),
      icon: path.join(bundleDir(), 'mix.ico'),
      iconIndex: 0,
      appUserModelId: 'com.setsu.mix',
      description: 'Setsu Mix',
    });
  } catch (e) {
    logger.warn(`[mix] start menu shortcut: ${e.message}`);
  }
}

// the old standalone app had its own electron copy and its own Run value under the same name
async function migrateLegacy() {
  const dir = legacyDir();
  if (!fs.existsSync(path.join(dir, 'Setsu Mix.exe'))) return false;
  logger.info('[mix] replacing the standalone Setsu Mix install');
  await new Promise((r) => execFile('taskkill', ['/F', '/IM', 'Setsu Mix.exe'], { windowsHide: true }, () => r()));
  await new Promise((r) => setTimeout(r, 800));
  await fsp.rm(dir, { recursive: true, force: true }).catch((e) => logger.warn(`[mix] old install left in place: ${e.message}`));
  return true;
}

let busy = null;

async function setup() {
  if (busy) return { ok: false, error: 'busy' };
  const exe = path.join(bundleDir(), ENGINE_EXE);
  if (!fs.existsSync(exe)) return { ok: false, error: 'This build of Setsu has no Setsu Mix engine in it.' };
  busy = 'setup';
  try {
    // the engine elevates itself and waits on the elevated copy, up to 15 min when the usbip driver
    // setup shows its own dialogs
    const code = await new Promise((resolve) => {
      execFile(exe, ['--setup'], { windowsHide: true, timeout: 16 * 60 * 1000 }, (error) => resolve(error ? (error.code ?? 1) : 0));
    });
    logger.info(`[mix] setup exited ${code}`);
    if (code === CANCELLED) return { ok: false, cancelled: true };
    if (code !== 0 && code !== RESTART_REQUIRED) {
      const log = await fsp.readFile(engineFile('setup.log'), 'utf8').catch(() => '');
      return { ok: false, error: log.trim() || `setup exited with ${code}` };
    }
    await setAutostart(true);
    shortcut();
    if (code === RESTART_REQUIRED) return { ok: true, restartWindows: true };
    startApp({ background: false });
    return { ok: true };
  } finally {
    busy = null;
  }
}

// a later setsu version ships a newer engine. only ever forward, a hand deployed dev build stays
async function stageUpdate() {
  const bundled = manifest()?.version;
  const running = await runningVersion();
  if (!bundled || !running || compareVersions(bundled, running) <= 0) return { staged: false };
  const files = await differing(UPDATABLE);
  if (!files.length) return { staged: false, pending: true };
  const dir = updateDir();
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  for (const name of UPDATABLE) await fsp.copyFile(path.join(bundleDir(), name), path.join(dir, installedName(name)));
  // must be the installed exe, the service only answers it
  const code = await new Promise((resolve) => {
    execFile(path.join(installDir(), ENGINE_EXE), ['--apply-update'], { windowsHide: true, timeout: 60000 }, (error) => resolve(error ? (error.code ?? 1) : 0));
  });
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  logger.info(`[mix] engine ${running} -> ${bundled} staged (${files.join(', ')}), apply-update ${code}`);
  return { staged: code === 0, pending: code === 0, error: code === 0 ? null : `apply-update exited with ${code}` };
}

async function status() {
  const bundled = manifest()?.version ?? null;
  const isInstalled = installed();
  const running = isInstalled ? await runningVersion() : null;
  const newer = Boolean(bundled && running && compareVersions(bundled, running) > 0);
  return {
    bundled: Boolean(bundled),
    bundledVersion: bundled,
    installed: isInstalled,
    engineRunning: engineRunning(),
    runningVersion: running,
    appRunning: appRunning(),
    autostart: Boolean(await runValue()),
    busy,
    // the installed file is the bundled one already, the running engine is older
    restartPending: newer && isInstalled && !(await differing(UPDATABLE)).length,
    serviceOutdated: isInstalled && (await serviceRevision(path.join(bundleDir(), SERVICE_EXE)) ?? 0) > (await serviceRevision(path.join(installDir(), installedName(SERVICE_EXE))) ?? Infinity),
  };
}

// the service relaunches an engine that died, so ending it is the restart
async function restartEngine() {
  const pid = readJson(engineFile('control.json'))?.pid;
  if (!pidAlive(pid)) return { ok: false, error: 'not_running' };
  logger.info('[mix] engine restart asked for');
  await new Promise((r) => execFile('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true }, () => r()));
  return { ok: true };
}

// the bundled exe reinstalls itself and the service, uac. the devices drop while it runs
async function repair() {
  if (busy) return { ok: false, error: 'busy' };
  busy = 'repair';
  try {
    const code = await new Promise((resolve) => {
      execFile(path.join(bundleDir(), ENGINE_EXE), ['--repair'], { windowsHide: true, timeout: 16 * 60 * 1000 }, (error) => resolve(error ? (error.code ?? 1) : 0));
    });
    logger.info(`[mix] repair exited ${code}`);
    if (code === CANCELLED) return { ok: false, cancelled: true };
    if (code !== 0 && code !== RESTART_REQUIRED) return { ok: false, error: `repair exited with ${code}` };
    // the new service hosts no devices yet and the running engine never reattaches to it, so the
    // devices stay gone until the engine starts again (2026-12-22, the user's first repair)
    await restartEngine();
    return { ok: true, restartWindows: code === RESTART_REQUIRED };
  } finally {
    busy = null;
  }
}

// once per setsu launch. packaged only: a dev run would point the Run value at electron.exe
async function onLaunch(isOn) {
  if (!app.isPackaged) return;
  try {
    if (!isOn) {
      // experiment off: the tray app and its logon start go, the installed engine stays until removed.
      // only a value setsu wrote itself, the old standalone (or one the experiment was never on for)
      // is not ours to take away
      const current = await runValue();
      if (current && current.toLowerCase().includes(process.execPath.toLowerCase()) && current.includes('--mix')) {
        await setAutostart(false);
        await quitApp();
        logger.info('[mix] experiment off, tray app and autostart removed');
      }
      return;
    }
    const wasLegacy = await migrateLegacy();
    const current = await runValue();
    // only an existing value gets repointed, none means the user turned it off in the tray menu
    if (current && current !== wantedRunValue()) await setAutostart(true);
    if (wasLegacy || current) shortcut();
    if (installed() && (current || wasLegacy)) startApp();
    // after startup settles, it hashes up to ~22 MB
    setTimeout(() => stageUpdate().catch((e) => logger.warn(`[mix] update: ${e.message}`)), 20000);
  } catch (e) {
    logger.warn(`[mix] launch: ${e.message}`);
  }
}

module.exports = { status, setup, repair, restartEngine, startApp, quitApp, setAutostart, stageUpdate, onLaunch, compareVersions };
