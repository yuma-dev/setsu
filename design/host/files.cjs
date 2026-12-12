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

function walk(dir, rel = '', out = [], depth = 0) {
  if (depth > 4) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) walk(dir, r, out, depth + 1);
    } else out.push(r);
  }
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

const slug = (s) => s.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function title(rel) {
  const base = path.basename(rel).replace(/\.[a-z0-9]+$/i, '').replace(/^\d+[-_ ]/, '').replace(/[-_]+/g, ' ');
  const folder = path.dirname(rel);
  return folder && folder !== '.' ? `${folder.split('/').pop()}, ${base}` : base;
}

// one frame per matching file, in include order then by name
function framesFor(sources) {
  const frames = [];
  for (const s of sources) {
    const files = walk(s.dir);
    const seen = new Set();
    const skip = (s.exclude || []).map(toRe);
    for (const glob of s.include || ['*.html']) {
      const re = toRe(glob);
      for (const rel of files.filter((f) => re.test(f)).sort()) {
        if (seen.has(rel) || skip.some((re) => re.test(rel))) continue;
        seen.add(rel);
        const kind = KINDS[path.extname(rel).toLowerCase()];
        if (!kind) continue;
        const abs = path.join(s.dir, rel);
        let [w, h] = s.size || [1600, 900];
        if (kind === 'image') [w, h] = imageSize(abs) || [w, h];
        frames.push({
          id: `file-${s.id}-${slug(rel)}`,
          page: s.page,
          title: s.label ? `${s.label}, ${title(rel)}` : title(rel),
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
