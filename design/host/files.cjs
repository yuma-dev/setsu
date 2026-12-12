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

// one frame per matching file, in include order then by name
function framesFor(sources) {
  const frames = [];
  for (const s of sources) {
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
        frames.push({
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
  }
  return frames;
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

module.exports = { readSources, framesFor, resolve, KINDS };
