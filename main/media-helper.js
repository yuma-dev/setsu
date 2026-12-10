'use strict';
/** client for setsu-media (clipdip/crates/media-helper), one long lived process for the audio
 * decodes that spawned ffmpeg per clip. Defender scans every exe start, ffmpeg's cost more than
 * its work on a short clip. every caller keeps its ffmpeg path for when this rejects.
 * no electron in here, clip-media.js runs under plain node */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const EXE = 'setsu-media.exe';
// a 60 s five-track clip answers in ~200 ms, a long recording on a busy disk in seconds
const TIMEOUT_MS = 60000;
// this many exits inside the window and ffmpeg does the rest of the session
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60000;

let log = null;
function logger() {
  if (!log) {
    try {
      log = process.versions.electron ? require('../utils/logger') : console;
    } catch (_) {
      log = console;
    }
  }
  return log;
}

function locate() {
  const env = process.env.CLIPLIB_MEDIA_HELPER;
  if (env === '0') return null;
  if (env) return env;
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'clipdip', EXE),
    path.join(__dirname, '..', 'vendor', 'clipdip', EXE),
    path.join(__dirname, '..', 'clipdip', 'target', 'release', EXE),
  ];
  return candidates.find((p) => p && !p.includes('app.asar') && fs.existsSync(p)) || null;
}

let exePath;
let disabled = false;
// the native_media experiment (main/experiments.js), asked per job: a strike or a remote switch
// off mid session stops it at the next job. off means never spawned, every caller's ffmpeg path
let isOn = () => false;
let onCrash = null;

/** @param {{ isOn: () => boolean, onExit?: (code: number|null, signal: string|null) => void }} opts */
function configure(opts) {
  isOn = opts.isOn;
  onCrash = opts.onExit || null;
}
let child = null;
let nextId = 1;
const pending = new Map();
const exits = [];
// stdout parse state: header bytes so far, then the body of the answer it announced
let lineParts = [];
let head = null;
let body = null;
let got = 0;

class HelperError extends Error {
  constructor(message, { unsupported = false, missing = false } = {}) {
    super(message);
    this.unsupported = unsupported;
    this.missing = missing;
  }
}

function setRef(c) {
  const on = pending.size > 0;
  for (const h of [c, c.stdin, c.stdout]) {
    try {
      if (on) h.ref(); else h.unref();
    } catch (_) { /* not every stream type has ref */ }
  }
}

function settle(answer, data) {
  const job = pending.get(answer.id);
  if (!job) return;
  pending.delete(answer.id);
  clearTimeout(job.timer);
  if (child) setRef(child);
  if (answer.ok) job.resolve({ result: answer.result, data });
  else job.reject(new HelperError(`setsu-media: ${answer.error || 'failed'}`, { unsupported: Boolean(answer.unsupported) }));
}

function onData(chunk) {
  let at = 0;
  while (at < chunk.length) {
    if (head) {
      const n = Math.min(body.length - got, chunk.length - at);
      chunk.copy(body, got, at, at + n);
      got += n;
      at += n;
      if (got === body.length) {
        const done = head;
        head = null;
        settle(done, body);
        body = null;
      }
      continue;
    }
    const nl = chunk.indexOf(10, at);
    if (nl < 0) {
      lineParts.push(chunk.subarray(at));
      return;
    }
    lineParts.push(chunk.subarray(at, nl));
    const text = Buffer.concat(lineParts).toString('utf8');
    lineParts = [];
    at = nl + 1;
    let answer;
    try {
      answer = JSON.parse(text);
    } catch (_) {
      // a torn stream can't be resynced, a restart can
      logger().warn(`[media-helper] bad answer line: ${text.slice(0, 200)}`);
      kill();
      return;
    }
    if (answer.bytes > 0) {
      head = answer;
      body = Buffer.allocUnsafe(answer.bytes);
      got = 0;
    } else {
      settle(answer, undefined);
    }
  }
}

function onExit(c, code, signal, stderr) {
  if (child !== c) return;
  child = null;
  lineParts = [];
  head = null;
  body = null;
  const failed = [...pending.values()];
  pending.clear();
  for (const job of failed) {
    clearTimeout(job.timer);
    job.reject(new HelperError(`setsu-media exited (${signal || code})`));
  }
  if (c.closing) return;
  const now = Date.now();
  exits.push(now);
  while (exits.length && now - exits[0] > CRASH_WINDOW_MS) exits.shift();
  const tail = stderr.join('').trim().split(/\r?\n/).slice(-3).join(' ');
  logger().warn(`[media-helper] exited ${signal || code}${tail ? `: ${tail}` : ''}`);
  if (onCrash && !c.killedHere) onCrash(code, signal);
  if (exits.length >= CRASH_LIMIT) {
    disabled = true;
    logger().warn(`[media-helper] ${CRASH_LIMIT} exits in ${CRASH_WINDOW_MS / 1000} s, ffmpeg for the rest of the session`);
  }
}

function start() {
  if (!isOn()) {
    if (child) stop();
    return null;
  }
  if (child) return child;
  if (disabled) return null;
  if (exePath === undefined) {
    exePath = locate();
    if (!exePath) logger().info('[media-helper] no setsu-media.exe, ffmpeg does the audio');
  }
  if (!exePath) {
    disabled = true;
    return null;
  }
  const stderr = [];
  let c;
  try {
    c = spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    disabled = true;
    logger().warn(`[media-helper] spawn failed: ${e.message}`);
    return null;
  }
  child = c;
  c.stdout.on('data', onData);
  c.stderr.on('data', (d) => {
    stderr.push(String(d));
    if (stderr.length > 20) stderr.shift();
  });
  // EPIPE on a write racing its death; the exit handler rejects the jobs
  c.stdin.on('error', () => undefined);
  c.on('error', (e) => {
    // ENOENT and friends arrive here instead of exit
    if (e.code === 'ENOENT' || e.code === 'EACCES') disabled = true;
    logger().warn(`[media-helper] ${e.message}`);
    onExit(c, e.code, null, stderr);
  });
  c.on('exit', (code, signal) => onExit(c, code, signal, stderr));
  try {
    c.stderr.unref();
  } catch (_) { /* fine */ }
  return c;
}

function kill() {
  const c = child;
  if (!c) return;
  // a timeout or torn stream kill from here is not the helper crashing
  c.killedHere = true;
  try {
    c.kill();
  } catch (_) { /* already gone */ }
}

/** one job; resolves { result, data } with data the raw bytes when the answer carried any */
function request(job, { timeoutMs = TIMEOUT_MS } = {}) {
  const c = start();
  if (!c) return Promise.reject(new HelperError('setsu-media unavailable', { missing: true }));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(new HelperError(`setsu-media: ${job.op} took over ${timeoutMs / 1000} s`));
      // a stuck decode thread never frees, a fresh process does
      kill();
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    setRef(c);
    c.stdin.write(`${JSON.stringify({ ...job, id })}\n`);
  });
}

/** helper answer or null; null means the caller runs its ffmpeg path */
async function attempt(what, job) {
  try {
    return await request(job);
  } catch (e) {
    if (!e.missing) {
      logger()[e.unsupported ? 'debug' : 'warn'](`[media-helper] ${what} falls back to ffmpeg: ${e.message}`);
    }
    return null;
  }
}

/** per-stream envelopes and loudness, the shape audio-analysis.js stores */
async function analyze(file, streams, mix, { background = false } = {}) {
  const r = await attempt('analyze', { op: 'analyze', file, streams, mix: mix ?? null, low: background });
  return r ? r.result : null;
}

/**
 * mono pcm of streams summed at their volumes; a Buffer of s16le or f32le, or with out set the
 * wav is written there and the answer is just the header
 * @param {{ index: number, volume?: number }[] | number[]} streams
 */
async function pcm(file, streams, { rate, format = 'f32', start, dur, out, background = false } = {}) {
  const job = { op: 'pcm', file, streams, rate, format, low: background };
  if (start != null && dur != null) Object.assign(job, { start, dur });
  if (out) job.out = out;
  const r = await attempt('pcm', job);
  if (!r) return null;
  return out ? r.result : { ...r.result, data: r.data || Buffer.alloc(0) };
}

/** closing stdin lets it exit on its own, nothing it was doing needs finishing */
function stop() {
  const c = child;
  if (!c) return;
  c.closing = true;
  try {
    c.stdin.end();
  } catch (_) { /* gone */ }
}

/** dev: makes the helper abort for real, see preload's __experiments */
function crash() {
  return request({ op: 'crash' }).catch(() => null);
}

module.exports = { configure, analyze, pcm, request, stop, crash, HelperError };
