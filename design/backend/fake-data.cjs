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

function makeData({ cow, overlayDir, getSettings, invoke }) {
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

  const sidecar = (meta, file, k) => path.join(meta, `${libraryFs.metadataSafeName(file)}.${k}`);
  const readJson = (p) => {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (_) {
      return null;
    }
  };
  // edit reads games and people, each walks the library (about 300 ms), once is enough
  let recent = null;
  const newest = async (limit) => {
    if (!recent || recent.limit !== limit || Date.now() - recent.at > 3000) recent = { limit, at: Date.now(), files: (await clips({ limit })).map((c) => c.file) };
    return recent.files;
  };

  // what the editor shows for one clip, straight from its sidecars
  async function info({ file } = {}) {
    const { meta } = await where();
    if (!file) throw new Error('info needs a clip file');
    const read1 = (k) => {
      try {
        return fs.readFileSync(sidecar(meta, file, k), 'utf8');
      } catch (_) {
        return null;
      }
    };
    const gi = readJson(sidecar(meta, file, 'gameinfo')) || {};
    const tags = readJson(sidecar(meta, file, 'tags'));
    const d = gi.discord && Array.isArray(gi.discord.participants) ? gi.discord : null;
    return {
      file,
      name: read1('customname') ?? path.basename(file, path.extname(file)),
      date: read1('date'),
      favorite: read1('favorite') != null,
      tags: Array.isArray(tags) ? tags : [],
      game: gi.game && gi.game.id ? { id: gi.game.id, name: gi.game.name } : null,
      people: d ? d.participants.filter((p) => p && p.id && !p.bot).map((p) => p.id) : [],
      channel: d ? d.channel_name ?? null : null,
    };
  }

  // games of the newest clips, with one clip to copy the game block and icon from
  async function games({ limit = 600 } = {}) {
    const { meta } = await where();
    const byId = new Map();
    for (const file of await newest(limit)) {
      const gi = readJson(sidecar(meta, file, 'gameinfo'));
      if (!gi || !gi.game || !gi.game.id || !gi.game.name) continue;
      const g = byId.get(gi.game.id) || { id: gi.game.id, name: gi.game.name, count: 0, from: file };
      g.count++;
      byId.set(g.id, g);
    }
    return [...byId.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  // everyone seen in a call on the newest clips, plus the made up friends of this scenario
  async function people({ limit = 600 } = {}) {
    const { meta } = await where();
    const byId = new Map();
    for (const file of await newest(limit)) {
      const gi = readJson(sidecar(meta, file, 'gameinfo'));
      const list = gi && gi.discord && Array.isArray(gi.discord.participants) ? gi.discord.participants : [];
      for (const p of list) {
        if (!p || !p.id || p.bot) continue;
        const had = byId.get(p.id);
        if (had) had.count++;
        else byId.set(p.id, { ...p, count: 1 });
      }
    }
    for (const p of madeUp()) if (!byId.has(p.id)) byId.set(p.id, { ...p, count: 0 });
    return [...byId.values()].sort((a, b) => b.count - a.count);
  }

  const madePath = path.join(overlayDir, 'people.json');
  const madeUp = () => readJson(madePath) || [];
  function friend({ name } = {}) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('a made up friend needs a name');
    const p = { id: `studio-${crypto.randomBytes(4).toString('hex')}`, username: clean.toLowerCase().replace(/\s+/g, '_'), global_name: clean, nick: null, bot: false, avatar_url: null };
    fs.mkdirSync(overlayDir, { recursive: true });
    fs.writeFileSync(madePath, JSON.stringify([...madeUp(), p], null, 1));
    return p;
  }

  // the library hides a clip with a tag that is not in the tag list or not ticked in the tag
  // filter, the app adds a new tag to both when you type it (useLibraryFilter addGlobalTag)
  async function knowTags(list) {
    if (!list.length) return;
    const known = (await invoke('load-global-tags')) || [];
    const more = list.filter((t) => !known.includes(t));
    if (more.length) await invoke('save-global-tags', [...known, ...more]);
    const prefs = await invoke('get-tag-preferences');
    if (Array.isArray(prefs)) {
      const off = list.filter((t) => !prefs.includes(t));
      if (off.length) await invoke('save-tag-preferences', [...prefs, ...off]);
    }
  }

  // writes only what was passed. game and people go into .gameinfo the way the recorder writes it
  async function edit({ file, name, date, favorite, tags, game, people: ids, channel } = {}) {
    const { loc, meta } = await where();
    if (!file) throw new Error('edit needs a clip file');
    if (!fs.existsSync(path.join(loc, file))) throw new Error(`no clip ${file} in this scenario`);
    fs.mkdirSync(meta, { recursive: true });
    if (typeof name === 'string') fs.writeFileSync(sidecar(meta, file, 'customname'), name);
    if (date) {
      const when = new Date(date);
      if (isNaN(when.getTime())) throw new Error(`bad date: ${date}`);
      fs.writeFileSync(sidecar(meta, file, 'date'), when.toISOString());
    }
    if (typeof favorite === 'boolean') {
      const p = sidecar(meta, file, 'favorite');
      if (favorite) fs.writeFileSync(p, '');
      else if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (Array.isArray(tags)) {
      const list = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
      fs.writeFileSync(sidecar(meta, file, 'tags'), JSON.stringify(list));
      await knowTags(list);
    }
    if (game !== undefined || ids !== undefined || channel !== undefined) {
      const gp = sidecar(meta, file, 'gameinfo');
      const gi = readJson(gp) || {};
      if (game === null) {
        delete gi.game;
        delete gi.icon_file;
      } else if (game) {
        const g = (await games()).find((x) => x.id === game);
        if (!g) throw new Error(`no clip has the game ${game}`);
        const src = readJson(sidecar(meta, g.from, 'gameinfo')) || {};
        gi.game = src.game;
        if (src.icon_file) gi.icon_file = src.icon_file;
        else delete gi.icon_file;
      }
      if (ids !== undefined || channel !== undefined) {
        const d = gi.discord && Array.isArray(gi.discord.participants) ? gi.discord : { channel_id: null, channel_name: null, guild_id: null, participants: [] };
        if (Array.isArray(ids)) {
          const known = new Map((await people()).map((p) => [p.id, p]));
          const kept = d.participants.filter((p) => p && p.bot);
          const list = ids.map((id) => known.get(id)).filter(Boolean).map(({ count, ...p }) => p);
          d.participants = [...list, ...kept];
        }
        if (channel !== undefined) d.channel_name = channel || null;
        if (d.participants.length) gi.discord = d;
        else delete gi.discord;
      }
      fs.writeFileSync(gp, JSON.stringify(gi, null, 2));
    }
    return info({ file });
  }

  return {
    list: async () => read(),
    info,
    edit,
    games,
    people,
    friend,
    clips,
    add,
    remove,
    generate,
  };
}

module.exports = { makeData };
