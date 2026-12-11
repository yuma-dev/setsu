// Integrated clipdip (the recorder binary): process lifecycle + config bridge.
// Spawned fully detached so it outlives the library; controlled via its
// single-instance guard (--reload/--quit) and a TOML config at %APPDATA%\clipdip\config\config.toml.
const { app } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = fs.promises;
const { spawn, execFile } = require('child_process');
const net = require('net');
const TOML = require('smol-toml');
const logger = require('../utils/logger');
const telemetry = require('./telemetry');
const { ffmpegPath } = require('./ffmpeg-binaries');

// shipped name; cargo builds clipdip.exe and scripts/vendor-clipdip.mjs renames it
const EXE_NAME = 'Setsu Recorder.exe';
const CARGO_EXE_NAME = 'clipdip.exe';
// an install from before the rename still runs clipdip.exe until the update kills it, and a
// Run value or binaryPath can point at one. same tauri identifier, so control flags reach either
const EXE_NAMES = [EXE_NAME, CARGO_EXE_NAME].map((n) => n.toLowerCase());
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'ClipLib';
const RUN_VALUE_LEGACY = 'ClipDip';

const configPath = () =>
  path.join(app.getPath('appData'), 'clipdip', 'config', 'config.toml');

// {port, token, pid}, written by the running primary; deleted best-effort on
// exit, so treat it as possibly stale
const controlJsonPath = () =>
  path.join(path.dirname(configPath()), 'control.json');

let getSettings = async () => ({});

function init(settingsGetter) {
  getSettings = settingsGetter;
}

async function resolveBinaryPath() {
  const settings = await getSettings();
  const override = settings?.clipdip?.binaryPath;
  if (override && typeof override === 'string' && override.trim()) {
    const p = override.trim();
    // picker gives the exe; older settings hold its folder. an override that went missing (it
    // pointed at the pre-rename resources\clipdip\clipdip.exe) falls through to the bundled one
    const picks = p.toLowerCase().endsWith('.exe') ? [p] : [EXE_NAME, CARGO_EXE_NAME].map((n) => path.join(p, n));
    const found = picks.find((candidate) => fs.existsSync(candidate));
    if (found) return found;
  }
  if (!app.isPackaged) {
    // dev: fall back to the in-repo cargo build or vendored copy, no path config needed
    const candidates = [
      path.resolve(__dirname, '..', 'clipdip', 'target', 'release', CARGO_EXE_NAME),
      path.resolve(__dirname, '..', 'vendor', 'clipdip', EXE_NAME)
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return path.join(process.resourcesPath, 'clipdip', EXE_NAME);
}

async function binaryFound() {
  try {
    await fsp.access(await resolveBinaryPath(), fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// config bridge

async function getConfig() {
  let raw = null;
  try {
    raw = await fsp.readFile(configPath(), 'utf8');
    return { exists: true, config: TOML.parse(raw) };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger.warn(`Clipdip config read failed: ${error.message}`);
      // empty config here is what the next setConfig merges into, so an unreadable file becomes overwritten
      telemetry.event('clipdip_config_parse_failed', {
        kind: telemetry.KIND.DATA_LOSS,
        severity: telemetry.SEVERITY.ERROR,
        context: {
          file_bytes: typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : 0,
          errno: error?.code
        }
      });
    }
    return { exists: false, config: {} };
  }
}

function deepMerge(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    // TOML has no null; it means "drop the key" so serde falls back to its default
    if (value === null) {
      delete target[key];
    } else if (
      value && typeof value === 'object' && !Array.isArray(value) &&
      // mode-tagged tables (rate_control, recording_quality) replace whole: merging leaves stale
      // variant fields serde rejects
      !('mode' in value) &&
      target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
    ) {
      deepMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

// smol-toml drops comments on rewrite; snapshot the original once as a courtesy
async function snapshotOnce(file) {
  const bak = `${file}.bak`;
  try {
    await fsp.access(bak);
  } catch {
    try {
      await fsp.copyFile(file, bak);
    } catch {
      /* no original file, nothing to snapshot */
    }
  }
}

let reloadTimer = null;
// highest reload level needed since the last flush:
// 0 = none, 1 = hotkeys only, 2 = full restart (clears replay buffer)
let pendingReload = 0;

// keys captured at start (used at mux time); directory/filename_stem are re-read per save, no reload needed
const OUTPUT_RESTART_KEYS = ['audio_bitrate_bps', 'ffmpeg_path', 'keep_sidecars'];

function reloadLevelFor(patch) {
  let level = 0;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'video' || key === 'audio' || key === 'replay_seconds' || key === 'experiments') return 2;
    if (key === 'output' && value && typeof value === 'object' &&
        OUTPUT_RESTART_KEYS.some((k) => k in value)) {
      return 2;
    }
    if (key === 'hotkey') level = Math.max(level, 1);
  }
  return level;
}

async function setConfig(patch) {
  const file = configPath();
  await snapshotOnce(file);
  const { config } = await getConfig();
  deepMerge(config, patch);
  const serialized = TOML.stringify(config);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, serialized, 'utf8');
  await fsp.rename(tmp, file);

  // clipdip reads the presence flag when a game session changes; apply it to a running game now
  if (patch?.discord && typeof patch.discord === 'object' && !('enabled' in patch.discord && Object.keys(patch.discord).length === 1)) {
    control('refresh_presence').catch(() => {});
  }

  // debounce: a full restart clears the replay buffer, so a burst of edits costs one, not one each
  pendingReload = Math.max(pendingReload, reloadLevelFor(patch));
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    const level = pendingReload;
    pendingReload = 0;
    if (level === 0) return;
    isRunning()
      .then((running) =>
        running ? sendControlFlag(level === 2 ? '--reload' : '--reload-hotkeys') : null
      )
      .catch((error) => logger.warn(`Clipdip reload failed: ${error.message}`));
  }, 1500);

  return { success: true };
}

// process lifecycle

let runningCache = { value: false, at: 0 };

// control.json outlives a recorder that crashed or was force-killed (the installer's taskkill on every
// update, quit()'s fallback). its port then refuses, which on windows takes ~2 s of SYN retries, past
// the connect timeout. a dead pid answers that in microseconds
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// a starting recorder rewrites control.json while it may be read; builds before the atomic write
// could be caught truncated, so one short retry before calling the file bad
async function readControlInfo() {
  for (let attempt = 0; ; attempt++) {
    try {
      const info = JSON.parse(await fsp.readFile(controlJsonPath(), 'utf8'));
      if (info && typeof info.port === 'number' && typeof info.token === 'string') return { info };
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: true };
    }
    if (attempt >= 1) return { bad: true };
    await new Promise((r) => setTimeout(r, 150));
  }
}

// a status answer on the control port proves it runs, ~1 ms. tasklist is 0.36 s of cpu and ran on
// every 4 s settings poll, so it's only asked when the port says nothing. no telemetry here, a
// stopped recorder with a stale control.json is the normal case
async function answersControl() {
  let info;
  try {
    info = JSON.parse(await fsp.readFile(controlJsonPath(), 'utf8'));
  } catch {
    return false;
  }
  if (!info || typeof info.port !== 'number' || typeof info.token !== 'string') return false;
  if (!pidAlive(info.pid)) return false;
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: info.port });
    let buffer = '';
    const done = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(false), 400);
    socket.on('connect', () => socket.write(`${JSON.stringify({ token: info.token, cmd: 'status' })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      try {
        done(JSON.parse(buffer.slice(0, nl))?.ok === true);
      } catch {
        done(false);
      }
    });
    socket.on('error', () => done(false));
    socket.on('close', () => done(false));
  });
}

async function isRunning() {
  if (Date.now() - runningCache.at < 2000) {
    return runningCache.value;
  }
  if (await answersControl()) {
    runningCache = { value: true, at: Date.now() };
    return true;
  }
  return new Promise((resolve) => {
    // unfiltered: /FI takes one image name and both count
    execFile(
      'tasklist',
      ['/FO', 'CSV', '/NH'],
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        const lines = !error && typeof stdout === 'string' ? stdout.toLowerCase().split(/\r?\n/) : [];
        const running = lines.some((line) => EXE_NAMES.some((name) => line.startsWith(`"${name}"`)));
        if (error) {
          // failed probe reads as "not running" everywhere for the rest of the session
          telemetry.event('clipdip_isrunning_probe_failed', {
            kind: telemetry.KIND.SILENT_FAILURE,
            severity: telemetry.SEVERITY.WARNING,
            context: { errno: error?.code },
            coalesceMs: 600000
          });
        }
        runningCache = { value: running, at: Date.now() };
        resolve(running);
      }
    );
  });
}

function writtenByClipLib(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.toLowerCase().replaceAll('/', '\\');
  return ['ffmpeg-static', 'ffmpeg-cache', '\\resources\\clipdip\\', '\\resources\\ffmpeg\\', 'vendor\\ffmpeg']
    .some((fragment) => normalized.includes(fragment));
}

function pickFfmpegPath({ current, target, exists }) {
  if (current === target) return current;
  if (current && exists(current) && !writtenByClipLib(current)) return current;
  return target;
}

// both apps share bundled ffmpeg; existing user overrides take precedence
async function ensureFfmpegPath() {
  const { config } = await getConfig();
  const current = config?.output?.ffmpeg_path;
  const libFfmpeg = pickFfmpegPath({ current, target: ffmpegPath, exists: fs.existsSync });
  if (current === libFfmpeg) return;
  logger.info(`Pointing clipdip at the library ffmpeg: ${libFfmpeg}`);
  // clipdip's own migration-save can race this write on first post-update launch; verify it landed
  // and retry, or the dead path resurrects
  for (let attempt = 0; attempt < 3; attempt++) {
    await setConfig({ output: { ffmpeg_path: libFfmpeg } });
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    const check = await getConfig().catch(() => null);
    if (check?.config?.output?.ffmpeg_path === libFfmpeg) return;
    logger.warn('ffmpeg path write did not stick, retrying');
  }
  logger.warn('ffmpeg path kept reverting; giving up until next start');
  telemetry.event('clipdip_ffmpeg_path_unstable', {
    kind: telemetry.KIND.DEGRADED,
    severity: telemetry.SEVERITY.WARNING,
    context: { attempts: 3 }
  });
}

// clipdip's save fails outright if the output dir is missing and its default (Videos\Clipdip) is
// never created; aim it at the library folder unless one exists
async function ensureOutputDirectory() {
  const settings = await getSettings();
  const clipLocation = settings?.clipLocation;
  if (!clipLocation || !fs.existsSync(clipLocation)) return;
  const { config } = await getConfig();
  const current = config?.output?.directory;
  if (current && fs.existsSync(current)) return;
  logger.info(`Pointing clipdip output at the library clips folder: ${clipLocation}`);
  await setConfig({ output: { directory: clipLocation } });
}

function isInsideFolder(dir, root) {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// library moved: clipdip follows, or its clips keep landing in a folder the library no longer
// watches (support case: toast said saved, clip never showed up). a folder inside the new library
// is still visible, so that one stays
async function followLibraryFolder(clipLocation) {
  if (!clipLocation) return;
  const { exists, config } = await getConfig();
  // no config yet: ensureOutputDirectory handles it on first start
  if (!exists) return;
  const current = config?.output?.directory;
  if (current && isInsideFolder(current, clipLocation)) return;
  logger.info(`Library moved, pointing clipdip output at: ${clipLocation}`);
  await setConfig({ output: { directory: clipLocation } });
}

async function start() {
  // runs even when clipdip is already up: output dir is re-read per save, no reload needed
  await ensureOutputDirectory().catch((e) =>
    logger.warn(`Clipdip output folder sync failed: ${e.message}`)
  );
  if (await isRunning()) return { success: true, alreadyRunning: true };
  const exe = await resolveBinaryPath();
  try {
    await fsp.access(exe, fs.constants.X_OK);
  } catch (error) {
    telemetry.event('clipdip_start_failed', {
      kind: telemetry.KIND.ERROR,
      severity: telemetry.SEVERITY.ERROR,
      context: { binary_found: false, errno: error?.code }
    });
    return { success: false, error: `Setsu Recorder binary not found at ${exe}` };
  }
  await ensureFfmpegPath().catch((e) => logger.warn(`ffmpeg path sync failed: ${e.message}`));
  // detached + unref + ignored stdio: clipdip outlives the library as its own tray app
  const child = spawn(exe, [], {
    detached: true,
    stdio: 'ignore',
    cwd: path.dirname(exe),
    windowsHide: false
  });
  child.unref();
  runningCache = { value: true, at: Date.now() };
  logger.info(`Clipdip started (${exe})`);
  return { success: true };
}

function sendControlFlag(flag) {
  return resolveBinaryPath().then(
    (exe) =>
      new Promise((resolve) => {
        // secondary instance forwards the flag then exits on its own; fire and forget
        execFile(exe, [flag], { windowsHide: true }, () => resolve());
      })
  );
}

async function quit() {
  if (!(await isRunning())) return { success: true, alreadyStopped: true };
  await sendControlFlag('--quit');
  // Graceful path first; hard-kill only if the process is still around
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    runningCache = { value: false, at: 0 }; // force fresh checks
    if (!(await isRunning())) return { success: true };
    await new Promise((r) => setTimeout(r, 400));
  }
  logger.warn('Clipdip did not exit after --quit; force-killing');
  await new Promise((resolve) => {
    execFile('taskkill', ['/F', '/IM', EXE_NAME, '/IM', CARGO_EXE_NAME], { windowsHide: true }, () => resolve());
  });
  // a killed recorder never reaches its exit hook that removes this
  await fsp.unlink(controlJsonPath()).catch(() => {});
  runningCache = { value: false, at: 0 };
  return { success: true, forced: true };
}

async function restart() {
  await quit();
  return start();
}

// stateless CLI queries: handled before tauri/single-instance init, prints one JSON line and exits,
// no running instance needed

// exe may log noise around the payload; take the last line that parses as JSON
function lastJsonLine(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* not the payload line */
    }
  }
  return null;
}

async function query(flag, extraArgs = []) {
  let exe;
  try {
    exe = await resolveBinaryPath();
    await fsp.access(exe, fs.constants.X_OK);
  } catch {
    return { ok: false, error: 'binary_not_found' };
  }
  return new Promise((resolve) => {
    execFile(
      exe,
      [flag, ...extraArgs],
      { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        const parsed = lastJsonLine(stdout);
        if (parsed) return resolve(parsed);
        const message = error ? error.message : `no JSON output from ${flag}`;
        logger.warn(`Clipdip query ${flag} failed: ${message}`);
        resolve({ ok: false, error: message });
      }
    );
  });
}

const listAudioDevices = () => query('--list-audio-devices');
const listMonitors = () => query('--list-monitors');
const getFilenameVariables = () => query('--filename-variables');
const previewFilename = (template) => query('--preview-filename', [String(template ?? '')]);
// live game details extensions with their options and credits, for the settings page
const liveExtensions = () => query('--live-extensions');
// sample game card through clipdip's own composer, so the settings preview can't drift from Discord
// a batch goes as one argument and windows caps a command line at 32767 chars (ENAMETOOLONG),
// so big batches split into several calls
const PREVIEW_ARG_MAX = 24000;
async function livePreview(req) {
  if (!Array.isArray(req)) return query('--live-preview', [JSON.stringify(req ?? {})]);
  const chunks = [[]];
  let size = 2;
  for (const r of req) {
    const len = JSON.stringify(r).length + 1;
    if (size + len > PREVIEW_ARG_MAX && chunks[chunks.length - 1].length) {
      chunks.push([]);
      size = 2;
    }
    chunks[chunks.length - 1].push(r);
    size += len;
  }
  const results = await Promise.all(chunks.map((c) => query('--live-preview', [JSON.stringify(c)])));
  const failed = results.find((r) => !r.ok);
  if (failed) return failed;
  return { ok: true, activities: results.flatMap((r) => r.activities ?? []) };
}

// batch game matching for the library backfill; input goes through a temp file since a few
// hundred exe paths and titles can outgrow the command line. first call may download Discord's
// app list (~2 MB), hence the long timeout
async function resolveGames(items) {
  let exe;
  try {
    exe = await resolveBinaryPath();
    await fsp.access(exe, fs.constants.X_OK);
  } catch {
    return { ok: false, error: 'binary_not_found' };
  }
  const input = path.join(os.tmpdir(), `cliplib-resolve-games-${process.pid}-${Date.now()}.json`);
  await fsp.writeFile(input, JSON.stringify(items), 'utf8');
  try {
    return await new Promise((resolve) => {
      execFile(
        exe,
        ['--resolve-games', input],
        { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => {
          const parsed = lastJsonLine(stdout);
          if (parsed) return resolve(parsed);
          resolve({ ok: false, error: error ? error.message : 'no JSON output from --resolve-games' });
        }
      );
    });
  } finally {
    fsp.unlink(input).catch(() => {});
  }
}

// control server client: primary listens on 127.0.0.1 (port+token in control.json), JSON-lines
// request/response, connection closes; never throws to renderer

const NOT_RUNNING = { ok: false, error: 'not_running' };

// six failure modes all answer not_running (hung looks like stopped); mode is reported via
// telemetry. missing control.json or a dead pid in it is skipped, that's genuinely not running
function reportControlFailure(mode) {
  telemetry.event('clipdip_control_failed', {
    kind: telemetry.KIND.SILENT_FAILURE,
    severity: telemetry.SEVERITY.ERROR,
    context: { mode },
    fingerprint: telemetry.hash32(`clipdip_control|${mode}`),
    coalesceMs: 300000
  });
}

/** one request; a connection-level failure comes back as `failure` for control() to judge */
function controlOnce(info, cmd, args) {
  return new Promise((resolve) => {
    let settled = false;
    let connectTimer = null;
    let responseTimer = null;
    const socket = net.connect({ host: '127.0.0.1', port: info.port });
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
      socket.destroy();
      resolve(result);
    };
    const fail = (failure) => done({ failure, value: { ...NOT_RUNNING } });
    connectTimer = setTimeout(() => fail('connect_timeout'), 500);
    socket.on('connect', () => {
      clearTimeout(connectTimer);
      responseTimer = setTimeout(() => fail('response_timeout'), 5000);
      const request = { token: info.token, cmd: String(cmd) };
      if (args && typeof args === 'object') request.args = args;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      try {
        const parsed = JSON.parse(buffer.slice(0, nl));
        if (!parsed || typeof parsed !== 'object') reportControlFailure('bad_json');
        done({ value: parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'bad response' } });
      } catch {
        reportControlFailure('bad_json');
        done({ value: { ok: false, error: 'bad response' } });
      }
    });
    socket.on('error', (error) => fail(error?.code === 'ECONNREFUSED' ? 'econnrefused' : 'socket_error'));
    // reset or closed before a reply, also what a recorder exiting mid-request looks like
    socket.on('close', () => fail('socket_error'));
  });
}

async function control(cmd, args) {
  const read = await readControlInfo();
  if (read.missing) return { ...NOT_RUNNING };
  if (!read.info) {
    reportControlFailure('stale_json');
    return { ...NOT_RUNNING };
  }
  const { info } = read;
  if (!pidAlive(info.pid)) return { ...NOT_RUNNING };
  const result = await controlOnce(info, cmd, args);
  // exited while we were talking to it: not running, not a bridge failure
  if (result.failure && pidAlive(info.pid)) reportControlFailure(result.failure);
  return result.value;
}

// autostart (registry Run value points at clipdip exe)

function regQuery(valueName) {
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', RUN_KEY, '/v', valueName],
      { windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout)
    );
  });
}

async function getAutostart() {
  for (const name of [RUN_VALUE, RUN_VALUE_LEGACY]) {
    const out = await regQuery(name);
    if (out && EXE_NAMES.some((name) => out.toLowerCase().includes(name))) return true;
  }
  return false;
}

function runValuePath(out) {
  const match = /REG_\w+\s+(.+)$/m.exec(out || '');
  return match ? match[1].trim().replace(/^"|"$/g, '') : null;
}

// the Run value holds the exe path, which an update that renames or moves the exe leaves dead
// (3.7.0: clipdip.exe -> Setsu Recorder.exe). the installer rewrites it too, this covers installs
// it missed. only an existing value is touched, no value means the user turned autostart off
async function repairAutostart() {
  if (!app.isPackaged) return;
  const exe = await resolveBinaryPath();
  for (const name of [RUN_VALUE, RUN_VALUE_LEGACY]) {
    const current = runValuePath(await regQuery(name));
    if (!current) continue;
    if (name === RUN_VALUE && current.toLowerCase() === exe.toLowerCase()) return;
    logger.info(`Repointing recorder autostart: ${current} -> ${exe}`);
    await setAutostart(true);
    telemetry.event('clipdip_autostart_repaired', {
      kind: telemetry.KIND.CUSTOM,
      severity: telemetry.SEVERITY.INFO,
      context: { from_value: name, target_missing: !fs.existsSync(current) }
    });
    return;
  }
}

function regRun(args) {
  return new Promise((resolve, reject) => {
    execFile('reg', args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(stdout);
    });
  });
}

async function setAutostart(enabled) {
  // Drop the pre-rebrand value either way so we never leave two entries
  await regRun(['delete', RUN_KEY, '/v', RUN_VALUE_LEGACY, '/f']).catch(() => {});
  if (enabled) {
    const exe = await resolveBinaryPath();
    await regRun(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${exe}"`, '/f']);
  } else {
    await regRun(['delete', RUN_KEY, '/v', RUN_VALUE, '/f']).catch(() => {});
  }
  return { success: true };
}

// platform support: needs Windows + an NVIDIA GPU (WGC capture, NVENC encode)
// checked once per run; a failed detection counts as supported, clipdip itself errors if NVENC is
// truly absent. in-process gpu info, the Get-CimInstance query this replaced cost up to its
// 10s timeout on a cold PowerShell and the settings page waited on it

const NVIDIA_VENDOR_ID = 0x10de;

let supportPromise = null;

function detectSupport() {
  if (supportPromise) return supportPromise;
  supportPromise = (async () => {
    if (process.platform !== 'win32') {
      return { supported: false, reason: 'Setsu Recorder only runs on Windows.' };
    }
    try {
      await app.whenReady();
      const info = await app.getGPUInfo('basic');
      const devices = Array.isArray(info?.gpuDevice) ? info.gpuDevice : [];
      if (devices.length === 0) throw new Error('no gpu devices reported');
      if (!devices.some((d) => Number(d?.vendorId) === NVIDIA_VENDOR_ID)) {
        return {
          supported: false,
          reason: 'Setsu Recorder needs an NVIDIA GPU. It records with NVENC, the encoder on NVIDIA cards.'
        };
      }
      return { supported: true, reason: null };
    } catch (error) {
      logger.warn(`Clipdip GPU detection failed (assuming supported): ${error.message}`);
      return { supported: true, reason: null };
    }
  })();
  return supportPromise;
}

// status + startup hook

async function getStatus() {
  const [running, found, autostart, { exists }, support] = await Promise.all([
    isRunning(),
    binaryFound(),
    getAutostart(),
    getConfig(),
    detectSupport()
  ]);
  return {
    running,
    binaryFound: found,
    configExists: exists,
    autostart,
    supported: support.supported,
    unsupportedReason: support.reason
  };
}

// called once from main.js after app ready: bring clipdip up if enabled but not running
async function ensureStartedIfEnabled() {
  // warm the cache so the first status call never waits on gpu detection
  detectSupport();
  try {
    const settings = await getSettings();
    if (!settings?.clipdip?.enabled) return;
    await repairAutostart().catch((e) => logger.warn(`Recorder autostart repair failed: ${e.message}`));
    // no isRunning early-return: start() no-ops if already running but still repairs a missing output folder
    const result = await start();
    if (!result.success) logger.warn(`Clipdip autostart-on-launch failed: ${result.error}`);
  } catch (error) {
    logger.warn(`Clipdip startup hook failed: ${error.message}`);
  }
}

// opt-out: auto-enables on first launch (no clipdip.enabled key) if Windows+NVIDIA and the binary
// is present; persistEnabled always records an outcome so this runs at most once
async function autoEnableIfUnconfigured(persistEnabled) {
  const settings = await getSettings();
  if (settings?.clipdip && 'enabled' in settings.clipdip) return false; // already decided
  if (!(await binaryFound())) return false; // no binary yet (dev), stay undecided
  const support = await detectSupport();
  if (!support.supported) {
    logger.info(`Clipdip auto-enable skipped: ${support.reason}`);
    return false; // stays undecided; the settings UI explains why
  }

  // output folder setup happens inside start() (see ensureOutputDirectory)

  // start-with-Windows is opt-out too
  await setAutostart(true).catch((e) => logger.warn(`Clipdip autostart enable failed: ${e.message}`));

  const startedAt = Date.now();
  const result = await start();
  if (!result.success) {
    logger.warn(`Clipdip auto-enable failed (${result.error}) — recording opt-out`);
    await setAutostart(false).catch(() => {});
    await persistEnabled(false);
    return false;
  }
  await persistEnabled(true);
  logger.info('Clipdip auto-enabled (opt-out default)');
  // discord auth needs no nudge here: enabled clipdip prompts every start until authorized
  // (clipdip_discord::spawn's auto_authorize)

  // fail-safe: flip the setting off if it dies within seconds of start (crash on init)
  setTimeout(() => {
    runningCache = { value: false, at: 0 };
    isRunning().then(async (alive) => {
      if (alive) return;
      logger.warn('Clipdip exited right after auto-enable — disabling it');
      telemetry.event('clipdip_died_after_start', {
        kind: telemetry.KIND.CRASH,
        severity: telemetry.SEVERITY.ERROR,
        context: { ms_to_death: Date.now() - startedAt }
      });
      await setAutostart(false).catch(() => {});
      await persistEnabled(false).catch(() => {});
    });
  }, 8000);
  return true;
}

// diagnostics: recorder state from clipdip's on-disk files plus a live control-server snapshot;
// control.json and discord_tokens.json never appear here

const dataDirPath = () =>
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'clipdip',
    'data'
  );

function diagnosticFileCandidates() {
  const logsDir = path.join(dataDirPath(), 'logs');
  return [
    { name: 'clipdip.log', path: path.join(logsDir, 'clipdip.log'), description: 'Clipdip rolling log (current generation)' },
    { name: 'clipdip.log.old', path: path.join(logsDir, 'clipdip.log.old'), description: 'Clipdip rolling log (previous generation)' },
    { name: 'config.toml', path: configPath(), description: 'Clipdip configuration' },
    { name: 'notification-history.json', path: path.join(dataDirPath(), 'notification-history.json'), description: 'Recent clipdip notifications (capped at 200)' },
    { name: 'diag-queue.jsonl', path: path.join(dataDirPath(), 'diag-queue.jsonl'), description: 'Clipdip crash/capture-failure events not yet flushed to telemetry' },
    { name: 'install_id', path: path.join(dataDirPath(), 'install_id'), description: 'Anonymous install id (join key for server-side telemetry)' }
  ];
}

async function collectDiagnosticFiles() {
  const found = [];
  for (const candidate of diagnosticFileCandidates()) {
    try {
      const stat = await fsp.stat(candidate.path);
      if (stat.isFile()) found.push({ ...candidate, size: stat.size });
    } catch {
      /* absent, clipdip may never have run on this machine */
    }
  }
  return found;
}

// ring buffer usage and pipeline running/error state exist only in the running instance (control
// server); bridge status covers the not-running case
async function getDiagnosticsSnapshot() {
  const [bridgeStatus, liveStatus] = await Promise.all([
    getStatus().catch((error) => ({ error: error.message })),
    control('status')
  ]);
  return {
    generatedAt: new Date().toISOString(),
    bridge: bridgeStatus,
    live: liveStatus
  };
}

// Explicit enable/disable side effects (called from the IPC handler)
async function setEnabled(enabled) {
  if (enabled) {
    const result = await start();
    const settings = await getSettings();
    // autostart is opt-out: comes along unless the user explicitly disabled it
    if (settings?.clipdip?.autostart !== false) {
      await setAutostart(true).catch((e) => logger.warn(`Autostart enable failed: ${e.message}`));
    }
    return result;
  }
  await setAutostart(false).catch((e) => logger.warn(`Autostart disable failed: ${e.message}`));
  return quit();
}

module.exports = {
  resolveGames,
  writtenByClipLib,
  pickFfmpegPath,
  init,
  getConfig,
  setConfig,
  followLibraryFolder,
  getStatus,
  isRunning,
  start,
  quit,
  restart,
  getAutostart,
  setAutostart,
  setEnabled,
  ensureStartedIfEnabled,
  autoEnableIfUnconfigured,
  detectSupport,
  resolveBinaryPath,
  listAudioDevices,
  listMonitors,
  getFilenameVariables,
  previewFilename,
  liveExtensions,
  livePreview,
  control,
  collectDiagnosticFiles,
  getDiagnosticsSnapshot
};
