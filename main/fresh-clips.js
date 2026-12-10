'use strict';
/** dev console tool for testing first opens (window.__freshClips in preload.js). for one launch the
 * newest n clips, or the whole library, look like the app has never seen them: no thumbnail or
 * .meta, colour, analysis sidecar, loudness entry, extracted audio, overlap probes and aligns,
 * unreadable mark or watched flag.
 * nothing real is moved or written. redirect() sends every path the app builds for those clips into
 * fresh-clips/sandbox, and the shared json caches are read from copies there with the clips taken
 * out. ending a session is deleting the sandbox, there is nothing to put back.
 * start and end both run at startup, before any module builds a path. the real files a session
 * covers are fingerprinted when it starts and compared when it ends, the result is in the log and
 * status(). sync fs on purpose, it only runs while a request or session exists */
const fs = require('fs');
const path = require('path');
const libraryFs = require('./library-fs');

let userData = null;
let log = console;
// real path key -> sandbox path, only while this launch is a fresh one
let table = null;
let current = null;

const root = () => path.join(userData, 'fresh-clips');
const sessionFile = () => path.join(root(), 'session.json');
const requestFile = () => path.join(root(), 'request.json');
const printsFile = () => path.join(root(), 'prints.json');
const checkFile = () => path.join(root(), 'last-check.json');
const sandbox = () => path.join(root(), 'sandbox');
const backupDir = () => path.join(root(), 'backup');
const safeName = (name) => name.replace(/\//g, '--').replace(/\\/g, '--');
const keyOf = process.platform === 'win32' ? (p) => p.toLowerCase() : (p) => p;
const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch (_) {
    return false;
  }
};

function setup(deps) {
  userData = deps.userData;
  if (deps.logger) log = deps.logger;
}

/** undefined when missing; throws when unreadable */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
  fs.renameSync(`${file}.tmp`, file);
}

function remove(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function alignNames(key) {
  return key.split('|').map((s) => s.slice(0, s.lastIndexOf(':')));
}

// json caches holding per-clip entries. strip() takes the session's clips out of the sandbox copy
function keyed(pick, keyOf) {
  return (json, names, location) => {
    const obj = pick(json);
    if (!obj) return;
    for (const name of names) delete obj[keyOf(name, location)];
  };
}

const STORES = [
  {
    file: (location) => path.join(location, '.clip_metadata', 'loudness_v1.json'),
    strip: keyed((j) => j.clips, (name) => name),
  },
  {
    // dismissed pairs stay, that list is the user's choice
    file: (location) => path.join(location, '.clip_metadata', 'storage_v1.json'),
    strip(json, names) {
      keyed((j) => j.probes, (name) => name)(json, names);
      if (!json.aligns) return;
      const set = new Set(names);
      for (const key of Object.keys(json.aligns)) if (alignNames(key).some((n) => set.has(n))) delete json.aligns[key];
    },
  },
  {
    file: () => path.join(userData, 'thumbnail-cache', 'colors.json'),
    strip: keyed((j) => j, (name) => name),
  },
  {
    // clip-health keys by full path
    file: () => path.join(userData, 'thumbnail-cache', 'unreadable-clips.json'),
    strip: keyed((j) => j, (name, location) => path.join(location, name)),
  },
  {
    // out of this list the grid shows a clip as new. an empty list stays a file, a missing one
    // would seed the whole library as watched (clips.js first run)
    file: () => path.join(userData, 'watched-clips.json'),
    strip(json, names) {
      if (!Array.isArray(json.watched)) return;
      const set = new Set(names);
      json.watched = json.watched.filter((n) => !set.has(n));
    },
  },
];

/** [real, sandbox] for everything the session covers. legacy audio_tracks and _v2 are left out,
 * nothing reads them and storage-maintenance deletes them on any launch */
function mappings(location, names) {
  const sb = sandbox();
  const out = [];
  for (const name of names) {
    const thumb = path.join(userData, 'thumbnail-cache', libraryFs.thumbnailFileName(path.join(location, name)));
    out.push([thumb, path.join(sb, 'thumbnail-cache', path.basename(thumb))]);
    out.push([`${thumb}.meta`, path.join(sb, 'thumbnail-cache', `${path.basename(thumb)}.meta`)]);
    out.push([path.join(location, '.clip_metadata', 'analysis_v1', `${safeName(name)}.json`), path.join(sb, 'analysis_v1', `${safeName(name)}.json`)]);
    out.push([path.join(location, '.clip_metadata', 'audio_tracks_v3', safeName(name)), path.join(sb, 'audio_tracks_v3', safeName(name))]);
  }
  for (const store of STORES) {
    const real = store.file(location);
    out.push([real, path.join(sb, 'json', path.basename(real))]);
  }
  return out;
}

/** identity unless this launch is a fresh one. audio track files sit one level under their clip's
 * folder, so a miss is retried on the parent */
function redirect(p) {
  if (!table || typeof p !== 'string') return p;
  const full = path.resolve(p);
  let cur = full;
  for (let i = 0; i < 2; i++) {
    const hit = table.get(keyOf(cur));
    if (hit) return hit + full.slice(cur.length);
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return p;
}

// size and mtime of a file, or of every file under a dir
function fingerprint(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch (_) {
    return null;
  }
  if (!st.isDirectory()) return `${st.size}:${st.mtimeMs}`;
  const parts = [];
  for (const e of fs.readdirSync(p).sort()) parts.push(`${e}=${fingerprint(path.join(p, e))}`);
  return parts.join(',');
}

function printAll(pairs) {
  const prints = {};
  for (const [real] of pairs) prints[real] = fingerprint(real);
  return prints;
}

// before the session's launch and after it, the real side must not have moved
function check(session) {
  let prints;
  try {
    prints = readJson(printsFile());
  } catch (e) {
    log.warn(`[fresh-clips] prints unreadable, no check: ${e.message}`);
    return;
  }
  if (!prints) return;
  const changed = Object.keys(prints).filter((p) => fingerprint(p) !== prints[p]);
  const result = { at: new Date().toISOString(), since: new Date(session.at).toISOString(), checked: Object.keys(prints).length, changed };
  try {
    writeJson(checkFile(), result);
  } catch (_) {
    /* the log line below still has it */
  }
  if (changed.length === 0) {
    log.info(`[fresh-clips] check: all ${result.checked} real cache path(s) untouched`);
  } else {
    log.warn(`[fresh-clips] check: ${changed.length} real cache path(s) changed during the session, json copies from its start are in ${backupDir()}: ${changed.slice(0, 10).join(', ')}`);
  }
}

function begin(session, fresh) {
  const startedAt = Date.now();
  const { location, names } = session;
  remove(sandbox());
  // thumbnails.js only creates the real cache dir at init, ffmpeg and the gpu grab write straight into it
  fs.mkdirSync(path.join(sandbox(), 'thumbnail-cache'), { recursive: true });
  const pairs = mappings(location, names);
  if (fresh) {
    remove(backupDir());
    writeJson(printsFile(), printAll(pairs));
  }
  const byFile = new Map(STORES.map((s) => [s.file(location), []]));
  for (const s of STORES) byFile.get(s.file(location)).push(s);
  for (const [real, stores] of byFile) {
    let json;
    try {
      json = readJson(real);
    } catch (e) {
      // the sandbox copy stays missing, the app starts that cache over like it would on the real one
      log.warn(`[fresh-clips] ${path.basename(real)} unreadable, the session starts it empty: ${e.message}`);
      continue;
    }
    if (json === undefined) continue;
    if (fresh) fs.cpSync(real, path.join(backupDir(), path.basename(real)));
    if (json && typeof json === 'object') for (const s of stores) s.strip(json, names, location);
    writeJson(pairs.find(([r]) => r === real)[1], json);
  }
  writeJson(sessionFile(), session);
  table = new Map(pairs.map(([real, sb]) => [keyOf(path.resolve(real)), sb]));
  current = session;
  log.info(`[fresh-clips] ${names.length} clip(s) start fresh${session.keep ? ' until restore()' : ' for this launch'}, ready in ${Date.now() - startedAt} ms`);
}

function end() {
  remove(sandbox());
  remove(printsFile());
  remove(sessionFile());
}

/** before settings resolve. a clear request starts a session, a running one ends unless it was
 * started with keep and no restore was asked for; a kept one starts over empty each launch */
function atStartup(deps) {
  setup(deps);
  table = null;
  current = null;
  if (!exists(root())) return;
  let request;
  let session;
  try {
    request = readJson(requestFile());
  } catch (e) {
    log.warn(`[fresh-clips] request unreadable: ${e.message}`);
  }
  // gone before acting, a session that crashes the app must not start again every launch
  remove(requestFile());
  try {
    session = readJson(sessionFile());
  } catch (e) {
    log.warn(`[fresh-clips] session unreadable, ending it: ${e.message}`);
  }
  if (session) check(session);
  const asked = request?.op === 'clear' && Array.isArray(request.names) && request.names.length > 0;
  let next = null;
  if (asked) next = { v: 2, at: Date.now(), location: request.location, names: request.names, keep: Boolean(request.keep) };
  else if (session?.keep && request?.op !== 'restore') next = session;
  if (session && next !== session) {
    end();
    log.info(`[fresh-clips] session over, ${session.names.length} clip(s) back on their real caches`);
  }
  if (!next) return;
  try {
    begin(next, next !== session);
  } catch (e) {
    // a half built sandbox must not run, the launch goes on as a normal one
    table = null;
    current = null;
    end();
    log.warn(`[fresh-clips] could not start, normal launch: ${e.message}`);
  }
}

/** what the next launch does; the caller relaunches */
async function request(op, { count, keep, getClips, location } = {}) {
  if (!userData) throw new Error('fresh-clips not set up');
  if (op === 'restore') {
    if (!exists(sessionFile())) return { ok: false, error: 'no fresh session' };
    writeJson(requestFile(), { op: 'restore' });
    return { ok: true };
  }
  if (op !== 'clear') return { ok: false, error: `unknown op ${op}` };
  const n = count === 'all' ? Infinity : Math.floor(Number(count));
  if (!(n > 0)) return { ok: false, error: 'count must be a positive number or all' };
  const clips = await getClips();
  const names = clips
    .filter((c) => c && c.originalName)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, n)
    .map((c) => c.originalName);
  if (!names.length) return { ok: false, error: 'no clips' };
  writeJson(requestFile(), { op: 'clear', location, names, keep: Boolean(keep) });
  return { ok: true, names };
}

function status() {
  if (!userData) return { active: false };
  let pending;
  let lastCheck;
  try {
    pending = readJson(requestFile());
    lastCheck = readJson(checkFile());
  } catch (_) {
    /* reported as missing */
  }
  return {
    active: Boolean(current),
    count: current ? current.names.length : 0,
    names: current ? current.names : [],
    keep: Boolean(current?.keep),
    since: current ? new Date(current.at).toISOString() : null,
    pending: pending ? pending.op : null,
    lastCheck: lastCheck || null,
  };
}

/** for preload.js: names of this launch's fresh clips, or null */
function sessionPath() {
  return current ? sessionFile() : null;
}

module.exports = { setup, atStartup, request, status, redirect, sessionPath };
