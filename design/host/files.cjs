'use strict';
// mockups, promos and release notes that are not the app: html, videos and images from folders
// listed in local/sources.json, served read only under studio-file://<source>/<path>. the folders
// are the user's own (agents/, other projects), so the list is local and not in the repo
//
// local/sources.json: [{ id, page, dir, label, include: ["*.html", "renders/*.mp4"], exclude, size: [w, h], notes }]
// include and exclude match paths relative to dir, * stays inside one folder. notes: true makes it
// the setsu-messages clone, one frame per release note in its feed.json

const fs = require('fs');
const path = require('path');

const KINDS = { '.html': 'html', '.htm': 'html', '.mp4': 'video', '.webm': 'video', '.mov': 'video', '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image' };
const SKIP = new Set(['node_modules', '.git', 'snapshots']);

function readSources(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(list) ? list.filter((s) => s && s.id && s.dir && s.page) : [];
  } catch (_) {
    return [];
  }
}

const toRe = (glob) => new RegExp(`^${glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`, 'i');

// only the folders a pattern can reach get listed: export folders hold tens of thousands of frame
// pngs next to the one render that matters
function expand(dir, glob) {
  const out = [];
  const segs = glob.split('/');
  const step = (rel, i) => {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch (_) {
      return;
    }
    const re = toRe(segs[i]);
    const last = i === segs.length - 1;
    for (const e of entries) {
      if (SKIP.has(e.name) || !re.test(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (last ? e.isFile() : e.isDirectory()) last ? out.push(r) : step(r, i + 1);
    }
  };
  step('', 0);
  return out;
}

// png: width and height at bytes 16..24 of IHDR. jpeg: the first SOF marker (c0 to cf, minus c4 c8
// cc) has height then width. 64 KB is past the exif of any shot here
function imageSize(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(65536);
    const n = fs.readSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
    if (b.toString('ascii', 12, 16) === 'IHDR') return [b.readUInt32BE(16), b.readUInt32BE(20)];
    if (b.toString('ascii', 0, 3) === 'GIF') return [b.readUInt16LE(6), b.readUInt16LE(8)];
    // webp: VP8X (animated or alpha) keeps 24 bit sizes minus one, VP8 and VP8L their own headers
    if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = b.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
      if (chunk === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
      if (chunk === 'VP8L') {
        const v = b.readUInt32LE(21);
        return [(v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1];
      }
      return null;
    }
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    for (let i = 2; i + 9 < n; ) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      i += 2 + b.readUInt16BE(i + 2);
    }
    return null;
  } catch (_) {
    return null;
  }
}

// mp4 and mov: walk the top level boxes by seeking to moov (it can sit after mdat, so no reading the
// whole file), then the widest tkhd. width and height are 16.16 fixed at the end of tkhd
function videoSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(16);
    for (let at = 0; at + 8 <= size; ) {
      fs.readSync(fd, head, 0, 16, at);
      let len = head.readUInt32BE(0);
      const type = head.toString('ascii', 4, 8);
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      else if (len === 0) len = size - at;
      if (len < 8) return null;
      if (type === 'moov') {
        const moov = Buffer.alloc(Math.min(len, 8 << 20));
        fs.readSync(fd, moov, 0, moov.length, at);
        let best = null;
        for (let i = moov.indexOf('tkhd'); i > 0; i = moov.indexOf('tkhd', i + 4)) {
          const boxLen = moov.readUInt32BE(i - 4);
          const end = i - 4 + boxLen;
          if (end > moov.length || boxLen < 92) continue;
          const w = moov.readUInt32BE(end - 8) >>> 16;
          const h = moov.readUInt32BE(end - 4) >>> 16;
          if (w && h && (!best || w * h > best[0] * best[1])) best = [w, h];
        }
        return best;
      }
      at += len;
    }
    return null;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const slug = (s) => s.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// render pipelines name everything animation.mp4 in composite/ under render/, the folders above
// those say what it is
const GENERIC = new Set(['animation', 'composite', 'render', 'renders', 'delivery', 'index', 'still', 'preview', 'webp', 'out', 'final', 'media', 'export']);
function title(rel) {
  const parts = rel
    .replace(/\.[a-z0-9]+$/i, '')
    .split('/')
    .map((p) => p.replace(/^\d+[-_ ]/, '').replace(/[-_]+/g, ' ').replace(/ webp$/i, '').trim())
    .filter((p, i, all) => p && !GENERIC.has(p.toLowerCase()) && all.indexOf(p) === i);
  return parts.slice(-2).join(', ');
}

// one frame per matching file, in include order then by name. a folder with one html page and
// videos is a composition and its renders, the videos ride along on the page's frame and show in
// the motion editor next to it
function framesFor(sources) {
  const frames = [];
  for (const s of sources) {
    const own = [];
    const seen = new Set();
    const skip = (s.exclude || []).map(toRe);
    for (const glob of s.include || ['*.html']) {
      for (const rel of expand(s.dir, glob).sort()) {
        if (seen.has(rel) || skip.some((re) => re.test(rel))) continue;
        seen.add(rel);
        const kind = KINDS[path.extname(rel).toLowerCase()];
        if (!kind) continue;
        const abs = path.join(s.dir, rel);
        let [w, h] = s.size || [1600, 900];
        if (kind === 'image') [w, h] = imageSize(abs) || [w, h];
        else if (kind === 'video' && !/\.webm$/i.test(rel)) [w, h] = videoSize(abs) || [w, h];
        own.push({
          id: `file-${s.id}-${slug(rel)}`,
          page: s.page,
          title: [s.label, ...(title(rel) || (kind === 'html' ? 'page' : '')).split(', ').filter((p) => p.toLowerCase() !== String(s.label).toLowerCase())].filter(Boolean).join(', ') || rel,
          file: { source: s.id, path: rel, kind, url: `studio-file://${s.id}/${rel.split('/').map(encodeURIComponent).join('/')}`, mtime: fs.statSync(abs).mtimeMs },
          w,
          h,
          scenario: 'live',
          view: { route: 'file' },
        });
      }
    }
    const pages = own.filter((f) => f.file.kind === 'html');
    if (pages.length === 1 && own.some((f) => f.file.kind === 'video')) {
      pages[0].file.renders = own.filter((f) => f.file.kind === 'video').map((f) => ({ path: f.file.path, url: f.file.url, title: title(f.file.path) || f.file.path }));
      frames.push(...own.filter((f) => f.file.kind !== 'video'));
    } else frames.push(...own);
  }
  return frames;
}

// sound files a composition can use: its own folder first, then sound folders next to it (audio,
// sfx, sounds, music in the folder above, or a source's "sounds": [dirs]). a pick from outside gets
// copied into the composition's assets, the render only reaches its own folder
const SOUND = /\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i;
const LIBRARY_DIRS = new Set(['audio', 'sfx', 'sounds', 'music']);
const listed = new Set();
function soundsIn(dir, max) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 5 || out.length >= max) return;
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of list) {
      if (SKIP.has(e.name) || e.name.startsWith('.')) continue;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs, depth + 1);
      else if (SOUND.test(e.name) && out.length < max) out.push(abs);
    }
  };
  walk(dir, 0);
  return out;
}
function sounds(sources, url) {
  const u = new URL(url);
  const s = sources.find((x) => x.id === u.host);
  if (!s) return [];
  const root = path.resolve(s.dir);
  const up = path.dirname(root);
  const libs = (s.sounds || []).map((d) => path.resolve(root, d));
  try {
    for (const e of fs.readdirSync(up, { withFileTypes: true })) if (e.isDirectory() && LIBRARY_DIRS.has(e.name.toLowerCase())) libs.push(path.join(up, e.name));
  } catch (_) {}
  const out = [];
  for (const abs of soundsIn(root, 800)) out.push({ abs, path: path.relative(root, abs).split(path.sep).join('/'), library: false });
  for (const lib of libs) for (const abs of soundsIn(lib, 800)) out.push({ abs, path: `${path.basename(lib)}/${path.relative(lib, abs).split(path.sep).join('/')}`, library: true });
  for (const x of out) {
    listed.add(x.abs);
    x.url = `studio://sound/${encodeURIComponent(x.abs)}`;
    x.size = fs.statSync(x.abs).size;
  }
  return out;
}
const soundFile = (abs) => (listed.has(abs) ? abs : null);
// online picks and kenney packs live in local/sounds, outside every source
const allowSound = (abs) => listed.add(abs);

// the src a page uses for a listed sound, copied into its assets/sfx or assets/music when it lives
// outside the composition folder
function useSound(sources, pageUrl, abs) {
  if (!listed.has(abs)) throw new Error('that sound is not in the list');
  const page = resolve(sources, pageUrl);
  if (!page) throw new Error(`${pageUrl} is not in a folder from local/sources.json`);
  const s = sources.find((x) => x.id === new URL(pageUrl).host);
  const root = path.resolve(s.dir);
  let file = abs;
  if (!abs.startsWith(root + path.sep)) {
    const kind = /[\\/]music[\\/]/i.test(abs) ? 'music' : 'sfx';
    const dir = path.join(path.dirname(page), 'assets', kind);
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, path.basename(abs));
    if (!fs.existsSync(file)) fs.copyFileSync(abs, file);
    listed.add(file);
  }
  const src = path.relative(path.dirname(page), file).split(path.sep).join('/');
  // downloads carry their credit next to them, the page keeps every one in assets/credits.json
  const credit = readCredit(`${abs}.json`);
  if (credit) {
    const at = path.join(path.dirname(page), 'assets', 'credits.json');
    const all = readCredit(at) || {};
    all[src] = credit;
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, JSON.stringify(all, null, 2) + '\n');
  }
  return { src };
}
function readCredit(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}
// the credit for a src the page uses, from the assets/credits.json next to it
function credit(sources, pageUrl, src) {
  const page = resolve(sources, pageUrl);
  const all = page && readCredit(path.join(path.dirname(page), 'assets', 'credits.json'));
  if (!all) return null;
  // the editor knows media by its resolved studio-file url
  const abs = /^[a-z-]+:/i.test(src) ? resolve(sources, src) : null;
  const rel = abs ? path.relative(path.dirname(page), abs).split(path.sep).join('/') : src;
  return all[rel] || null;
}

// the file behind a studio-file url, only inside a listed folder
function resolve(sources, url) {
  const u = new URL(url);
  const s = sources.find((x) => x.id === u.host);
  if (!s) return null;
  const root = path.resolve(s.dir);
  const abs = path.resolve(root, decodeURIComponent(u.pathname).replace(/^\/+/, ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

module.exports = { readSources, framesFor, resolve, sounds, soundFile, allowSound, useSound, credit, KINDS };
