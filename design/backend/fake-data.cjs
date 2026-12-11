'use strict';
// fake clips for one scenario. a fake clip is an alias to a real video (clips are GBs, nothing is
// copied) with its own sidecars, all in the overlay. fakes.json sits in the overlay dir, which is
// scratch, so the list survives restarts and goes away with a reset.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REPO = path.resolve(__dirname, '..', '..');
const libraryFs = require(path.join(REPO, 'main', 'library-fs.js'));

// copied from the source clip so the fake keeps its game and tags
const KEEP = ['gameinfo', 'tags'];
const FILLER = ['clutch', 'ace', 'final circle', 'that one round', 'with the boys', 'ranked', 'overtime', 'no way', 'last second', 'comeback'];

function makeData({ cow, overlayDir, getSettings }) {
  const listPath = path.join(overlayDir, 'fakes.json');
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(listPath, 'utf8'));
    } catch (_) {
      return [];
    }
  };
  const write = (list) => {
    fs.mkdirSync(overlayDir, { recursive: true });
    fs.writeFileSync(listPath, JSON.stringify(list, null, 1));
  };

  async function where() {
    const s = await getSettings();
    if (!s || !s.clipLocation) throw new Error('no clip location in settings');
    return { loc: s.clipLocation, meta: path.join(s.clipLocation, '.clip_metadata') };
  }

  async function clips({ limit = 300 } = {}) {
    const { loc } = await where();
    const fakes = new Set(read().map((f) => f.file.toLowerCase()));
    const scan = await libraryFs.scanLibrary({ clipLocation: loc, thumbnailCacheDir: os.tmpdir() });
    return scan.clips
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((c) => ({ file: c.originalName, name: c.customName, createdAt: c.createdAt, fake: fakes.has(c.originalName.toLowerCase()), favorite: c.isFavorite }));
  }

  async function add({ source, name, date, favorite = false, metaFrom } = {}) {
    const { loc, meta } = await where();
    if (!source) throw new Error('add needs a source clip or video path');
    const srcAbs = path.isAbsolute(source) ? source : path.join(loc, source);
    const ext = path.extname(srcAbs).toLowerCase();
    if (!libraryFs.VIDEO_EXTENSIONS.has(ext)) throw new Error(`the library only lists ${[...libraryFs.VIDEO_EXTENSIONS].join(' ')}, not ${ext || 'files without an extension'}`);
    // a fake of a fake points at the same real file
    const real = cow.resolveRead(srcAbs);
    if (!fs.existsSync(real)) throw new Error(`no such video: ${source}`);
    const file = `studio ${crypto.randomBytes(3).toString('hex')}${ext}`;
    cow.alias(path.join(loc, file), real);

    fs.mkdirSync(meta, { recursive: true });
    const safe = libraryFs.metadataSafeName(file);
    const from = metaFrom || (path.isAbsolute(source) ? null : source);
    if (from) {
      for (const k of KEEP) {
        const p = path.join(meta, `${libraryFs.metadataSafeName(from)}.${k}`);
        if (fs.existsSync(p)) fs.writeFileSync(path.join(meta, `${safe}.${k}`), fs.readFileSync(p));
      }
    }
    const when = date ? new Date(date) : new Date();
    if (isNaN(when.getTime())) throw new Error(`bad date: ${date}`);
    const title = name || path.basename(srcAbs, ext);
    fs.writeFileSync(path.join(meta, `${safe}.customname`), title);
    fs.writeFileSync(path.join(meta, `${safe}.date`), when.toISOString());
    if (favorite) fs.writeFileSync(path.join(meta, `${safe}.favorite`), '');

    const entry = { file, source: real, name: title, date: when.toISOString(), favorite: Boolean(favorite), at: Date.now() };
    write([...read(), entry]);
    return entry;
  }

  async function remove({ file } = {}) {
    const { loc, meta } = await where();
    const list = read();
    if (!list.some((f) => f.file === file)) throw new Error(`${file} is not a fake clip`);
    const safe = libraryFs.metadataSafeName(file);
    for (const k of [...KEEP, 'customname', 'date', 'favorite', 'trim', 'speed', 'volume', 'trackstate']) {
      const p = path.join(meta, `${safe}.${k}`);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    const abs = path.join(loc, file);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
    write(list.filter((f) => f.file !== file));
    return { removed: file };
  }

  // count fake clips from random recent real ones, dated over the last spanHours.
  // longNames stretches the names to see how cards and lists cut them
  async function generate({ count = 6, spanHours = 3, longNames = false, favorite = false } = {}) {
    const pool = (await clips({ limit: 400 })).filter((c) => !c.fake);
    if (!pool.length) throw new Error('no real clips to make fakes from');
    const made = [];
    const n = Math.min(Math.max(1, Number(count) || 1), 100);
    for (let i = 0; i < n; i++) {
      const src = pool[Math.floor(Math.random() * pool.length)];
      const words = FILLER[Math.floor(Math.random() * FILLER.length)];
      let name = `${src.name.replace(/\s+\d[\d.\s]*$/, '')} ${words}`;
      if (longNames) while (name.length < 110) name += ` ${FILLER[Math.floor(Math.random() * FILLER.length)]}`;
      const date = new Date(Date.now() - Math.random() * spanHours * 3600e3);
      made.push(await add({ source: src.file, name, date: date.toISOString(), favorite }));
    }
    return made;
  }

  return {
    list: async () => read(),
    clips,
    add,
    remove,
    generate,
  };
}

module.exports = { makeData };
