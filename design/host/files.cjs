'use strict';
// mockups, promos and release notes that are not the app: html, videos and images from folders
// listed in local/sources.json, served read only under studio-file://<source>/<path>. the folders
// are the user's own (agents/, other projects), so the list is local and not in the repo
//
// local/sources.json: [{ id, page, dir, label, include: ["*.html", "renders/*.mp4"], exclude, size: [w, h], notes, doc }]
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

// every mockup and promo keeps its own doc (feedback, style, what to keep), DESIGN.md in its folder
// unless the source says "doc". folders shared by several sources (export-out) need the field
function docFor(s) {
  const abs = path.resolve(s.dir, s.doc || 'DESIGN.md');
  return { path: abs.split(path.sep).join('/'), exists: fs.existsSync(abs) };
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

// a file's title without the source label, which its box already shows
const restOf = (s) => (rel, kind) => (title(rel) || (kind === 'html' ? 'page' : '')).split(', ').filter((p) => p && p.toLowerCase() !== String(s.label).toLowerCase());

// one frame per matching file, in include order then by name. a folder with one html page and
// videos is a composition and its renders, the videos ride along on the page's frame and show in
// the motion editor next to it
function framesFor(sources) {
  const frames = [];
  for (const s of sources) {
    const own = [];
    const seen = new Set();
    const doc = docFor(s);
    const rest = restOf(s);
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
        // a page's still shows its nested compositions too, an edit to one of them makes it old
        let mtime = fs.statSync(abs).mtimeMs;
        if (kind === 'html') {
          try {
            const text = fs.readFileSync(abs, 'utf8');
            // a composition says its own size on its root, so one folder can hold 9:16 and 16:9 pages
            const dim = text.match(/data-width="(\d+)"\s+data-height="(\d+)"/);
            if (dim) [w, h] = [Number(dim[1]), Number(dim[2])];
            for (const m of text.matchAll(/data-composition-src="([^"]+)"/g)) {
              const dep = path.resolve(path.dirname(abs), m[1]);
              if (fs.existsSync(dep)) mtime = Math.max(mtime, fs.statSync(dep).mtimeMs);
            }
          } catch (_) {}
        }
        own.push({
          id: `file-${s.id}-${slug(rel)}`,
          page: s.page,
          title: [s.family, s.label, ...rest(rel, kind)].filter(Boolean).join(', ') || rel,
          short: rest(rel, kind).join(', ') || rel,
          file: { source: s.id, path: rel, kind, url: `studio-file://${s.id}/${rel.split('/').map(encodeURIComponent).join('/')}`, mtime, doc },
          w,
          h,
          scenario: 'live',
          view: { route: 'file' },
        });
      }
    }
    const pages = own.filter((f) => f.file.kind === 'html');
    let shown = own;
    if (pages.length === 1 && own.some((f) => f.file.kind === 'video')) {
      pages[0].file.renders = own.filter((f) => f.file.kind === 'video').map((f) => ({ path: f.file.path, url: f.file.url, title: title(f.file.path) || f.file.path }));
      shown = own.filter((f) => f.file.kind !== 'video');
    }
    frames.push(...boxed(s, shown));
  }
  return frames;
}

// every source is a titled box on its page with an optional "note" (what the piece is for, what is
// open). its "groups" ([{ title, include, note, dropped }]) split it into boxes inside, in their
// order, a file no group takes sits after them. sources sharing a "family" are one box, each of
// them a group in it, the family's note is "familyNote" on any of them. "items" on a source or a
// group ({ path: title or { title, note } }) name the alternatives, the note shows under the frame
function boxed(s, list) {
  const groups = (Array.isArray(s.groups) ? s.groups : []).filter((g) => g && g.title);
  const fam = s.family ? String(s.family) : '';
  const box = fam
    ? { key: `family:${fam}`, title: fam, ...(s.familyNote ? { note: String(s.familyNote) } : {}) }
    : { key: s.id, title: s.label || s.id, ...(s.note ? { note: String(s.note) } : {}) };
  const at = (f) => groups.findIndex((g) => (g.include || []).some((glob) => toRe(glob).test(f.file ? f.file.path : '')));
  const groupFor = (g) => {
    if (g < 0) return fam ? { key: s.id, title: s.label || s.id, note: s.note, dropped: s.dropped } : null;
    const x = groups[g];
    return { key: `${s.id}/${g}`, title: fam ? `${s.label || s.id}, ${x.title}` : x.title, note: x.note, dropped: x.dropped || (fam && s.dropped) };
  };
  const itemsOf = (g) => ({ ...(s.items || {}), ...((g >= 0 && groups[g].items) || {}) });
  // named items first in the order they are written, then the rest by name
  const rank = (f, g) => {
    const k = Object.keys(itemsOf(g)).indexOf(f.file ? f.file.path : '');
    return k < 0 ? Infinity : k;
  };
  const order = list.map((f, i) => ({ f, i, g: at(f) }));
  order.sort((a, b) => (a.g < 0 ? groups.length : a.g) - (b.g < 0 ? groups.length : b.g) || rank(a.f, a.g) - rank(b.f, b.g) || a.i - b.i);
  return order.map(({ f, g }) => {
    const grp = groupFor(g);
    const items = itemsOf(g);
    const it = f.file ? items[f.file.path] : null;
    const name = typeof it === 'string' ? it : it && it.title;
    const caption = it && typeof it === 'object' && it.note;
    return Object.assign(f, {
      box,
      ...(grp ? { group: Object.fromEntries(Object.entries(grp).filter(([, v]) => v)) } : {}),
      ...(name ? { short: String(name) } : {}),
      ...(caption ? { caption: String(caption) } : {}),
    });
  });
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

// the folder whose assets/ a page uses: the nearest one up to the source root that has assets/, so
// a nested composition in compositions/ shares the piece's assets instead of growing its own
function assetBase(sources, pageUrl, page) {
  const s = sources.find((x) => x.id === new URL(pageUrl).host);
  const root = s ? path.resolve(s.dir) : path.dirname(page);
  for (let d = path.dirname(page); d.startsWith(root); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'assets'))) return d;
    if (d === root || path.dirname(d) === d) break;
  }
  return path.dirname(page);
}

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
    const dir = path.join(assetBase(sources, pageUrl, page), 'assets', kind);
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, path.basename(abs));
    if (!fs.existsSync(file)) fs.copyFileSync(abs, file);
    listed.add(file);
  }
  const src = path.relative(path.dirname(page), file).split(path.sep).join('/');
  // downloads carry their credit next to them, the piece keeps every one in assets/credits.json,
  // keyed by the path from the folder that holds assets/
  const credit = readCredit(`${abs}.json`);
  if (credit) {
    const base = assetBase(sources, pageUrl, page);
    const at = path.join(base, 'assets', 'credits.json');
    const all = readCredit(at) || {};
    all[path.relative(base, file).split(path.sep).join('/')] = credit;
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
// the credit for a src the page uses, from the piece's assets/credits.json
function credit(sources, pageUrl, src) {
  const page = resolve(sources, pageUrl);
  if (!page) return null;
  const base = assetBase(sources, pageUrl, page);
  const all = readCredit(path.join(base, 'assets', 'credits.json'));
  if (!all) return null;
  // the editor knows media by its resolved studio-file url
  const abs = /^[a-z-]+:/i.test(src) ? resolve(sources, src) : path.resolve(path.dirname(page), src);
  return (abs && all[path.relative(base, abs).split(path.sep).join('/')]) || null;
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

module.exports = { readSources, framesFor, boxed, resolve, sounds, soundFile, allowSound, useSound, credit, KINDS };
