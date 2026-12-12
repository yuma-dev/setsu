// online sounds for the motion editor. freesound direct (key from local/freesound.json or
// FREESOUND_CLIENT_ID / FREESOUND_CLIENT_SECRET), openverse without a key (100/min, 1000/day per ip)
// and kenney packs mirrored on opengameart. only cc0 and cc-by, promos are commercial use.
// every source answers in parallel and the merged list gets ranked here, so the editor shows one list
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const FS_API = 'https://freesound.org/apiv2';
const OV_API = 'https://api.openverse.org/v1';
const FS_FIELDS = 'id,name,username,license,duration,previews,images,num_downloads,avg_rating,num_ratings,tags,type,filesize';
const PLAYABLE = new Set(['wav', 'flac', 'mp3', 'ogg', 'm4a', 'opus', 'oga', 'mp32']);

// kenney.nl hands out a signed link per click, opengameart keeps plain zips of the same packs
const KENNEY = [
  { id: 'interface', title: 'Interface Sounds', zip: 'kenney_interfaceSounds.zip', tags: 'ui interface click button tap select confirm error back toggle switch scroll drop open close' },
  { id: 'ui', title: 'UI Audio', zip: 'UI_SFX_Set.zip', tags: 'ui click switch rollover button tap mouse' },
  { id: 'digital', title: 'Digital Audio', zip: 'Digital_SFX_Set.zip', tags: 'digital laser phaser zap power up down space retro synth beep' },
  { id: 'scifi', title: 'Sci-fi Sounds', zip: 'sci-fi_sounds.zip', tags: 'scifi sci fi laser engine computer force field explosion spaceship' },
  { id: 'rpg', title: 'RPG Audio', zip: 'RPGsounds_Kenney.zip', tags: 'rpg cloth footstep door metal coin book chop knife leather drawer' },
  { id: 'casino', title: 'Casino Audio', zip: 'kenney_casino-audio.zip', tags: 'casino card chip dice coin shuffle slide' },
  { id: 'jingles', title: 'Music Jingles', zip: 'jingleSounds_Kenney.zip', tags: 'jingle music win lose success fanfare short' },
];
const OGA_FILES = 'https://opengameart.org/sites/default/files/';

// words people type for promo sounds next to the words sound designers file them under
const SYN_GROUPS = [
  ['whoosh', 'swoosh', 'swish', 'woosh', 'swoop', 'swipe', 'transition', 'pass', 'by'],
  ['impact', 'hit', 'thud', 'slam', 'punch', 'bang', 'smash', 'boom', 'knock'],
  ['boom', 'explosion', 'blast', 'sub', 'bass', 'drop'],
  ['click', 'tap', 'button', 'select', 'mouse', 'tick'],
  ['pop', 'bubble', 'pluck', 'blip', 'bloop'],
  ['riser', 'rise', 'build', 'buildup', 'uplifter', 'sweep', 'tension', 'swell'],
  ['ding', 'chime', 'bell', 'notification', 'alert', 'ping'],
  ['success', 'win', 'complete', 'achievement', 'positive', 'confirm', 'correct', 'level', 'up'],
  ['error', 'fail', 'wrong', 'negative', 'buzzer', 'deny', 'lose'],
  ['glitch', 'digital', 'distortion', 'static', 'bitcrush', 'noise', 'interference'],
  ['typing', 'keyboard', 'typewriter', 'keys', 'type'],
  ['cash', 'coin', 'money', 'register', 'kaching', 'cha'],
  ['camera', 'shutter', 'snap', 'photo'],
  ['scratch', 'record', 'vinyl', 'rewind'],
  ['laugh', 'crowd', 'cheer', 'applause', 'clap'],
  ['beat', 'loop', 'drum', 'groove', 'rhythm'],
  ['chill', 'lofi', 'relax', 'ambient', 'calm'],
  ['upbeat', 'happy', 'energetic', 'fun', 'positive'],
  ['epic', 'cinematic', 'trailer', 'dramatic', 'orchestral'],
];
const SYN = new Map();
for (const g of SYN_GROUPS) for (const w of g) SYN.set(w, new Set([...(SYN.get(w) || []), ...g.filter((x) => x !== w)]));

const STOP = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'sound', 'sounds', 'sfx', 'effect', 'effects', 'fx', 'wav', 'mp3', 'ogg', 'with', 'for', 'in', 'on']);
const stem = (w) => (w.length > 4 && w.endsWith('es') && !w.endsWith('ses') ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const words = (s) =>
  String(s || '')
    .replace(/\.(wav|mp3|ogg|flac|aif+|m4a)$/i, '')
    // kenney names files bookClose and jingles_HIT00
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w))
    .map(stem);

// the version matters for the credit line, older freesound uploads are cc by 3.0
const licenseName = (license, url, version) => (license === 'cc0' ? 'CC0' : `CC BY ${version || (/\/by\/(\d\.\d)/.exec(String(url)) || [, '4.0'])[1]}`);
function licenseOf(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('publicdomain/zero') || u === 'cc0') return 'cc0';
  if (/\/licenses\/by\/|^by$/.test(u)) return 'by';
  return null;
}

function makeSoundSearch({ local, allow, BrowserWindow }) {
  const ROOT = path.join(local, 'sounds');
  const TOKEN_PATH = path.join(local, 'freesound-token.json');
  const HISTORY_PATH = path.join(local, 'sound-history.json');
  const cache = new Map();
  const seen = new Map();
  const readJson = (p, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (_) {
      return fallback;
    }
  };
  const history = readJson(HISTORY_PATH, {});

  const creds = () => {
    const f = readJson(path.join(local, 'freesound.json'), {});
    const clientId = process.env.FREESOUND_CLIENT_ID || f.clientId;
    const clientSecret = process.env.FREESOUND_CLIENT_SECRET || f.clientSecret;
    return clientSecret ? { clientId, clientSecret, callback: f.callback || 'https://freesound.org/home/app_permissions/permission_granted/' } : null;
  };

  async function getJson(url, opts = {}) {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 8000) });
    if (res.status === 429) throw new Error('rate limited, try again in a minute');
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.json();
  }

  // freesound
  function fsItem(r) {
    const license = licenseOf(r.license);
    if (!license) return null;
    return {
      id: `fs:${r.id}`,
      fsid: r.id,
      source: 'freesound',
      title: String(r.name).replace(/\.(wav|mp3|ogg|flac|aif+|m4a)$/i, ''),
      author: r.username,
      license,
      licenseName: licenseName(license, r.license),
      landing: `https://freesound.org/people/${encodeURIComponent(r.username)}/sounds/${r.id}/`,
      duration: r.duration,
      preview: r.previews && r.previews['preview-hq-mp3'],
      wave: r.images && r.images.waveform_m,
      downloads: r.num_downloads,
      rating: r.avg_rating,
      ratings: r.num_ratings,
      tags: (r.tags || []).map((t) => String(t).toLowerCase()),
      type: r.type,
      filesize: r.filesize,
    };
  }
  async function fsSearch(q, filter, sort, size) {
    const c = creds();
    const u = new URL(`${FS_API}/search/text/`);
    u.search = new URLSearchParams({ query: q, filter, sort, fields: FS_FIELDS, page_size: String(size), token: c.clientSecret }).toString();
    const j = await getJson(u);
    return (j.results || []).map(fsItem).filter(Boolean);
  }

  // openverse. its freesound copy ranks titles better than freesound's own score sort, so both count
  function ovItem(r) {
    const license = licenseOf(r.license);
    if (!license || !r.url) return null;
    if (r.category === 'pronunciation' || /^LL-Q\d+/.test(r.title || '')) return null;
    const type = String(r.filetype || '').toLowerCase();
    if (type && !PLAYABLE.has(type)) return null;
    const base = { license, licenseName: licenseName(license, r.license_url, r.license_version), title: r.title || 'untitled', author: r.creator || '', duration: (r.duration || 0) / 1000, preview: r.url, tags: (r.tags || []).map((t) => String(t.name).toLowerCase()).concat(r.genres || []), landing: r.foreign_landing_url };
    const fsid = r.source === 'freesound' && /\/sounds\/(\d+)/.exec(r.foreign_landing_url || '');
    if (fsid) {
      // cdn.freesound.org/previews/351/351256_2247456-hq.mp3 has its waveform at displays/351/351256_2247456_wave_bw_M.png
      const wave = /\/previews\/(\d+)\/(\d+_\d+)-hq\.mp3$/.exec(r.url);
      return { ...base, id: `fs:${fsid[1]}`, fsid: Number(fsid[1]), source: 'freesound', wave: wave ? `https://cdn.freesound.org/displays/${wave[1]}/${wave[2]}_wave_bw_M.png` : null };
    }
    return { ...base, id: `ov:${r.id}`, source: r.source === 'jamendo' ? 'jamendo' : 'wikimedia', wave: null };
  }
  // anonymous calls get a 401 past page_size 20
  async function ovSearch(q, source, license, page) {
    const u = new URL(`${OV_API}/audio/`);
    u.search = new URLSearchParams({ q, source, license, page_size: '20', page: String(page) }).toString();
    const j = await getJson(u, { headers: { 'User-Agent': 'setsu-design-studio' } });
    return (j.results || []).map(ovItem).filter(Boolean);
  }

  // kenney packs, downloaded once in the background the first time anyone searches
  const kenneyDir = path.join(ROOT, 'sfx', 'kenney');
  let kenneyBusy = null;
  let kenneyIndex = null;
  const kenneyHave = () => KENNEY.filter((p) => fs.existsSync(path.join(kenneyDir, p.id, '.done')));
  function unzip(zip, dir) {
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    return new Promise((ok, fail) => execFile(tar, ['-xf', zip, '-C', dir], (e) => (e ? fail(e) : ok())));
  }
  function kenneyFetch() {
    if (kenneyBusy || kenneyHave().length === KENNEY.length) return kenneyBusy;
    kenneyBusy = (async () => {
      for (const p of KENNEY) {
        const dir = path.join(kenneyDir, p.id);
        if (fs.existsSync(path.join(dir, '.done'))) continue;
        try {
          const res = await fetch(OGA_FILES + p.zip, { signal: AbortSignal.timeout(180000) });
          if (!res.ok) throw new Error(`${res.status}`);
          fs.mkdirSync(dir, { recursive: true });
          const zip = path.join(kenneyDir, p.zip);
          fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
          await unzip(zip, dir);
          fs.rmSync(zip, { force: true });
          fs.writeFileSync(path.join(dir, '.done'), '');
          kenneyIndex = null;
        } catch (e) {
          console.warn(`[sounds] kenney ${p.id}: ${e.message}`);
        }
      }
    })().finally(() => {
      kenneyBusy = null;
    });
    return kenneyBusy;
  }
  function kenneyList() {
    if (kenneyIndex) return kenneyIndex;
    const out = [];
    const best = { ogg: 3, mp3: 2, wav: 1 };
    for (const p of kenneyHave()) {
      // some packs ship the same set as ogg and wav, keep one file per name
      const byName = new Map();
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const abs = path.join(d, e.name);
          const m = /^(.*)\.(ogg|mp3|wav)$/i.exec(e.name);
          if (e.isDirectory()) walk(abs);
          else if (m) {
            const had = byName.get(m[1].toLowerCase());
            if (!had || best[m[2].toLowerCase()] > had.rank) byName.set(m[1].toLowerCase(), { abs, pack: p, name: m[1], rank: best[m[2].toLowerCase()] });
          }
        }
      };
      walk(path.join(kenneyDir, p.id));
      out.push(...byName.values());
    }
    kenneyIndex = out;
    return out;
  }
  function kenneySearch(terms) {
    const out = [];
    for (const k of kenneyList()) {
      const own = words(k.name);
      const packTags = k.pack.tags.split(' ');
      const hit = terms.filter((t) => own.includes(t) || packTags.includes(t) || [...(SYN.get(t) || [])].some((s) => own.includes(s))).length;
      if (!hit) continue;
      allow(k.abs);
      const pretty = k.name
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .toLowerCase();
      out.push({ id: `kn:${k.pack.id}/${path.relative(path.join(kenneyDir, k.pack.id), k.abs).split(path.sep).join('/')}`, source: 'kenney', title: pretty, author: `Kenney, ${k.pack.title}`, license: 'cc0', landing: 'https://kenney.nl/assets', duration: null, preview: `studio://sound/${encodeURIComponent(k.abs)}`, wave: null, tags: [...packTags], abs: k.abs, hit });
    }
    return out.sort((a, b) => b.hit - a.hit || a.title.localeCompare(b.title, undefined, { numeric: true })).slice(0, 40);
  }

  function rank(lists, terms, kind) {
    const all = new Map();
    lists.forEach((list) =>
      list.forEach((it, i) => {
        const had = all.get(it.id);
        if (!had) all.set(it.id, { ...it, rrf: 1 / (15 + i) });
        else {
          // the direct freesound answer has downloads and ratings, openverse's copy does not
          for (const [k, v] of Object.entries(it)) if (had[k] == null && v != null) had[k] = v;
          had.rrf += 1 / (15 + i);
        }
      }),
    );
    const items = [...all.values()];
    const maxRrf = Math.max(...items.map((x) => x.rrf), 1e-6);
    for (const it of items) {
      const title = words(it.title);
      const tags = new Set((it.tags || []).flatMap(words));
      let text = 0;
      for (const t of terms) {
        const syn = SYN.get(t) || new Set();
        if (title.includes(t)) text += 1;
        else if (tags.has(t)) text += 0.6;
        else if (t.length >= 3 && title.some((w) => w.startsWith(t))) text += 0.5;
        else if (title.some((w) => syn.has(w)) || [...tags].some((w) => syn.has(w))) text += 0.35;
      }
      text = terms.length ? text / terms.length : 0;
      if (!text) text = -0.5;
      const pop = it.downloads != null ? Math.min(1, Math.log10(1 + it.downloads) / 4.5) : it.source === 'kenney' ? 0.45 : 0.15;
      const rating = it.ratings ? Math.max(0, Math.min(1, ((it.rating * it.ratings + 3.5 * 4) / (it.ratings + 4) - 3) / 2)) : 0.25;
      const d = it.duration;
      const fit = d == null ? 0.7 : kind === 'music' ? (d < 20 ? 0.2 : d <= 300 ? 1 : d <= 600 ? 0.6 : 0.1) : d < 0.05 ? 0 : d <= 4 ? 1 : d <= 8 ? 0.6 : 0.2;
      const used = history[it.id] ? 0.3 : 0;
      it.score = 1.4 * text + 0.5 * (it.rrf / maxRrf) + 0.7 * pop + 0.25 * rating + 0.3 * fit + (it.license === 'cc0' ? 0.05 : 0) + used;
    }
    items.sort((a, b) => b.score - a.score);
    // packs upload twenty takes of one sound, two per author up top keeps the list worth scrolling
    const out = [];
    const later = [];
    const per = new Map();
    for (const it of items) {
      const n = per.get(it.author) || 0;
      per.set(it.author, n + 1);
      (n < 2 ? out : later).push(it);
    }
    return out.concat(later).slice(0, 80);
  }

  const shown = (it) => {
    seen.set(it.id, it);
    const { abs, rrf, hit, ...rest } = it;
    return { ...rest, score: Math.round(it.score * 100) / 100, used: Boolean(history[it.id]) };
  };

  async function search({ q, kind = 'sfx', license = 'by' }) {
    q = String(q || '').trim().slice(0, 120);
    const terms = words(q);
    if (!terms.length) return { results: [], errors: {} };
    if (kind === 'sfx') void kenneyFetch();
    const key = JSON.stringify([terms.join(' '), kind, license]);
    if (cache.has(key)) return cache.get(key);
    const lists = [];
    const errors = {};
    const run = (name, job) =>
      job().then(
        (r) => lists.push(r),
        (e) => {
          errors[name] = e.message;
        },
      );
    const music = kind === 'music';
    const lic = license === 'cc0' ? '"Creative Commons 0"' : '("Creative Commons 0" OR "Attribution")';
    const filter = `license:${lic} ${music ? 'duration:[15 TO 600]' : 'duration:[0 TO 15]'}`;
    const jobs = [];
    if (creds()) {
      jobs.push(run('freesound', () => fsSearch(q, filter, 'score', 60)));
      jobs.push(run('freesound', () => fsSearch(q, filter, 'downloads_desc', 30)));
    } else errors.freesound = 'no key in design/local/freesound.json';
    const ovLicense = license === 'cc0' ? 'cc0' : 'cc0,by';
    jobs.push(run('openverse', () => ovSearch(q, music ? 'jamendo,wikimedia_audio' : 'freesound', ovLicense, 1)));
    if (music) jobs.push(run('openverse', () => ovSearch(q, 'jamendo,wikimedia_audio', ovLicense, 2)));
    if (!music) lists.push(kenneySearch(terms));
    await Promise.all(jobs);
    const out = { results: rank(lists, terms, kind).map(shown), errors };
    if (!Object.keys(errors).length) cache.set(key, out);
    return out;
  }

  async function similar({ id, license = 'by' }) {
    const it = seen.get(id);
    if (!it || !it.fsid) throw new Error('only freesound sounds have similar ones');
    if (!creds()) throw new Error('no freesound key');
    const u = new URL(`${FS_API}/sounds/${it.fsid}/similar/`);
    u.search = new URLSearchParams({ fields: FS_FIELDS, page_size: '40', token: creds().clientSecret }).toString();
    const j = await getJson(u);
    const list = (j.results || []).map(fsItem).filter((x) => x && x.id !== id && (license !== 'cc0' || x.license === 'cc0'));
    list.forEach((x, i) => {
      x.score = 1 - i / 100;
    });
    return { results: list.map(shown), errors: {} };
  }

  // signing in to freesound unlocks the original files, the key alone only gets the 128k mp3 preview
  const token = () => readJson(TOKEN_PATH, null);
  async function exchange(params) {
    const c = creds();
    const body = new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, ...params });
    const j = await getJson(`${FS_API}/oauth2/access_token/`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const t = { access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in - 60) * 1000 };
    try {
      t.user = (await getJson(`${FS_API}/me/`, { headers: { Authorization: `Bearer ${t.access}` } })).username;
    } catch (_) {}
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(t));
    return t;
  }
  async function bearer() {
    const t = token();
    if (!t) return null;
    if (Date.now() < t.expires) return t.access;
    try {
      return (await exchange({ grant_type: 'refresh_token', refresh_token: t.refresh })).access;
    } catch (_) {
      fs.rmSync(TOKEN_PATH, { force: true });
      return null;
    }
  }
  function login(parent) {
    const c = creds();
    if (!c || !c.clientId) throw new Error('needs clientId and clientSecret in design/local/freesound.json');
    return new Promise((ok, fail) => {
      const w = new BrowserWindow({ parent, width: 560, height: 780, title: 'Sign in to Freesound', autoHideMenuBar: true, webPreferences: { partition: 'persist:freesound' } });
      let done = false;
      const check = (url) => {
        if (done || !url.startsWith(c.callback)) return;
        done = true;
        const code = new URL(url).searchParams.get('code');
        w.close();
        if (!code) return fail(new Error('freesound sign in was cancelled'));
        exchange({ grant_type: 'authorization_code', code }).then(() => ok(status()), fail);
      };
      w.webContents.on('will-redirect', (_e, url) => check(url));
      w.webContents.on('will-navigate', (_e, url) => check(url));
      w.webContents.on('did-navigate', (_e, url) => check(url));
      w.on('closed', () => {
        if (!done) fail(new Error('freesound sign in was closed'));
      });
      void w.loadURL(`${FS_API}/oauth2/authorize/?client_id=${encodeURIComponent(c.clientId)}&response_type=code&state=studio`);
    });
  }
  function logout() {
    fs.rmSync(TOKEN_PATH, { force: true });
    return status();
  }
  function status() {
    const t = token();
    return { freesound: { key: Boolean(creds()), signedIn: Boolean(t), user: (t && t.user) || null }, kenney: { have: kenneyHave().length, total: KENNEY.length, busy: Boolean(kenneyBusy) } };
  }

  // a picked result lands in local/sounds/<sfx|music>/<source>/ with its credit next to it, use then
  // copies it into the page's assets like any library sound
  const slug = (s) =>
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'sound';
  async function fetchSound({ id, kind = 'sfx' }) {
    const it = seen.get(id);
    if (!it) throw new Error('search again, that result is gone');
    let abs = it.abs;
    if (!abs) {
      const dir = path.join(ROOT, kind === 'music' ? 'music' : 'sfx', it.source);
      const tag = it.fsid ? `fs${it.fsid}` : id.replace(/^ov:/, '').slice(0, 8);
      const done = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.includes(`-${tag}.`) && !f.endsWith('.json'));
      if (done) abs = path.join(dir, done);
      else {
        let url = it.preview;
        let headers = {};
        let ext = (/\.([a-z0-9]{2,4})(?:$|\?)/i.exec(url || '') || [, 'mp3'])[1].toLowerCase();
        const auth = it.fsid && PLAYABLE.has(String(it.type)) && (it.filesize || 0) < 40e6 ? await bearer() : null;
        if (auth) {
          url = `${FS_API}/sounds/${it.fsid}/download/`;
          headers = { Authorization: `Bearer ${auth}` };
          ext = it.type;
        }
        if (!url) throw new Error('that result has no file');
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(120000) });
        if (!res.ok) throw new Error(`download failed, ${res.status}`);
        fs.mkdirSync(dir, { recursive: true });
        abs = path.join(dir, `${slug(it.title)}-${tag}.${ext === 'mp32' ? 'mp3' : ext}`);
        fs.writeFileSync(abs, Buffer.from(await res.arrayBuffer()));
        const credit = { title: it.title, author: it.author, license: it.licenseName || licenseName(it.license), url: it.landing, source: it.source, original: Boolean(auth) };
        fs.writeFileSync(`${abs}.json`, JSON.stringify(credit, null, 2));
      }
    } else if (!fs.existsSync(`${abs}.json`)) fs.writeFileSync(`${abs}.json`, JSON.stringify({ title: it.title, author: 'Kenney (kenney.nl)', license: 'CC0', url: 'https://kenney.nl/assets', source: 'kenney' }, null, 2));
    allow(abs);
    history[id] = (history[id] || 0) + 1;
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(history));
    for (const v of cache.values()) for (const r of v.results) if (r.id === id) r.used = true;
    return { id: abs, path: `${it.source}/${path.basename(abs)}`, url: `studio://sound/${encodeURIComponent(abs)}`, size: fs.statSync(abs).size, library: true, name: it.title, duration: it.duration };
  }

  return { search, similar, fetchSound, login, logout, status, kenneyFetch };
}

module.exports = { makeSoundSearch, words, licenseOf };
