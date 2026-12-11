'use strict';
// everything a studio backend could do to the world besides fs: processes, network, named pipes.
// ffmpeg/ffprobe and a few read-only tools run for real with their paths sent through the overlay,
// anything else (the recorder, reg add, taskkill, installers) gets a fake child that exits 0.
// network: GET/HEAD go out, anything else fails. pipes (the recorder's, discord's) never connect.

const path = require('path');
const { EventEmitter } = require('events');
const { Readable, Writable } = require('stream');
const cp = require('child_process');
const http = require('http');
const https = require('https');
const net = require('net');

let cow = null;
const blocked = [];

function note(kind, what) {
  blocked.push({ kind, what, t: Date.now() });
  if (blocked.length > 200) blocked.shift();
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 0;
  child.exitCode = null;
  child.killed = false;
  child.stdout = Readable.from([]);
  child.stderr = Readable.from([]);
  child.stdin = new Writable({ write: (_c, _e, cb) => cb() });
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.kill = () => {
    child.killed = true;
    return true;
  };
  child.ref = () => child;
  child.unref = () => child;
  process.nextTick(() => {
    child.emit('spawn');
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });
  return child;
}

const exeName = (file) => path.basename(String(file || '')).toLowerCase().replace(/\.exe$/, '');

function looksLikePath(a) {
  return typeof a === 'string' && /^[a-zA-Z]:[\\/]/.test(a);
}

// ffmpeg reads what follows -i, everything else that is a bare path is an output
function mapFfmpegArgs(args) {
  return args.map((a, i) => {
    if (!looksLikePath(a)) return a;
    return args[i - 1] === '-i' ? cow.resolveRead(a) : cow.resolveWrite(a);
  });
}

function policy(file, args) {
  const name = exeName(file);
  const list = Array.isArray(args) ? args : [];
  if (name === 'ffmpeg') return { run: true, args: mapFfmpegArgs(list) };
  if (name === 'ffprobe') return { run: true, args: list.map((a) => (looksLikePath(a) ? cow.resolveRead(a) : a)) };
  if (name === 'wevtutil' && ['qe', 'query-events', 'el', 'gl'].includes(String(list[0]).toLowerCase())) return { run: true, args: list };
  if (name === 'reg' && String(list[0]).toLowerCase() === 'query') return { run: true, args: list };
  if (name === 'tasklist') return { run: true, args: list };
  return { run: false };
}

function splitArgs(args, rest) {
  // spawn(file, [args], opts) or spawn(file, opts)
  if (Array.isArray(args)) return { args, rest };
  return { args: [], rest: [args, ...rest].filter((x) => x !== undefined) };
}

function installChildProcess() {
  const orig = { spawn: cp.spawn, execFile: cp.execFile, exec: cp.exec, fork: cp.fork, spawnSync: cp.spawnSync, execFileSync: cp.execFileSync, execSync: cp.execSync };

  cp.spawn = function (file, a, ...r) {
    const { args, rest } = splitArgs(a, r);
    const p = policy(file, args);
    if (!p.run) {
      note('spawn', `${file} ${args.join(' ')}`);
      return fakeChild();
    }
    return orig.spawn.call(this, file, p.args, ...rest);
  };

  cp.execFile = function (file, a, ...r) {
    const { args, rest } = splitArgs(a, r);
    const p = policy(file, args);
    if (!p.run) {
      note('execFile', `${file} ${args.join(' ')}`);
      const cb = rest.find((x) => typeof x === 'function');
      const child = fakeChild();
      if (cb) process.nextTick(() => cb(null, '', ''));
      return child;
    }
    return orig.execFile.call(this, file, p.args, ...rest);
  };

  cp.exec = function (command, ...rest) {
    note('exec', command);
    const cb = rest.find((x) => typeof x === 'function');
    if (cb) process.nextTick(() => cb(null, '', ''));
    return fakeChild();
  };

  cp.fork = function (modulePath) {
    note('fork', modulePath);
    return fakeChild();
  };

  const syncResult = () => ({ pid: 0, status: 0, signal: null, output: [null, Buffer.alloc(0), Buffer.alloc(0)], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });

  cp.spawnSync = function (file, a, ...r) {
    const { args, rest } = splitArgs(a, r);
    const p = policy(file, args);
    if (!p.run) {
      note('spawnSync', `${file} ${args.join(' ')}`);
      return syncResult();
    }
    return orig.spawnSync.call(this, file, p.args, ...rest);
  };

  cp.execFileSync = function (file, a, ...r) {
    const { args, rest } = splitArgs(a, r);
    const p = policy(file, args);
    if (!p.run) {
      note('execFileSync', `${file} ${args.join(' ')}`);
      const opts = rest[0] || {};
      return opts.encoding && opts.encoding !== 'buffer' ? '' : Buffer.alloc(0);
    }
    return orig.execFileSync.call(this, file, p.args, ...rest);
  };

  cp.execSync = function (command, opts) {
    note('execSync', command);
    return opts && opts.encoding && opts.encoding !== 'buffer' ? '' : Buffer.alloc(0);
  };
}

function methodOf(options) {
  return String((options && options.method) || 'GET').toUpperCase();
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// the offline trait: reads fail too, the way they do with the cable out
let offline = false;
const passes = (method, host) => (!offline || /^(127\.0\.0\.1|localhost|\[::1\])(:|$)/.test(host || '')) && READ_METHODS.has(method);
const hostOf = (input) => {
  try {
    return new URL(typeof input === 'string' ? input : input && (input.url || input.href)).host;
  } catch (_) {
    return '';
  }
};

function failedRequest(what) {
  const req = new EventEmitter();
  for (const m of ['write', 'setHeader', 'removeHeader', 'setTimeout', 'setNoDelay', 'setSocketKeepAlive', 'flushHeaders', 'abort', 'destroy']) req[m] = () => req;
  req.end = () => {
    process.nextTick(() => req.emit('error', Object.assign(new Error(`blocked by the design studio: ${what}`), { code: 'ESTUDIOBLOCKED' })));
    return req;
  };
  req.getHeader = () => undefined;
  return req;
}

function wrapRequest(mod, label) {
  const origRequest = mod.request;
  mod.request = function (a, b, c) {
    const options = typeof a === 'string' || a instanceof URL ? (typeof b === 'object' && b ? b : {}) : a || {};
    const method = methodOf(options);
    const host = typeof a === 'string' || a instanceof URL ? hostOf(a) : options.hostname || options.host || '';
    if (options.socketPath || !passes(method, host)) {
      const what = `${label} ${method} ${typeof a === 'string' ? a : a instanceof URL ? a.href : `${options.hostname || options.host || ''}${options.path || ''}`}`;
      note('net', what);
      return failedRequest(what);
    }
    return origRequest.call(this, a, b, c);
  };
}

function guardFetch(fetchFn, label) {
  return async function (input, init) {
    const method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
    if (!passes(method, hostOf(input))) {
      const url = typeof input === 'string' ? input : input && (input.url || input.href);
      note('net', `${label} ${method} ${url}`);
      throw Object.assign(new TypeError(`blocked by the design studio: ${method} ${url}`), { code: 'ESTUDIOBLOCKED' });
    }
    return fetchFn.call(this, input, init);
  };
}

function isPipe(arg) {
  const p = typeof arg === 'string' ? arg : arg && typeof arg === 'object' ? arg.path : null;
  return typeof p === 'string' && p.length > 0;
}

function installNetwork() {
  wrapRequest(http, 'http');
  wrapRequest(https, 'https');
  if (typeof globalThis.fetch === 'function') globalThis.fetch = guardFetch(globalThis.fetch, 'fetch');

  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    if (isPipe(args[0])) {
      const p = typeof args[0] === 'string' ? args[0] : args[0].path;
      note('pipe', p);
      process.nextTick(() => this.destroy(Object.assign(new Error(`blocked by the design studio: pipe ${p}`), { code: 'ENOENT' })));
      return this;
    }
    return origConnect.apply(this, args);
  };
}

function install(opts) {
  cow = opts.cow;
  installChildProcess();
  installNetwork();
}

module.exports = { install, guardFetch, READ_METHODS, note, blocked: () => blocked.slice(), setOffline: (on) => (offline = Boolean(on)) };
