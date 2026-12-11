'use strict';
// copy on write view of the disk for a studio backend. reads fall through to the real files, every
// write outside the scratch roots lands in the scenario overlay, so setsu's main process runs
// unmodified against the real library without ever changing it.
//
// overlay/files/<drive>/<path>  written or copied-up files
// overlay/index.json            deleted paths (whiteouts) and renames of big real files (redirects)
//
// windows paths compare lowercased. must load before anything else requires fs.

const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

// a rename or touch of a real file past this records a redirect instead of copying it (clips are GBs)
const COPY_LIMIT = 64 * 1024 * 1024;

const orig = {};
for (const k of Object.keys(fs)) if (typeof fs[k] === 'function') orig[k] = fs[k];
const origP = {};
for (const k of Object.keys(fs.promises)) if (typeof fs.promises[k] === 'function') origP[k] = fs.promises[k];

let overlayDir = null;
let filesDir = null;
let goneDir = null;
let indexPath = null;
let scratch = [];
let gone = new Set();
let redirects = new Map();
let uppers = new Set();
const log = [];

const key = (abs) => abs.toLowerCase();

function toPath(p) {
  if (typeof p === 'string') return p;
  if (p instanceof URL) return fileURLToPath(p);
  if (Buffer.isBuffer(p)) return p.toString();
  return null;
}

function isScratch(abs) {
  const k = key(abs);
  return scratch.some((root) => k === root || k.startsWith(root + path.sep));
}

function mapped(abs, base) {
  const parsed = path.parse(abs);
  const drive = parsed.root.replace(/[:\\/]+/g, '') || 'root';
  return path.join(base, drive, abs.slice(parsed.root.length));
}

const upperOf = (abs) => mapped(abs, filesDir);
const missingOf = (abs) => mapped(abs, goneDir);

function saveIndex() {
  const data = { gone: [...gone], redirects: Object.fromEntries(redirects) };
  orig.mkdirSync(overlayDir, { recursive: true });
  orig.writeFileSync(indexPath, JSON.stringify(data, null, 1));
}

function isGone(abs) {
  let k = key(abs);
  for (;;) {
    if (gone.has(k)) return true;
    const parent = path.dirname(k);
    if (parent === k) return false;
    k = parent;
  }
}

// scenario traits (empty library, signed out) hide real files for the life of the backend. unlike a
// delete nothing is recorded, so turning the trait off brings them back. a write still lands
let hiddenFn = null;
const isHidden = (abs) => Boolean(hiddenFn && hiddenFn(abs));

function hasUpper(abs) {
  return uppers.has(key(abs)) && orig.existsSync(upperOf(abs));
}

// where a read of `abs` goes: a redirect target, the overlay copy, nowhere, or the real file.
// a redirect comes first because it keeps an empty placeholder in files/ so readdir lists it
function readTarget(abs) {
  if (isScratch(abs)) return abs;
  const r = redirects.get(key(abs));
  if (r) return r;
  if (hasUpper(abs)) return upperOf(abs);
  // a deleted dir that got new files only shows what the overlay has
  if (isGone(abs) || isHidden(abs)) return orig.existsSync(upperOf(abs)) ? upperOf(abs) : missingOf(abs);
  return abs;
}

function exists(abs) {
  return orig.existsSync(readTarget(abs));
}

function noteUpper(abs) {
  let k = key(abs);
  while (!uppers.has(k)) {
    uppers.add(k);
    const parent = path.dirname(k);
    if (parent === k) break;
    k = parent;
  }
}

function dropRedirect(abs) {
  if (!redirects.delete(key(abs))) return false;
  try {
    orig.unlinkSync(upperOf(abs));
  } catch (_) {}
  return true;
}

function markGone(abs) {
  gone.add(key(abs));
  dropRedirect(abs);
  saveIndex();
}

// `abs` reads as `src` from now on, without copying it
function alias(abs, src) {
  const up = upperOf(abs);
  orig.mkdirSync(path.dirname(up), { recursive: true });
  orig.writeFileSync(up, '');
  noteUpper(abs);
  redirects.set(key(abs), src);
  gone.delete(key(abs));
  saveIndex();
  record('alias', `${abs} -> ${src}`);
}

// where a write to `abs` goes. copyUp keeps the current content (append, r+, touch)
function writeTarget(abs, copyUp) {
  if (isScratch(abs)) return abs;
  const up = upperOf(abs);
  if (!exists(path.dirname(abs))) return missingOf(abs);
  orig.mkdirSync(path.dirname(up), { recursive: true });
  const redirected = redirects.get(key(abs));
  if (redirected) {
    // the write owns the path from here, the placeholder becomes the real overlay copy
    redirects.delete(key(abs));
    saveIndex();
    if (copyUp && orig.existsSync(redirected) && orig.statSync(redirected).isFile()) orig.copyFileSync(redirected, up);
  } else if (copyUp && !orig.existsSync(up)) {
    const src = readTarget(abs);
    if (src !== up && orig.existsSync(src) && orig.statSync(src).isFile()) orig.copyFileSync(src, up);
  }
  noteUpper(abs);
  return up;
}

function resolveRead(p) {
  const s = toPath(p);
  if (s === null) return p;
  return readTarget(path.resolve(s));
}

function resolveWrite(p, copyUp = false) {
  const s = toPath(p);
  if (s === null) return p;
  const abs = path.resolve(s);
  const t = writeTarget(abs, copyUp);
  if (t !== abs) record('write', abs);
  return t;
}

function record(op, abs) {
  log.push({ op, path: abs, t: Date.now() });
  if (log.length > 500) log.shift();
}

function isWriteFlag(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'number') {
    const c = fs.constants;
    return (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_APPEND | c.O_TRUNC)) !== 0;
  }
  return /[wa+]/.test(String(flags));
}

function keepsContent(flags) {
  if (typeof flags === 'number') return (flags & fs.constants.O_TRUNC) === 0;
  return !/w/.test(String(flags));
}

function eexist(abs, syscall) {
  return Object.assign(new Error(`EEXIST: file already exists, ${syscall} '${abs}'`), { code: 'EEXIST', errno: -4075, syscall, path: abs });
}

// the ops with real logic, written sync. callback and promise forms wrap these
const ops = {
  readdir(p, opts) {
    const s = toPath(p);
    if (s === null) return orig.readdirSync(p, opts);
    const abs = path.resolve(s);
    if (isScratch(abs)) return orig.readdirSync(abs, opts);
    const r = redirects.get(key(abs));
    if (r) return orig.readdirSync(r, opts);
    const up = upperOf(abs);
    const haveUpper = orig.existsSync(up);
    const haveReal = !isGone(abs) && !isHidden(abs) && orig.existsSync(abs);
    if (!haveUpper && !haveReal) return orig.readdirSync(missingOf(abs), opts);
    if (opts && opts.recursive) return orig.readdirSync(haveUpper && !haveReal ? up : abs, opts);
    const byName = new Map();
    const nameOf = (e) => (typeof e === 'string' || Buffer.isBuffer(e) ? String(e) : e.name);
    if (haveReal) {
      for (const e of orig.readdirSync(abs, opts)) {
        const child = path.join(abs, nameOf(e));
        if (!(isGone(child) || isHidden(child)) || hasUpper(child)) byName.set(nameOf(e).toLowerCase(), e);
      }
    }
    if (haveUpper) for (const e of orig.readdirSync(up, opts)) byName.set(nameOf(e).toLowerCase(), e);
    return [...byName.values()];
  },
  mkdir(p, opts) {
    const s = toPath(p);
    if (s === null) return orig.mkdirSync(p, opts);
    const abs = path.resolve(s);
    if (isScratch(abs)) return orig.mkdirSync(abs, opts);
    const recursive = typeof opts === 'object' && opts && opts.recursive;
    if (exists(abs)) {
      if (recursive) return undefined;
      throw eexist(abs, 'mkdir');
    }
    if (!recursive && !exists(path.dirname(abs))) return orig.mkdirSync(missingOf(abs));
    orig.mkdirSync(upperOf(abs), { recursive: true });
    noteUpper(abs);
    record('mkdir', abs);
    return recursive ? abs : undefined;
  },
  unlink(p) {
    const s = toPath(p);
    if (s === null) return orig.unlinkSync(p);
    const abs = path.resolve(s);
    if (isScratch(abs)) return orig.unlinkSync(abs);
    if (!exists(abs)) return orig.unlinkSync(missingOf(abs));
    if (orig.existsSync(upperOf(abs))) orig.unlinkSync(upperOf(abs));
    markGone(abs);
    record('delete', abs);
    return undefined;
  },
  rm(p, opts) {
    const s = toPath(p);
    if (s === null) return orig.rmSync(p, opts);
    const abs = path.resolve(s);
    if (isScratch(abs)) return orig.rmSync(abs, opts);
    if (!exists(abs)) {
      if (opts && opts.force) return undefined;
      return orig.rmSync(missingOf(abs), opts);
    }
    if (orig.existsSync(upperOf(abs))) orig.rmSync(upperOf(abs), { recursive: true, force: true });
    markGone(abs);
    record('delete', abs);
    return undefined;
  },
  rmdir(p, opts) {
    return ops.rm(p, { ...(opts || {}), recursive: true });
  },
  rename(a, b) {
    const sa = toPath(a);
    const sb = toPath(b);
    if (sa === null || sb === null) return orig.renameSync(a, b);
    const absA = path.resolve(sa);
    const absB = path.resolve(sb);
    if (isScratch(absA) && isScratch(absB)) return orig.renameSync(absA, absB);
    const src = readTarget(absA);
    if (!orig.existsSync(src)) return orig.renameSync(missingOf(absA), absB);
    const dst = writeTarget(absB, false);
    const ownCopy = isScratch(absA) || src === upperOf(absA);
    if (ownCopy) {
      orig.renameSync(src, dst);
    } else {
      const st = orig.statSync(src);
      if (st.isFile() && (st.size <= COPY_LIMIT || isScratch(absB))) orig.copyFileSync(src, dst);
      else if (st.isDirectory()) orig.cpSync(src, dst, { recursive: true });
      else alias(absB, src);
    }
    if (!isScratch(absA)) markGone(absA);
    if (!isScratch(absB)) gone.delete(key(absB));
    record('rename', `${absA} -> ${absB}`);
    return undefined;
  },
};

// path argument positions that read or write, per fs function. same table for sync, callback, promise
const READ1 = ['readFile', 'stat', 'lstat', 'access', 'exists', 'readlink', 'realpath', 'statfs', 'opendir', 'watch', 'watchFile', 'unwatchFile', 'createReadStream'];
const WRITE1 = ['writeFile'];
const COPYUP1 = ['appendFile', 'truncate', 'utimes', 'lutimes', 'chmod', 'lchmod', 'chown', 'lchown'];
const TOUCHES = new Set(['utimes', 'lutimes', 'chmod', 'lchmod', 'chown', 'lchown']);

function argMapper(name) {
  if (READ1.includes(name)) return (args) => { args[0] = resolveRead(args[0]); return args; };
  if (WRITE1.includes(name)) return (args) => { if (typeof args[0] !== 'number') args[0] = resolveWrite(args[0]); return args; };
  if (COPYUP1.includes(name)) {
    return (args) => {
      if (typeof args[0] === 'number') return args;
      // touching a whole clip would copy GBs; drop it, nothing in the studio needs a real mtime
      if (TOUCHES.has(name)) {
        const t = readTarget(path.resolve(toPath(args[0]) || ''));
        if (!isScratch(t) && t !== upperOf(path.resolve(toPath(args[0]) || '')) && orig.existsSync(t) && orig.statSync(t).size > COPY_LIMIT) return null;
      }
      args[0] = resolveWrite(args[0], true);
      return args;
    };
  }
  if (name === 'open') {
    return (args) => {
      args[0] = isWriteFlag(args[1]) ? resolveWrite(args[0], keepsContent(args[1])) : resolveRead(args[0]);
      return args;
    };
  }
  if (name === 'createWriteStream') {
    return (args) => {
      const flags = (args[1] && typeof args[1] === 'object' && args[1].flags) || 'w';
      args[0] = resolveWrite(args[0], keepsContent(flags));
      return args;
    };
  }
  if (name === 'copyFile' || name === 'cp') {
    return (args) => { args[0] = resolveRead(args[0]); args[1] = resolveWrite(args[1]); return args; };
  }
  if (name === 'symlink' || name === 'link') {
    return (args) => { args[1] = resolveWrite(args[1]); return args; };
  }
  if (name === 'mkdtemp') return (args) => { args[0] = String(resolveWrite(args[0])); return args; };
  return null;
}

function wrapCallback(name, fn) {
  const sync = ops[name];
  if (sync) {
    return function (...args) {
      const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      let result;
      let error = null;
      try {
        result = sync(...args);
      } catch (e) {
        error = e;
      }
      if (cb) process.nextTick(() => (error ? cb(error) : cb(null, result)));
      else if (error) throw error;
    };
  }
  const map = argMapper(name);
  if (!map) return fn;
  return function (...args) {
    const mapped = map(args);
    if (mapped === null) {
      const cb = args.find((a) => typeof a === 'function');
      if (cb) process.nextTick(cb, null);
      return undefined;
    }
    return fn.apply(this, mapped);
  };
}

function wrapSync(name, fn) {
  const base = name.slice(0, -4);
  if (ops[base]) return (...args) => ops[base](...args);
  const map = argMapper(base);
  if (!map) return fn;
  return function (...args) {
    const mapped = map(args);
    if (mapped === null) return base === 'exists' ? false : undefined;
    return fn.apply(this, mapped);
  };
}

function wrapPromise(name, fn) {
  if (ops[name]) return async (...args) => ops[name](...args);
  const map = argMapper(name);
  if (!map) return fn;
  return async function (...args) {
    const mapped = map(args);
    if (mapped === null) return undefined;
    return fn.apply(this, mapped);
  };
}

function install(opts) {
  overlayDir = path.resolve(opts.overlayDir);
  filesDir = path.join(overlayDir, 'files');
  goneDir = path.join(overlayDir, 'gone');
  indexPath = path.join(overlayDir, 'index.json');
  scratch = [overlayDir, ...(opts.scratch || [])].map((p) => key(path.resolve(p)));
  orig.mkdirSync(filesDir, { recursive: true });
  try {
    const data = JSON.parse(orig.readFileSync(indexPath, 'utf8'));
    gone = new Set(data.gone || []);
    redirects = new Map(Object.entries(data.redirects || {}));
  } catch (_) {
    gone = new Set();
    redirects = new Map();
  }
  // rebuild which virtual paths have an overlay copy from what is on disk
  const walk = (dir) => {
    for (const e of orig.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(filesDir, full);
      const [drive, ...rest] = rel.split(path.sep);
      noteUpper(path.join(drive.length === 1 ? `${drive}:\\` : `\\${drive}\\`, ...rest));
      if (e.isDirectory()) walk(full);
    }
  };
  walk(filesDir);

  for (const name of Object.keys(orig)) {
    if (/^[A-Z]/.test(name)) continue;
    const fn = orig[name];
    const wrapped = name.endsWith('Sync') ? wrapSync(name, fn) : wrapCallback(name, fn);
    if (wrapped === fn) continue;
    // realpath.native, promisify.custom and friends live on the function itself
    for (const k of [...Object.getOwnPropertyNames(fn), ...Object.getOwnPropertySymbols(fn)]) {
      if (['length', 'name', 'prototype', 'arguments', 'caller'].includes(k)) continue;
      try {
        wrapped[k] = fn[k];
      } catch (_) {}
    }
    if (typeof fn.native === 'function') {
      const native = fn.native;
      wrapped.native = function (p, ...rest) {
        return native.call(this, resolveRead(p), ...rest);
      };
    }
    fs[name] = wrapped;
  }
  for (const name of Object.keys(origP)) fs.promises[name] = wrapPromise(name, origP[name]);
}

module.exports = {
  install,
  alias: (p, src) => alias(path.resolve(p), src),
  /** @param {(abs: string) => boolean} fn real paths to treat as missing, fakes and overlay files stay */
  hide: (fn) => {
    hiddenFn = (abs) => !redirects.has(key(abs)) && fn(abs);
  },
  resolveRead,
  resolveWrite,
  isScratch: (p) => isScratch(path.resolve(p)),
  changes: () => log.slice(),
  orig,
};
