// turns clipdip's playtime spans into days, ranges and the numbers Settings, Playtime shows.
// a day runs 06:00 to 06:00 local so a late night stays one night; minutes count from 06:00

import type { PlaytimeData } from "../../../../types/clips";

export const DAY_START_H = 6;


export interface Seg {
  g: string;
  /** minutes since the day's 06:00 */
  s: number;
  e: number;
  away: number;
  live?: boolean;
}

export interface Day {
  key: string;
  /** local midnight of the calendar date the day is named after */
  date: Date;
  games: Seg[];
  pc: [number, number][];
  clips: { g: string | null; t: number }[];
}

export interface GameInfo {
  id: string;
  name: string;
  icon: string | null;
  color: string;
}

export interface Model {
  days: Map<string, Day>;
  games: Map<string, GameInfo>;
  /** first day with anything on record, null when there is no data at all */
  first: Date | null;
  /** first day of game history; days before it only have pc time from the import */
  gamesFirst: Date | null;
  /** oldest clip per game, any age: a game with clips from before its first session isn't new */
  firstClip: Map<string, number>;
  today: Date;
  /** minutes since today's 06:00 */
  nowMin: number;
}

export type Mode = "day" | "week" | "month";

export interface Range {
  dates: Date[];
  /** dates that count for game numbers: game history exists and not in the future */
  tracked: Date[];
  /** dates with pc time on record, which can start before game history does */
  pcDays: Date[];
  prev: Date[] | null;
  label: string;
  prevName: string;
  unit: string;
  canPrev: boolean;
  canNext: boolean;
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const keyOf = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayStartMs = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), DAY_START_H).getTime();
/** the 06:00-based day a timestamp falls in */
export function dayOf(ms: number): Date {
  const d = new Date(ms - DAY_START_H * 3_600_000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export const fmt = (m: number) => {
  m = Math.round(m);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h ? (mm ? `${h}h ${mm}m` : `${h}h`) : `${mm}m`;
};
/** clock time for minutes since 06:00 */
export const clock = (m: number) => {
  const x = (((m + DAY_START_H * 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(Math.round(x % 60)).padStart(2, "0")}`;
};
export const dstr = (d: Date) => `${WD[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()}`;
export const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
export const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

function emptyDay(date: Date): Day {
  return { key: keyOf(date), date, games: [], pc: [], clips: [] };
}

/** spans cut at 06:00 so each day holds its own minutes */
function split(s: number, e: number, each: (day: Date, s: number, e: number) => void) {
  let day = dayOf(s);
  while (s < e) {
    const start = dayStartMs(day);
    const next = dayStartMs(addDays(day, 1));
    const end = Math.min(e, next);
    if (end > s) each(day, (s - start) / 60_000, (end - start) / 60_000);
    s = end;
    day = addDays(day, 1);
  }
}

export function build(
  data: PlaytimeData,
  clips: { createdAt: number; game: string | null }[],
  hidden: Set<string>,
  hues: Record<string, { h: number; s: number } | null>,
  now: number,
): Model {
  const days = new Map<string, Day>();
  const at = (d: Date) => {
    const k = keyOf(d);
    let v = days.get(k);
    if (!v) days.set(k, (v = emptyDay(d)));
    return v;
  };
  const info = new Map<string, { name: string; icon: string | null; total: number }>();
  for (const g of data.games) {
    const cur = info.get(g.id);
    // newest name and art win, older lines may carry a stale icon hash
    info.set(g.id, { name: g.name, icon: g.icon ?? cur?.icon ?? null, total: (cur?.total ?? 0) + g.e - g.s });
    if (hidden.has(g.id)) continue;
    const len = g.e - g.s;
    split(g.s, g.e, (day, s, e) => {
      at(day).games.push({ g: g.id, s, e, away: len > 0 ? (g.away * (e - s) * 60_000) / len / 60_000 : 0, live: g.live });
    });
  }
  for (const p of data.pc) split(p.s, p.e, (day, s, e) => at(day).pc.push([s, e]));
  for (const d of days.values()) {
    d.games.sort((a, b) => a.s - b.s);
    d.pc.sort((a, b) => a[0] - b[0]);
  }

  let firstMs = Infinity;
  for (const p of data.pc) firstMs = Math.min(firstMs, p.s);
  for (const g of data.games) firstMs = Math.min(firstMs, g.s);
  const first = Number.isFinite(firstMs) ? dayOf(firstMs) : null;
  let gamesFirst: Date | null = null;
  if (data.gamesSince != null) gamesFirst = dayOf(data.gamesSince);
  else if (data.games.length) gamesFirst = dayOf(Math.min(...data.games.map((g) => g.s)));
  if (gamesFirst) {
    const from = dayStartMs(gamesFirst);
    for (const c of clips) {
      if (c.createdAt < from || c.createdAt > now || (c.game && hidden.has(c.game))) continue;
      const d = dayOf(c.createdAt);
      at(d).clips.push({ g: c.game, t: (c.createdAt - dayStartMs(d)) / 60_000 });
    }
  }

  // colours by playtime: the most played game keeps its icon's hue, later ones step aside
  const order = [...info.entries()].sort((a, b) => b[1].total - a[1].total);
  const used: number[] = [];
  const FALLBACK = [265, 200, 35, 330, 150, 10, 95, 180];
  let fb = 0;
  const games = new Map<string, GameInfo>();
  for (const [id, g] of order) {
    const hue = g.icon ? hues[g.icon] : null;
    let h = hue ? hue.h : FALLBACK[fb++ % FALLBACK.length];
    const sat = hue ? Math.min(0.92, Math.max(0.6, hue.s)) : 0.55;
    for (let k = 0; k < 6 && used.some((u) => Math.min(Math.abs(u - h), 360 - Math.abs(u - h)) < 22); k++) h = (h + 28) % 360;
    used.push(h);
    // greens and yellows read brighter, they get less lightness to match the rest
    const light = h > 40 && h < 190 ? 58 : 66;
    games.set(id, { id, name: g.name, icon: g.icon, color: `hsl(${Math.round(h)} ${Math.round(sat * 100)}% ${light}%)` });
  }

  const today = dayOf(now);
  const firstClip = new Map<string, number>();
  for (const c of clips) {
    const cur = c.game ? firstClip.get(c.game) : undefined;
    if (c.game && (cur == null || c.createdAt < cur)) firstClip.set(c.game, c.createdAt);
  }
  return { days, games, first, gamesFirst, firstClip, today, nowMin: (now - dayStartMs(today)) / 60_000 };
}

export function dayAt(m: Model, d: Date): Day {
  return m.days.get(keyOf(d)) ?? emptyDay(d);
}

const before = (a: Date, b: Date) => a.getTime() < b.getTime();

export function rangeOf(m: Model, mode: Mode, off: number): Range {
  const t = m.today;
  const isTracked = (d: Date) => !before(t, d) && !!m.gamesFirst && !before(d, m.gamesFirst);
  const hasPc = (d: Date) => !before(t, d) && !!m.first && !before(d, m.first);
  const mk = (dates: Date[], prev: Date[] | null, label: string, prevName: string, unit: string, canNext: boolean): Range => {
    const p = prev?.filter(isTracked) ?? null;
    return {
      dates,
      tracked: dates.filter(isTracked),
      pcDays: dates.filter(hasPc),
      prev: p && p.length ? p : null,
      label,
      prevName,
      unit,
      canPrev: !!m.first && before(m.first, dates[0]),
      canNext,
    };
  };
  if (mode === "day") {
    const d = addDays(t, -off);
    const label = off === 0 ? "Today" : off === 1 ? "Yesterday" : `${WD[d.getDay()]}, ${MON[d.getMonth()]} ${d.getDate()}`;
    return mk([d], Array.from({ length: 7 }, (_, i) => addDays(d, -7 + i)), label, "a usual day", off === 0 ? "today" : "that day", off > 0);
  }
  if (mode === "week") {
    const monday = addDays(t, -((t.getDay() + 6) % 7) - 7 * off);
    const dates = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
    const sun = dates[6];
    const label =
      off === 0
        ? "This week"
        : off === 1
          ? "Last week"
          : `${MON[monday.getMonth()]} ${monday.getDate()} to ${sun.getMonth() !== monday.getMonth() ? MON[sun.getMonth()] + " " : ""}${sun.getDate()}`;
    return mk(dates, Array.from({ length: 7 }, (_, i) => addDays(monday, i - 7)), label, "last week", off === 0 ? "this week" : "that week", off > 0);
  }
  const startM = new Date(t.getFullYear(), t.getMonth() - off, 1);
  const len = new Date(startM.getFullYear(), startM.getMonth() + 1, 0).getDate();
  const dates = Array.from({ length: len }, (_, i) => addDays(startM, i));
  const prevStart = new Date(startM.getFullYear(), startM.getMonth() - 1, 1);
  const prevLen = new Date(prevStart.getFullYear(), prevStart.getMonth() + 1, 0).getDate();
  const name = MONL[startM.getMonth()] + (startM.getFullYear() !== t.getFullYear() ? ` ${startM.getFullYear()}` : "");
  return mk(
    dates,
    Array.from({ length: prevLen }, (_, i) => addDays(prevStart, i)),
    name,
    MONL[prevStart.getMonth()],
    off === 0 ? "this month" : `in ${MONL[startM.getMonth()]}`,
    off > 0,
  );
}

export function gameMinutes(d: Day): Record<string, number> {
  const o: Record<string, number> = {};
  for (const s of d.games) o[s.g] = (o[s.g] ?? 0) + s.e - s.s;
  return o;
}

export function totals(m: Model, dates: Date[]): Record<string, number> {
  const o: Record<string, number> = {};
  for (const date of dates) for (const [g, v] of Object.entries(gameMinutes(dayAt(m, date)))) o[g] = (o[g] ?? 0) + v;
  return o;
}

export const sortByTime = (t: Record<string, number>) => Object.keys(t).sort((a, b) => t[b] - t[a]);

export interface Slot {
  label: string;
  parts: Record<string, number>;
  future: boolean;
  today?: boolean;
  full: string;
  /** the day a click opens, absent for hour slots */
  date?: Date;
  /** pc minutes on a day before game history, drawn instead of game bars */
  pcOnly?: number;
  /** counts toward the average line */
  counted?: boolean;
}

/** a day with pc time from the import but no game history */
export const pcOnlyDay = (m: Model, d: Date) => !!m.first && !before(d, m.first) && (!m.gamesFirst || before(d, m.gamesFirst));

/** "Games are on record from Nov 30", null unless the range has pc-only days */
export function gamesFrom(m: Model, r: Range): string | null {
  if (!m.gamesFirst || r.pcDays.length <= r.tracked.length) return null;
  return `Games are on record from ${MON[m.gamesFirst.getMonth()]} ${m.gamesFirst.getDate()}`;
}

/** "No games this week", or where game history starts when the range is before it */
export function noGames(m: Model, r: Range): string {
  const from = !r.tracked.length && gamesFrom(m, r);
  return from ? `${from}.` : `No games ${r.unit}.`;
}

export function slots(m: Model, mode: Mode, r: Range): Slot[] {
  const t = m.today.getTime();
  if (mode === "day") {
    const d = dayAt(m, r.dates[0]);
    const isToday = r.dates[0].getTime() === t;
    const pcOnly = pcOnlyDay(m, r.dates[0]);
    const inHour = (s: number, e: number, h: number) => Math.max(0, Math.min(e, (h + 1) * 60) - Math.max(s, h * 60));
    return Array.from({ length: 24 }, (_, h) => {
      const parts: Record<string, number> = {};
      for (const s of d.games) {
        const o = inHour(s.s, s.e, h);
        if (o > 0) parts[s.g] = (parts[s.g] ?? 0) + o;
      }
      return {
        label: h % 6 === 0 ? clock(h * 60).slice(0, 2) : "",
        parts,
        future: isToday && h * 60 > m.nowMin,
        full: `${clock(h * 60)} to ${clock(h * 60 + 60)}`,
        pcOnly: pcOnly ? sum(d.pc.map(([s, e]) => inHour(s, e, h))) : undefined,
      };
    });
  }
  return r.dates.map((date, i) => {
    const future = date.getTime() > t;
    const label = mode === "week" ? WD[date.getDay()] : i === 0 || (i + 1) % 5 === 0 ? String(date.getDate()) : "";
    const day = dayAt(m, date);
    const pcOnly = !future && pcOnlyDay(m, date) ? sum(day.pc.map(([s, e]) => e - s)) : undefined;
    const counted = r.tracked.some((d) => d.getTime() === date.getTime());
    return { label, parts: future ? {} : gameMinutes(day), future, today: date.getTime() === t, full: dstr(date), date, pcOnly, counted };
  });
}

export interface Highlight {
  g?: string;
  kind: "change" | "new" | "back" | "late" | "clips" | "longest";
  kicker: string;
  text: string;
  /** numbers the little chart next to it draws */
  data?: Record<string, unknown>;
}

const lastEnd = (d: Day) => (d.games.length ? Math.max(...d.games.map((s) => s.e)) : null);
/** 01:00 in minutes since 06:00 */
export const LATE = 19 * 60;

export function highlights(m: Model, mode: Mode, r: Range): Highlight[] {
  const T = totals(m, r.tracked);
  const O = sortByTime(T);
  const out: Highlight[] = [];
  const n = Math.max(1, r.tracked.length);
  const name = (g: string) => m.games.get(g)?.name ?? g;
  const played = (d: Date, g: string) => dayAt(m, d).games.some((s) => s.g === g);
  const lastDate = r.tracked[r.tracked.length - 1] ?? r.dates[0];

  if (r.prev) {
    const P = totals(m, r.prev);
    let best: { g: string; d: number; cur: number; pr: number } | null = null;
    for (const g of new Set([...O, ...Object.keys(P)])) {
      const cur = (T[g] ?? 0) / n;
      const pr = (P[g] ?? 0) / r.prev.length;
      const d = cur - pr;
      if (Math.abs(d) >= 15 && (!best || Math.abs(d) > Math.abs(best.d))) best = { g, d, cur, pr };
    }
    if (best) {
      out.push({
        g: best.g,
        kind: "change",
        kicker: name(best.g),
        text: `${fmt(Math.abs(best.d))}${mode === "day" ? "" : " a day"} ${best.d > 0 ? "more" : "less"} than ${r.prevName}`,
        data: { cur: best.cur, pr: best.pr },
      });
    }
  }

  // a first ever session inside the range; the first tracked day itself doesn't count, everything is new there
  const firstKey = m.gamesFirst ? keyOf(m.gamesFirst) : "";
  for (const g of O) {
    let firstSeen: Date | null = null;
    for (const d of [...m.days.values()].sort((a, b) => a.date.getTime() - b.date.getTime())) {
      if (d.games.some((s) => s.g === g)) {
        firstSeen = d.date;
        break;
      }
    }
    const clipBefore = firstSeen && (m.firstClip.get(g) ?? Infinity) < firstSeen.getTime();
    if (firstSeen && !clipBefore && keyOf(firstSeen) !== firstKey && r.tracked.some((d) => keyOf(d) === keyOf(firstSeen!))) {
      out.push({ g, kind: "new", kicker: "New", text: `First time playing ${name(g)}, ${fmt(T[g])} so far`, data: { end: lastDate } });
      break;
    }
  }

  for (const g of O) {
    const firstIn = r.tracked.find((d) => played(d, g));
    if (!firstIn || !m.gamesFirst) continue;
    let gap = 0;
    for (let d = addDays(firstIn, -1); !before(d, m.gamesFirst); d = addDays(d, -1)) {
      gap++;
      if (played(d, g)) break;
      if (gap > 400) break;
    }
    const hadBefore = gap > 0 && played(addDays(firstIn, -gap), g);
    if (hadBefore && gap >= 7) {
      out.push({ g, kind: "back", kicker: "Back again", text: `${name(g)} after ${gap} days away`, data: { end: lastDate } });
      break;
    }
  }

  const ends = r.tracked.map((d) => lastEnd(dayAt(m, d)));
  const todayKey = keyOf(m.today);
  if (mode === "day") {
    const e = ends[0];
    if (e != null && e >= LATE) out.push({ kind: "late", kicker: "Late night", text: `You played until ${clock(e)}` });
  } else {
    const nights = r.tracked.filter((d) => keyOf(d) !== todayKey);
    const late = nights.filter((d) => (lastEnd(dayAt(m, d)) ?? 0) >= LATE).length;
    if (late) {
      out.push({
        kind: "late",
        kicker: "Late nights",
        text: `Still playing after 01:00 on ${late} of ${nights.length} night${nights.length === 1 ? "" : "s"}`,
        data: { nights },
      });
    }
  }

  const C: Record<string, number> = {};
  for (const d of r.tracked) for (const c of dayAt(m, d).clips) if (c.g) C[c.g] = (C[c.g] ?? 0) + 1;
  const rates = O.filter((g) => C[g] && T[g] >= 45)
    .map((g) => ({ g, r: C[g] / (T[g] / 60) }))
    .sort((a, b) => b.r - a.r);
  if (rates.length) {
    const b = rates[0];
    out.push({ g: b.g, kind: "clips", kicker: "Clips", text: `${name(b.g)} gives you a clip every ${fmt(60 / b.r)}`, data: { rates: rates.slice(0, 3) } });
  }

  if (out.length < 3) {
    let ln: Seg | null = null;
    for (const d of r.tracked) for (const s of dayAt(m, d).games) if (!ln || s.e - s.s > ln.e - ln.s) ln = s;
    if (ln && ln.e - ln.s >= 30) {
      out.push({ g: ln.g, kind: "longest", kicker: "Longest session", text: `${fmt(ln.e - ln.s)} of ${name(ln.g)}, ${clock(ln.s)} to ${ln.live ? "now" : clock(ln.e)}` });
    }
  }
  return out.slice(0, 4);
}

/** daily minutes of one game for the n days ending at `end` */
export function recentDays(m: Model, g: string, end: Date, n: number): number[] {
  return Array.from({ length: n }, (_, i) => sum(dayAt(m, addDays(end, i - n + 1)).games.filter((s) => s.g === g).map((s) => s.e - s.s)));
}

export function playedOn(m: Model, g: string, end: Date, n: number): boolean[] {
  return Array.from({ length: n }, (_, i) => dayAt(m, addDays(end, i - n + 1)).games.some((s) => s.g === g));
}

/** minutes per hour of the day, 06:00 first */
export function hourProfile(m: Model, dates: Date[], g?: string): number[] {
  const hv = new Array(24).fill(0);
  for (const date of dates) {
    for (const s of dayAt(m, date).games) {
      if (g && s.g !== g) continue;
      for (let h = 0; h < 24; h++) {
        const o = Math.min(s.e, (h + 1) * 60) - Math.max(s.s, h * 60);
        if (o > 0) hv[h] += o;
      }
    }
  }
  return hv;
}

export { addDays };
