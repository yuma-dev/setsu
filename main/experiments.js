'use strict';
// experiments: code every build ships that only runs for people who turn it on in Settings,
// Experimental. read once at startup, a toggle applies after a restart, so one session never mixes
// both paths and every event in it is tagged with what ran. rules for adding, graduating and
// removing one are in AGENT.md (experiments).
//
// state lives in <userData>/experiments.json and only main writes it. the renderer saves its whole
// settings blob, a stale copy of that could switch an auto-disabled experiment back on.
//
// three ways one goes off without the user:
// - strike: it crashed or wrote something wrong here. the choice flips to off, the user gets told,
//   a fatal event goes out. the recorder writes its own strikes into
//   %LOCALAPPDATA%\clipdip\data\experiments\<id>.strike (clipdip/crates/core/src/experiments.rs),
//   main writes the same file for library side strikes so the recorder stops at its next save
// - remote: feed.json `experiments: { id: { off: true, versions } }` from setsu-messages. works with
//   telemetry off. the choice stays, it comes back when the entry no longer matches
// - dev: SETSU_EXPERIMENTS=a,b forces exactly that set on, nothing is written
// no electron in here so tests can load it under plain node

const fs = require('fs');
const path = require('path');

/**
 * @typedef {object} Experiment
 * @property {string} id            snake_case, also the telemetry tag and the recorder's config key
 * @property {string} title
 * @property {string} description   one or two sentences for the Settings card
 * @property {'alpha'|'beta'|'tweak'} stage
 * @property {string} since         first version that shipped it
 * @property {number} revision      bump when a fix lands, people it struck get offered a retry
 * @property {boolean} recorder     has a half in clipdip, toggling it reloads the recorder
 * @property {string} removeWhen    when the flag and the old path go away
 */

/** @type {Experiment[]} */
const REGISTRY = [
  {
    id: 'native_media',
    title: 'Native media',
    description:
      'Clips are saved without ffmpeg, about four times faster. Audio analysis, waveforms and subtitle audio run in one helper process instead of an ffmpeg per clip.',
    stage: 'alpha',
    since: '3.10.0',
    revision: 1,
    recorder: true,
    removeWhen:
      'a few versions with no strikes and no verify failures in telemetry, then native becomes the default and the ffmpeg mux and decodes stay only as fallbacks',
  },
  {
    id: 'setsu_mix',
    title: 'Setsu Mix',
    description:
      'Your own audio mixer in place of Wave Link: sources for your apps, mixes for what you hear and what you stream, every mix is a mic apps can record. Adds the Mix tab, setup there asks Windows for admin rights once and then Setsu Mix lives in the tray (Ctrl+Alt+M).',
    stage: 'alpha',
    since: '3.10.2',
    revision: 1,
    recorder: false,
    removeWhen: 'setup and removal run from Settings on a clean pc, and friends without Elgato hardware used it for a few versions',
  },
];

const FILE = 'experiments.json';
const STATE_VERSION = 1;
// helper exits that look like a crash before it counts; antivirus or task manager kill it too
const HELPER_STRIKES = 2;

const state = {
  configured: false,
  file: null,
  recorderDir: null,
  appVersion: '0.0.0',
  logger: console,
  telemetry: null,
  /** @type {(channel: string, payload: unknown) => void} */
  notify: () => {},
  /** on this session. set at init, a strike or a remote switch off only ever removes from it */
  session: new Set(),
  forced: null,
  data: fresh(),
  helperCrashes: 0,
  /** __experiments.crash ran this session, devtools open in the packaged app too */
  simulated: false,
  pollTimer: null,
  /** events from before attach(), a strike found at startup is the one that matters most */
  pending: [],
};

function report(code, opts) {
  if (state.telemetry) state.telemetry.event(code, opts(state.telemetry));
  else state.pending.push([code, opts]);
}

function fresh() {
  // on: the user's choice. history: per id, what happened to it. remote: last kill entries from the
  // feed. notices: told the user yet
  return { version: STATE_VERSION, on: {}, history: {}, remote: {}, notices: [] };
}

function known(id) {
  return REGISTRY.find((e) => e.id === id) || null;
}

function now() {
  return new Date().toISOString();
}

function read() {
  try {
    const raw = JSON.parse(fs.readFileSync(state.file, 'utf8'));
    if (!raw || raw.version !== STATE_VERSION) return fresh();
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    return {
      version: STATE_VERSION,
      on: obj(raw.on),
      history: obj(raw.history),
      remote: obj(raw.remote),
      notices: Array.isArray(raw.notices) ? raw.notices : [],
    };
  } catch {
    return fresh();
  }
}

function write() {
  if (!state.file || state.forced) return;
  try {
    const tmp = `${state.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state.data, null, 2));
    fs.renameSync(tmp, state.file);
  } catch (e) {
    state.logger.warn(`[experiments] write failed: ${e.message}`);
  }
}

function history(id) {
  if (!state.data.history[id]) state.data.history[id] = {};
  return state.data.history[id];
}

// versions, same rules as src/renderer/messages/feed.ts

function cmp(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/** "<3.10.1", ">=3.10.0 <3.10.2". empty matches all, bad syntax matches none */
function inRange(version, range) {
  if (!range || !String(range).trim()) return true;
  return String(range).trim().split(/\s+/).every((p) => {
    const m = /^(<=|>=|<|>|=)?v?(\d+\.\d+\.\d+)$/.exec(p);
    if (!m) return false;
    const c = cmp(version, m[2]);
    const op = m[1] || '=';
    return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : op === '>=' ? c >= 0 : c === 0;
  });
}

function killedBy(id) {
  const k = state.data.remote[id];
  return k && k.off && inRange(state.appVersion, k.versions) ? k : null;
}

// recorder strike files

function strikePath(id) {
  return state.recorderDir ? path.join(state.recorderDir, `${id}.strike`) : null;
}

function readStrike(id) {
  const p = strikePath(id);
  if (!p) return null;
  try {
    const s = JSON.parse(fs.readFileSync(p, 'utf8'));
    return s && typeof s === 'object' ? s : null;
  } catch {
    return null;
  }
}

function writeStrike(id, body) {
  const p = strikePath(id);
  if (!p) return;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(body));
  } catch (e) {
    state.logger.warn(`[experiments] strike file ${id}: ${e.message}`);
  }
}

function clearStrike(id) {
  const p = strikePath(id);
  if (!p) return;
  try {
    fs.unlinkSync(p);
  } catch {
    /* none */
  }
}

// the one place a strike becomes user visible

function applyStrike(id, { reason, detail, by, at }) {
  const e = known(id);
  if (!e) return;
  const h = history(id);
  if (h.struck && h.struck.at === at) return;
  const wasOn = Boolean(state.data.on[id]);
  state.data.on[id] = false;
  h.lastOff = now();
  h.struck = { at, reason, by, detail: String(detail || '').slice(0, 300), version: state.appVersion, revision: e.revision };
  state.data.notices.push({ id, kind: 'struck', reason, at });
  state.session.delete(id);
  write();
  state.logger.warn(`[experiments] ${id} turned off (${by}: ${reason}) ${detail || ''}`);
  // sent before the tag drops, so it still carries the id in context.exp
  report('experiment_auto_disabled', (t) => ({
    kind: t.KIND.CRASH,
    severity: t.SEVERITY.FATAL,
    message: `experiment ${id} turned off: ${reason}`,
    context: { experiment: id, reason, by, revision: e.revision, was_on: wasOn, detail: String(detail || '').slice(0, 200) },
    coalesceMs: 0,
  }));
  if (state.telemetry) state.telemetry.setExperiments([...state.session]);
  state.notify('experiments-changed', list());
}

/** strike from the library side, e.g. setsu-media crashing. the recorder file makes it stop too */
function strike(id, reason, detail) {
  if (!state.session.has(id) && !state.data.on[id]) return;
  const at = now();
  if (known(id)?.recorder) writeStrike(id, { id, reason, detail, at, by: 'library', version: state.appVersion });
  applyStrike(id, { reason, detail, by: 'library', at });
}

/** recorder strikes this library has not shown yet. startup, then every minute */
function pollRecorderStrikes() {
  for (const e of REGISTRY) {
    if (!e.recorder) continue;
    const s = readStrike(e.id);
    if (!s || s.by !== 'recorder' || !s.at) continue;
    applyStrike(e.id, { reason: s.reason || 'crash', detail: s.detail, by: 'recorder', at: s.at });
  }
}

/** setsu-media exited. crash codes are NTSTATUS (0xC...), an abort is 0xC0000409; code 1 is a kill */
function helperExited(code, signal) {
  const n = typeof code === 'number' ? code >>> 0 : 0;
  if (signal || n < 0xc0000000) return;
  state.helperCrashes += 1;
  if (state.helperCrashes >= HELPER_STRIKES) {
    const sim = state.simulated ? ', simulated from the console' : '';
    strike('native_media', 'crash', `setsu-media exited 0x${n.toString(16)} ${state.helperCrashes} times${sim}`);
  }
}

// lifecycle

/**
 * @param {object} opts
 * @param {string} opts.userDataDir
 * @param {string} opts.appVersion
 * @param {string} [opts.recorderDataDir]  %LOCALAPPDATA%\clipdip\data
 * @param {object} [opts.logger]
 */
function init({ userDataDir, appVersion, recorderDataDir, logger } = {}) {
  state.file = path.join(userDataDir, FILE);
  state.appVersion = appVersion || '0.0.0';
  state.recorderDir = recorderDataDir ? path.join(recorderDataDir, 'experiments') : null;
  if (logger) state.logger = logger;
  state.data = read();
  state.configured = true;

  const env = process.env.SETSU_EXPERIMENTS;
  if (env != null && env !== '') {
    state.forced = new Set(env.split(',').map((s) => s.trim()).filter((id) => known(id)));
    state.session = new Set(state.forced);
    state.logger.info(`[experiments] forced by SETSU_EXPERIMENTS: ${[...state.session].join(',') || 'none'}`);
    return;
  }

  // a recorder strike from while the library was closed turns the choice off before it counts
  pollRecorderStrikes();
  const session = new Set();
  for (const e of REGISTRY) {
    if (!state.data.on[e.id]) continue;
    const kill = killedBy(e.id);
    if (kill) {
      // once per switch, not on every launch it stays in place
      if (history(e.id).remoteNotified !== kill.at) {
        history(e.id).remoteNotified = kill.at;
        state.data.notices.push({ id: e.id, kind: 'remote', reason: kill.reason || '', at: kill.at || '' });
      }
      continue;
    }
    session.add(e.id);
    history(e.id).lastOn = now();
  }
  state.session = session;
  write();
  state.logger.info(`[experiments] this session: ${[...session].join(',') || 'none'}`);
}

/** after telemetry.init; everything from here on carries the tag */
function attach({ telemetry, notify } = {}) {
  if (telemetry) {
    state.telemetry = telemetry;
    telemetry.setExperiments([...state.session]);
    for (const [code, opts] of state.pending.splice(0)) telemetry.event(code, opts(telemetry));
  }
  if (notify) state.notify = notify;
  if (!state.pollTimer && !state.forced) {
    state.pollTimer = setInterval(pollRecorderStrikes, 60000);
    if (state.pollTimer.unref) state.pollTimer.unref();
  }
}

function isOn(id) {
  return state.session.has(id);
}

/** what Settings shows; `on` is the choice, `active` what runs this session */
function list() {
  return {
    forced: Boolean(state.forced),
    items: REGISTRY.map((e) => {
      const h = state.data.history[e.id] || {};
      const kill = killedBy(e.id);
      const on = state.forced ? state.forced.has(e.id) : Boolean(state.data.on[e.id]);
      const active = state.session.has(e.id);
      return {
        id: e.id,
        title: e.title,
        description: e.description,
        stage: e.stage,
        since: e.since,
        recorder: e.recorder,
        on,
        active,
        restartNeeded: on !== active && !kill,
        struck: h.struck || null,
        // struck before the last fix landed
        retry: Boolean(h.struck && !on && (h.struck.revision || 0) < e.revision),
        killed: kill ? { reason: kill.reason || '' } : null,
        everOn: Boolean(h.firstOn),
      };
    }),
  };
}

function set(id, on) {
  const e = known(id);
  if (!e || state.forced) return list();
  state.data.on[id] = Boolean(on);
  const h = history(id);
  if (on) {
    if (!h.firstOn) h.firstOn = now();
    // a fresh try, the recorder takes it up again after the restart
    if (e.recorder) clearStrike(id);
  } else {
    h.lastOff = now();
  }
  write();
  report('experiment_toggled', (t) => ({
    kind: t.KIND.CUSTOM,
    severity: t.SEVERITY.INFO,
    context: { experiment: id, on: Boolean(on), retry: Boolean(on && h.struck) },
    coalesceMs: 0,
  }));
  return list();
}

/** notices the renderer has not shown; shown ones are dropped */
function takeNotices() {
  const out = state.data.notices.map((n) => ({ ...n, title: known(n.id)?.title || n.id }));
  if (out.length) {
    state.data.notices = [];
    write();
  }
  return out;
}

/** feed.json's `experiments` block, from the renderer after each fetch. applies next start */
function setRemote(block) {
  if (state.forced) return;
  const next = {};
  if (block && typeof block === 'object') {
    for (const [id, v] of Object.entries(block)) {
      if (!known(id) || !v || typeof v !== 'object') continue;
      next[id] = {
        off: v.off === true,
        versions: typeof v.versions === 'string' ? v.versions : '',
        reason: typeof v.reason === 'string' ? v.reason.slice(0, 300) : '',
        // first seen, so one entry is one notice
        at: state.data.remote[id]?.at || now(),
      };
    }
  }
  if (JSON.stringify(next) === JSON.stringify(state.data.remote)) return;
  state.data.remote = next;
  // stops now rather than next start: the library side drops it, the recorder at its next save
  for (const [id, k] of Object.entries(next)) {
    if (!k.off || !inRange(state.appVersion, k.versions) || !state.session.has(id)) continue;
    if (known(id)?.recorder) {
      writeStrike(id, { id, reason: 'remote', detail: k.reason, at: k.at, by: 'remote', version: state.appVersion });
    }
    state.session.delete(id);
    history(id).remoteNotified = k.at;
    state.data.notices.push({ id, kind: 'remote', reason: k.reason, at: k.at });
    state.logger.warn(`[experiments] ${id} switched off remotely: ${k.reason}`);
    report('experiment_remote_off', (t) => ({
      kind: t.KIND.CUSTOM,
      severity: t.SEVERITY.WARNING,
      context: { experiment: id, versions: k.versions },
      coalesceMs: 0,
    }));
    if (state.telemetry) state.telemetry.setExperiments([...state.session]);
  }
  write();
  state.notify('experiments-changed', list());
  // lifted: a remote strike file goes, the user's choice applies again
  for (const e of REGISTRY) {
    if (killedBy(e.id) || !e.recorder) continue;
    if (readStrike(e.id)?.by === 'remote') clearStrike(e.id);
  }
}

/** config.toml's [experiments] to what runs this session; a change reloads a running recorder */
async function syncRecorder(clipdip) {
  const want = {};
  for (const e of REGISTRY) if (e.recorder) want[e.id] = state.session.has(e.id);
  if (!Object.keys(want).length) return;
  try {
    const { config } = await clipdip.getConfig();
    const have = (config && config.experiments) || {};
    if (Object.entries(want).every(([k, v]) => Boolean(have[k]) === v)) return;
    await clipdip.setConfig({ experiments: want });
    state.logger.info(`[experiments] recorder config set to ${JSON.stringify(want)}`);
  } catch (e) {
    state.logger.warn(`[experiments] recorder sync failed: ${e.message}`);
  }
}

/** dev only: the real crash paths, see preload's __experiments */
function simulateCrash(id, where) {
  // main.js aborts the helper itself, this only marks the strike detail
  if (where === 'helper') {
    state.simulated = true;
    return { ok: true };
  }
  if (where === 'recorder') {
    if (!state.recorderDir) return { ok: false, error: 'no recorder dir' };
    fs.mkdirSync(state.recorderDir, { recursive: true });
    // what a recorder that died inside native code leaves; its next start turns it into a strike
    fs.writeFileSync(path.join(state.recorderDir, `${id}.999.inflight`), 'simulated');
    return { ok: true, next: 'restart the recorder' };
  }
  return { ok: false, error: `unknown target ${where}` };
}

module.exports = {
  REGISTRY,
  init,
  attach,
  isOn,
  list,
  set,
  strike,
  helperExited,
  takeNotices,
  setRemote,
  syncRecorder,
  pollRecorderStrikes,
  simulateCrash,
  inRange,
};
