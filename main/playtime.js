'use strict';
// reads the playtime log clipdip writes (clipdip/src-tauri/src/playtime.rs): monthly jsonl files
// of finished spans plus open.json for what's running now, in %LOCALAPPDATA%\clipdip\data\playtime.
// local only, nothing here goes to telemetry
const path = require('path');
const fs = require('fs').promises;
const { execFile } = require('child_process');
const { app, nativeImage, net } = require('electron');
const logger = require('../utils/logger');
const { withFreshIcons } = require('./games');

/** open.json older than this means the recorder isn't running, its spans end at their last tick */
const STALE_MS = 3 * 60_000;

function dir() {
  // dev checks point this at a scratch folder instead of the real log
  if (process.env.CLIPLIB_PLAYTIME_DIR) return process.env.CLIPLIB_PLAYTIME_DIR;
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
  return path.join(local, 'clipdip', 'data', 'playtime');
}

async function clearedAt() {
  try {
    return Number((await fs.readFile(path.join(dir(), 'cleared_at'), 'utf8')).trim()) || 0;
  } catch {
    return 0;
  }
}

const people = (who) =>
  Array.isArray(who)
    ? who.filter((p) => p && typeof p.id === 'string').map((p) => ({ id: p.id, name: String(p.name || p.id), avatar: p.avatar || null }))
    : [];

async function readLines(file, cleared, pc, games, calls) {
  let raw = '';
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return Infinity;
  }
  let first = Infinity;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      // a torn last line from a power cut, the rest of the file is fine
      continue;
    }
    if (!(r.e > r.s)) continue;
    first = Math.min(first, r.s);
    if (r.e <= cleared) continue;
    const s = Math.max(r.s, cleared);
    if (r.t === 'pc') pc.push({ s, e: r.e });
    else if (r.t === 'game' && typeof r.id === 'string') {
      games.push({ id: r.id, name: String(r.name || r.id), icon: r.icon || null, s, e: r.e, away: Number(r.away) || 0 });
    } else if (r.t === 'call' && typeof r.ch === 'string') {
      calls.push({ ch: r.ch, name: r.name || null, s, e: r.e, who: people(r.who) });
    }
  }
  return first;
}

/**
 * every span on record, oldest first; times are unix ms. gamesSince is where game history starts,
 * pc history can reach further back through the import. calls are voice call stretches with one
 * roster each, the user included, logged from recorder versions that know about them
 * @returns {Promise<{pc: {s:number,e:number}[], games: {id:string,name:string,icon:string|null,s:number,e:number,away:number,live?:boolean}[], calls: {ch:string,name:string|null,s:number,e:number,who:{id:string,name:string,avatar:string|null}[]}[], gamesSince: number|null}>}
 */
async function getPlaytime() {
  const pc = [];
  const games = [];
  const calls = [];
  const cleared = await clearedAt();
  let files = [];
  try {
    files = (await fs.readdir(dir())).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return { pc, games, calls, gamesSince: null };
  }
  let first = Infinity;
  for (const f of files) first = Math.min(first, await readLines(path.join(dir(), f), cleared, pc, games, calls));
  try {
    const open = JSON.parse(await fs.readFile(path.join(dir(), 'open.json'), 'utf8'));
    const now = Date.now();
    const alive = open.pc && now - open.pc.last < STALE_MS;
    if (open.pc) first = Math.min(first, open.pc.s);
    if (open.pc && open.pc.last > cleared) pc.push({ s: Math.max(open.pc.s, cleared), e: alive ? now : open.pc.last });
    const g = open.game;
    if (g && typeof g.id === 'string' && g.last > cleared) {
      const e = alive ? now : g.last;
      const away = (Number(g.away) || 0) + (g.away_since ? Math.max(0, e - g.away_since) : 0);
      games.push({ id: g.id, name: String(g.name || g.id), icon: g.icon || null, s: Math.max(g.s, cleared), e, away, live: !!alive });
    }
    const c = open.call;
    if (c && typeof c.ch === 'string' && c.last > cleared) {
      calls.push({ ch: c.ch, name: c.name || null, s: Math.max(c.s, cleared), e: alive ? now : c.last, who: people(c.who), live: !!alive });
    }
  } catch {
    // no open.json: nothing running, or tracking is off
  }
  const mark = await importOnce(Number.isFinite(first) ? first : null);
  await readLines(path.join(dir(), IMPORTED), cleared, pc, games, calls);
  pc.sort((a, b) => a.s - b.s);
  games.sort((a, b) => a.s - b.s);
  calls.sort((a, b) => a.s - b.s);
  let gamesSince = mark?.games_since ?? (Number.isFinite(first) ? first : null);
  if (gamesSince != null) gamesSince = Math.max(gamesSince, cleared);
  return { pc, games: await withFreshIcons(games, 'icon'), calls, gamesSince };
}

// one time import of what was on this PC before clipdip kept a playtime log: pc on time from the
// windows System log (months back, no admin needed) and game sessions from clipdip's own log
// (a few days, it rotates at 10 MB). nothing is estimated, clips and steam totals stay out
const IMPORTED = 'imported.jsonl';
// survives Delete history on purpose, a deleted import must not come back
const IMPORT_MARK = 'import.json';
const MIN_SPAN_MS = 60_000;

// boot and wake start on time; shutdown, sleep and modern standby end it. a fast startup shutdown
// is a hibernate and logs 42 or 109, and its hybrid boot logs Kernel-Boot 27 with BootType 1
const ON = { 'Kernel-General:12': 'boot', 'Kernel-Boot:27': 'boot', 'Power-Troubleshooter:1': 'wake', 'Kernel-Power:107': 'wake', 'Kernel-Power:507': 'wake' };
const OFF = new Set(['Kernel-General:13', 'Kernel-Power:42', 'Kernel-Power:109', 'Kernel-Power:506']);
const POWER_QUERY =
  "*[System[(Provider[@Name='Microsoft-Windows-Kernel-General'] and (EventID=12 or EventID=13))" +
  " or (Provider[@Name='Microsoft-Windows-Kernel-Boot'] and EventID=27)" +
  " or (Provider[@Name='Microsoft-Windows-Kernel-Power'] and (EventID=42 or EventID=107 or EventID=109 or EventID=506 or EventID=507))" +
  " or (Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1)]]";

function wevtutil(args) {
  return new Promise((resolve, reject) => {
    execFile('wevtutil', args, { maxBuffer: 64 << 20, windowsHide: true, timeout: 30_000 }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

function parseEvents(xml) {
  const out = [];
  for (const [x] of xml.matchAll(/<Event [\s\S]*?<\/Event>/g)) {
    const p = /Provider Name='(?:Microsoft-Windows-)?([^']+)'/.exec(x);
    const id = /<EventID[^>]*>(\d+)</.exec(x);
    const t = /SystemTime='([^']+)'/.exec(x);
    const ms = t ? Date.parse(t[1]) : NaN;
    if (p && id && Number.isFinite(ms)) out.push({ key: `${p[1]}:${id[1]}`, raw: t[1], t: ms });
  }
  return out;
}

/** the last thing windows logged before a boot, the closest we get to when a crashed session died */
async function lastEventBefore(raw) {
  try {
    const xml = await wevtutil(['qe', 'System', `/q:*[System[TimeCreated[@SystemTime<'${raw}']]]`, '/rd:true', '/c:1', '/f:xml']);
    return parseEvents(xml)[0]?.t ?? null;
  } catch {
    return null;
  }
}

async function pcFromEventLog(cutoff) {
  const events = parseEvents(await wevtutil(['qe', 'System', `/q:${POWER_QUERY}`, '/f:xml'])).sort((a, b) => a.t - b.t);
  const spans = [];
  let start = null;
  let lastOn = 0;
  for (const ev of events) {
    if (ev.t >= cutoff) break;
    const on = ON[ev.key];
    if (on) {
      if (start == null) start = ev.t;
      // 12 and 27 come together at every boot; a boot well after the last one with no shutdown
      // or sleep between means the pc died, or a fast startup shutdown logged nothing
      else if (on === 'boot' && ev.t - lastOn > 2 * 60_000) {
        const end = await lastEventBefore(ev.raw);
        if (end != null && end - start >= MIN_SPAN_MS) spans.push({ s: start, e: end });
        start = ev.t;
      }
      lastOn = ev.t;
    } else if (OFF.has(ev.key) && start != null) {
      if (ev.t - start >= MIN_SPAN_MS) spans.push({ s: start, e: ev.t });
      start = null;
    }
  }
  if (start != null && cutoff - start >= MIN_SPAN_MS) spans.push({ s: start, e: cutoff });
  return spans;
}

async function playedIcons() {
  try {
    const list = JSON.parse(await fs.readFile(path.join(app.getPath('appData'), 'clipdip', 'config', 'played_games.json'), 'utf8'));
    return new Map(list.map((p) => [p.id, p.icon_url || null]));
  } catch {
    return new Map();
  }
}

/** game sessions from clipdip.log.old and clipdip.log, cut to pc on time so a sleep mid game doesn't count */
async function gamesFromLogs(cutoff, pcSpans) {
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
  const logs = path.join(local, 'clipdip', 'data', 'logs');
  const icons = await playedIcons();
  const sessions = [];
  let firstTs = null;
  let watched = false;
  let open = null;
  let prevTs = null;
  const close = (e) => {
    if (open && e != null) sessions.push({ ...open, e });
    open = null;
  };
  for (const f of ['clipdip.log.old', 'clipdip.log']) {
    let raw = '';
    try {
      raw = await fs.readFile(path.join(logs, f), 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      const ts = /^\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(line);
      if (!ts) continue;
      const t = Date.parse(ts[0]);
      firstTs ??= t;
      if (line.includes('gamewatch: ')) {
        watched = true;
        let m;
        if (/gamewatch: started\s*$/.test(line)) {
          // recorder restarted: whatever it had open ended with the last line the old one wrote
          close(prevTs);
        } else if ((m = /gamewatch: session start game=(.*) id=(\S+) source=/.exec(line))) {
          close(t);
          open = { id: m[2], name: m[1], s: t };
        } else if (/gamewatch: session end game=/.test(line)) {
          close(t);
        }
      }
      prevTs = t;
    }
  }
  close(prevTs);
  const out = [];
  for (const g of sessions) {
    const e = Math.min(g.e, cutoff);
    // no event log to cut against: keep the session whole
    const pieces = pcSpans.length ? pcSpans.map((p) => [Math.max(g.s, p.s), Math.min(e, p.e)]) : [[g.s, e]];
    for (const [s, pe] of pieces) {
      if (pe - s >= MIN_SPAN_MS) out.push({ t: 'game', id: g.id, name: g.name, icon: icons.get(g.id) ?? null, s, e: pe, away: 0 });
    }
  }
  // the watcher ran from the first line on: a log that starts mid run still covers everything after it
  return { lines: out, since: watched && firstTs < cutoff ? firstTs : null };
}

let importing = null;

/** @param {number|null} cutoff where clipdip's own log starts; nothing is imported until there is one */
function importOnce(cutoff) {
  importing ??= (async () => {
    const markFile = path.join(dir(), IMPORT_MARK);
    try {
      return JSON.parse(await fs.readFile(markFile, 'utf8'));
    } catch {
      // not imported yet
    }
    if (cutoff == null) return null;
    let pc = [];
    try {
      pc = await pcFromEventLog(cutoff);
    } catch (err) {
      logger.warn('playtime import: event log unreadable', err?.message || err);
    }
    const games = await gamesFromLogs(cutoff, pc);
    const lines = [...pc.map((p) => ({ t: 'pc', ...p })), ...games.lines];
    const file = path.join(dir(), IMPORTED);
    await fs.writeFile(`${file}.tmp`, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
    await fs.rename(`${file}.tmp`, file);
    const mark = { at: Date.now(), cutoff, games_since: games.since ?? cutoff, pc: pc.length, games: games.lines.length };
    await fs.writeFile(markFile, JSON.stringify(mark));
    logger.info(`playtime import: ${pc.length} pc spans, ${games.lines.length} game sessions`);
    return mark;
  })().catch((err) => {
    logger.warn('playtime import failed', err?.message || err);
    return null;
  }).finally(() => {
    // a failed or too early run tries again on the next read
    importing = null;
  });
  return importing;
}

/** clipdip skips anything that ends before cleared_at, so spans it still holds open can't bring old time back */
async function deletePlaytime() {
  const d = dir();
  await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(d, 'cleared_at'), String(Date.now()));
  for (const f of await fs.readdir(d)) {
    if (f.endsWith('.jsonl') || f === 'open.json') await fs.rm(path.join(d, f), { force: true });
  }
  return { success: true };
}

// icon colours: the most saturated common hue of each game's icon, cached by url in userData.
// done here with nativeImage so the renderer never needs cors on the art
let colorCache = null;
const colorFile = () => path.join(app.getPath('userData'), 'playtime-colors.json');

async function loadColors() {
  if (colorCache) return colorCache;
  try {
    colorCache = JSON.parse(await fs.readFile(colorFile(), 'utf8')) || {};
  } catch {
    colorCache = {};
  }
  return colorCache;
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

/** {h, s} of the icon or null when it's black and white */
function hueOf(buffer) {
  const img = nativeImage.createFromBuffer(buffer);
  if (img.isEmpty()) return null;
  const small = img.resize({ width: 40, height: 40, quality: 'good' });
  const px = small.toBitmap(); // BGRA
  const buckets = new Map();
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 200) continue;
    const [h, s, l] = rgbToHsl(px[i + 2], px[i + 1], px[i]);
    if (s < 0.3 || l < 0.18 || l > 0.88) continue;
    // 20 degree buckets weighted by saturation squared, so a vivid accent beats a big dull field
    const k = Math.round(h / 20) % 18;
    const w = s * s;
    const b = buckets.get(k) || { w: 0, h: 0, s: 0 };
    b.w += w;
    b.h += h * w;
    b.s += s * w;
    buckets.set(k, b);
  }
  let best = null;
  for (const b of buckets.values()) if (!best || b.w > best.w) best = b;
  if (!best || best.w < 4) return null;
  return { h: Math.round(best.h / best.w), s: Math.round((best.s / best.w) * 100) / 100 };
}

/** @param {string[]} urls @returns {Promise<Record<string, {h:number,s:number}|null>>} */
async function getIconHues(urls) {
  const cache = await loadColors();
  const out = {};
  let changed = false;
  for (const url of new Set(urls.filter((u) => typeof u === 'string' && /^https:\/\//.test(u)))) {
    if (url in cache) {
      out[url] = cache[url];
      continue;
    }
    try {
      const res = await net.fetch(url);
      if (!res.ok) throw new Error(`http ${res.status}`);
      cache[url] = hueOf(Buffer.from(await res.arrayBuffer()));
      changed = true;
    } catch (err) {
      // offline: no colour this time, the next visit tries again
      logger.warn('playtime icon colour failed', err?.message || err);
    }
    out[url] = cache[url] ?? null;
  }
  if (changed) {
    try {
      await fs.writeFile(`${colorFile()}.tmp`, JSON.stringify(cache));
      await fs.rename(`${colorFile()}.tmp`, colorFile());
    } catch (err) {
      logger.warn('playtime colours save failed', err?.message || err);
    }
  }
  return out;
}

module.exports = { getPlaytime, deletePlaytime, getIconHues };
