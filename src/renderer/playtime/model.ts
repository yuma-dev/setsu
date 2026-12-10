// turns clipdip's playtime spans into days, ranges and the numbers the Playtime page shows.
// a day runs 06:00 to 06:00 local so a late night stays one night; minutes count from 06:00

import type { PlaytimeData } from "../../types/clips";

export const DAY_START_H = 6;

export interface Seg {
  g: string;
  /** minutes since the day's 06:00 */
  s: number;
  e: number;
  away: number;
  live?: boolean;
}

export interface CallSeg {
  s: number;
  e: number;
  /** discord ids, the user included */
  who: string[];
  ch: string | null;
  live?: boolean;
}

export interface ClipMark {
  g: string | null;
  t: number;
  /** discord ids in the call when it was saved, empty without discord */
  people: string[];
}

export interface Day {
  key: string;
  /** local midnight of the calendar date the day is named after */
  date: Date;
  games: Seg[];
  pc: [number, number][];
  clips: ClipMark[];
  calls: CallSeg[];
}

export interface GameInfo {
  id: string;
  name: string;
  icon: string | null;
  color: string;
}

export interface PersonInfo {
  id: string;
  name: string;
  avatar: string | null;
}

export interface Model {
  days: Map<string, Day>;
  games: Map<string, GameInfo>;
  people: Map<string, PersonInfo>;
  /** the user's own discord id, the one in every call; null without discord */
  me: string | null;
  /** first day with a call on record, before it only clips tell who was around */
  callsFirst: Date | null;
  /** first day with anything on record, null when there is no data at all */
  first: Date | null;
  /** first day of game history; days before it only have pc time from the import */
  gamesFirst: Date | null;
  /** oldest clip per game, any age: a game with clips from before its first session isn't new */
  firstClip: Map<string, number>;
  /** first and last session per game, unix ms, ignores the person lens */
  firstPlayed: Map<string, number>;
  lastPlayed: Map<string, number>;
  today: Date;
  /** minutes since today's 06:00 */
  nowMin: number;
}

export type Mode = "day" | "week" | "month" | "year" | "all";
export const MODES: { id: Mode; label: string }[] = [
  { id: "day", label: "Day" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "year", label: "Year" },
  { id: "all", label: "All time" },
];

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

export const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const MONL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const keyOf = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayStartMs = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), DAY_START_H).getTime();
/** the 06:00-based day a timestamp falls in */
export function dayOf(ms: number): Date {
  const d = new Date(ms - DAY_START_H * 3_600_000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
export const daysBetween = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / 86_400_000);
const mondayOf = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));
const monthsBetween = (a: Date, b: Date) => (a.getFullYear() - b.getFullYear()) * 12 + a.getMonth() - b.getMonth();

export const fmt = (m: number) => {
  m = Math.round(m);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h >= 100) return `${h}h`;
  return h ? (mm ? `${h}h ${mm}m` : `${h}h`) : `${mm}m`;
};
/** hours with one decimal under 10, for axes and tight cells */
export const hrs = (m: number) => {
  const h = m / 60;
  return h < 10 ? `${Math.round(h * 10) / 10}h` : `${Math.round(h)}h`;
};
/** clock time for minutes since 06:00 */
export const clock = (m: number) => {
  const x = (((m + DAY_START_H * 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(Math.round(x % 60) % 60).padStart(2, "0")}`;
};
export const dstr = (d: Date) => `${WD[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()}`;
export const dlong = (d: Date) => `${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
export const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
export const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};
export const ago = (ms: number) => {
  const d = Math.floor(ms / 86_400_000);
  if (d < 1) return "today";
  if (d === 1) return "yesterday";
  if (d < 45) return `${d} days ago`;
  const mo = Math.round(d / 30.4);
  return mo < 18 ? `${mo} months ago` : `${Math.round(d / 365)} years ago`;
};

function emptyDay(date: Date): Day {
  return { key: keyOf(date), date, games: [], pc: [], clips: [], calls: [] };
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

/** [s, e] pieces of a span that fall inside sorted, merged intervals */
function clipTo(s: number, e: number, iv: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of iv) {
    if (b <= s) continue;
    if (a >= e) break;
    out.push([Math.max(a, s), Math.min(b, e)]);
  }
  return out;
}

export interface ClipIn {
  createdAt: number;
  game: string | null;
  people: string[];
}

export interface KnownPerson {
  id: string;
  name: string;
  avatar: string | null;
  /** clips they are in, for telling the user apart without call data */
  count: number;
}

export function build(
  data: PlaytimeData,
  clips: ClipIn[],
  hidden: Set<string>,
  hues: Record<string, { h: number; s: number } | null>,
  now: number,
  /** only time in a call with this person counts */
  person: string | null = null,
  known: KnownPerson[] = [],
): Model {
  const days = new Map<string, Day>();
  const at = (d: Date) => {
    const k = keyOf(d);
    let v = days.get(k);
    if (!v) days.set(k, (v = emptyDay(d)));
    return v;
  };

  // with someone through calls: merged intervals they were in, unix ms
  let with_: [number, number][] | null = null;
  if (person) {
    const iv = data.calls
      .filter((c) => c.who.some((p) => p.id === person))
      .map((c) => [c.s, c.e] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    with_ = [];
    for (const x of iv) {
      const last = with_[with_.length - 1];
      if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
      else with_.push([x[0], x[1]]);
    }
  }

  const info = new Map<string, { name: string; icon: string | null; total: number }>();
  const firstPlayed = new Map<string, number>();
  const lastPlayed = new Map<string, number>();
  for (const g of data.games) {
    const cur = info.get(g.id);
    // newest name and art win, older lines may carry a stale icon hash
    info.set(g.id, { name: g.name, icon: g.icon ?? cur?.icon ?? null, total: (cur?.total ?? 0) + g.e - g.s });
    if (hidden.has(g.id)) continue;
    firstPlayed.set(g.id, Math.min(firstPlayed.get(g.id) ?? Infinity, g.s));
    lastPlayed.set(g.id, Math.max(lastPlayed.get(g.id) ?? 0, g.e));
    const len = g.e - g.s;
    const pieces = with_ ? clipTo(g.s, g.e, with_) : [[g.s, g.e] as [number, number]];
    for (const [ps, pe] of pieces) {
      split(ps, pe, (day, s, e) => {
        at(day).games.push({ g: g.id, s, e, away: len > 0 ? (g.away * (e - s)) / len : 0, live: g.live });
      });
    }
  }
  for (const p of data.pc) split(p.s, p.e, (day, s, e) => at(day).pc.push([s, e]));

  const people = new Map<string, PersonInfo>();
  for (const k of known) people.set(k.id, { id: k.id, name: k.name, avatar: k.avatar });
  const callMs = new Map<string, number>();
  for (const c of data.calls) {
    // calls come oldest first, so the newest name and avatar end up winning
    for (const p of c.who) {
      people.set(p.id, { id: p.id, name: p.name, avatar: p.avatar ?? people.get(p.id)?.avatar ?? null });
      callMs.set(p.id, (callMs.get(p.id) ?? 0) + c.e - c.s);
    }
    if (person && !c.who.some((p) => p.id === person)) continue;
    split(c.s, c.e, (day, s, e) => at(day).calls.push({ s, e, who: c.who.map((p) => p.id), ch: c.name, live: c.live }));
  }

  // the user is in every call they log; without calls, in nearly every clip that has a roster
  let me: string | null = null;
  if (callMs.size) me = [...callMs.entries()].sort((a, b) => b[1] - a[1])[0][0];
  else {
    const withRoster = clips.filter((c) => c.people.length).length;
    const top = [...known].sort((a, b) => b.count - a.count)[0];
    if (top && withRoster && top.count / withRoster >= 0.6) me = top.id;
  }

  for (const d of days.values()) {
    d.games.sort((a, b) => a.s - b.s);
    d.pc.sort((a, b) => a[0] - b[0]);
    d.calls.sort((a, b) => a.s - b.s);
  }

  let firstMs = Infinity;
  for (const p of data.pc) firstMs = Math.min(firstMs, p.s);
  for (const g of data.games) firstMs = Math.min(firstMs, g.s);
  const first = Number.isFinite(firstMs) ? dayOf(firstMs) : null;
  let gamesFirst: Date | null = null;
  if (data.gamesSince != null) gamesFirst = dayOf(data.gamesSince);
  else if (data.games.length) gamesFirst = dayOf(Math.min(...data.games.map((g) => g.s)));
  const callsFirst = data.calls.length ? dayOf(data.calls[0].s) : null;
  if (gamesFirst) {
    const from = dayStartMs(gamesFirst);
    for (const c of clips) {
      if (c.createdAt < from || c.createdAt > now || (c.game && hidden.has(c.game))) continue;
      if (person) {
        // the roster says it; a clip without one counts when it was saved inside a call with them
        const inCall = with_!.some(([a, b]) => c.createdAt >= a && c.createdAt <= b);
        if (c.people.length ? !c.people.includes(person) : !inCall) continue;
      }
      const d = dayOf(c.createdAt);
      at(d).clips.push({ g: c.game, t: (c.createdAt - dayStartMs(d)) / 60_000, people: c.people });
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
  return {
    days,
    games,
    people,
    me,
    callsFirst,
    first,
    gamesFirst,
    firstClip,
    firstPlayed,
    lastPlayed,
    today,
    nowMin: (now - dayStartMs(today)) / 60_000,
  };
}

/** the same model with only one game's sessions and clips, calls and pc time stay */
export function only(m: Model, g: string): Model {
  const days = new Map<string, Day>();
  for (const [k, d] of m.days) days.set(k, { ...d, games: d.games.filter((s) => s.g === g), clips: d.clips.filter((c) => c.g === g) });
  return { ...m, days };
}

export function dayAt(m: Model, d: Date): Day {
  return m.days.get(keyOf(d)) ?? emptyDay(d);
}

const before = (a: Date, b: Date) => a.getTime() < b.getTime();
const isTracked = (m: Model, d: Date) => !before(m.today, d) && !!m.gamesFirst && !before(d, m.gamesFirst);

export function rangeOf(m: Model, mode: Mode, off: number): Range {
  const t = m.today;
  const hasPc = (d: Date) => !before(t, d) && !!m.first && !before(d, m.first);
  const mk = (dates: Date[], prev: Date[] | null, label: string, prevName: string, unit: string, canNext: boolean): Range => {
    const p = prev?.filter((d) => isTracked(m, d)) ?? null;
    return {
      dates,
      tracked: dates.filter((d) => isTracked(m, d)),
      pcDays: dates.filter(hasPc),
      prev: p && p.length ? p : null,
      label,
      prevName,
      unit,
      canPrev: !!m.first && before(m.first, dates[0]),
      canNext,
    };
  };
  const span = (from: Date, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));
  if (mode === "day") {
    const d = addDays(t, -off);
    const label = off === 0 ? "Today" : off === 1 ? "Yesterday" : `${WD[d.getDay()]}, ${MON[d.getMonth()]} ${d.getDate()}`;
    return mk([d], span(addDays(d, -7), 7), label, "a usual day", off === 0 ? "today" : "that day", off > 0);
  }
  if (mode === "week") {
    const monday = addDays(mondayOf(t), -7 * off);
    const dates = span(monday, 7);
    const sun = dates[6];
    const label =
      off === 0
        ? "This week"
        : off === 1
          ? "Last week"
          : `${MON[monday.getMonth()]} ${monday.getDate()} to ${sun.getMonth() !== monday.getMonth() ? MON[sun.getMonth()] + " " : ""}${sun.getDate()}`;
    return mk(dates, span(addDays(monday, -7), 7), label, "last week", off === 0 ? "this week" : "that week", off > 0);
  }
  if (mode === "month") {
    const startM = new Date(t.getFullYear(), t.getMonth() - off, 1);
    const len = new Date(startM.getFullYear(), startM.getMonth() + 1, 0).getDate();
    const prevStart = new Date(startM.getFullYear(), startM.getMonth() - 1, 1);
    const prevLen = new Date(prevStart.getFullYear(), prevStart.getMonth() + 1, 0).getDate();
    const name = MONL[startM.getMonth()] + (startM.getFullYear() !== t.getFullYear() ? ` ${startM.getFullYear()}` : "");
    return mk(span(startM, len), span(prevStart, prevLen), name, MONL[prevStart.getMonth()], off === 0 ? "this month" : `in ${MONL[startM.getMonth()]}`, off > 0);
  }
  if (mode === "year") {
    const y = t.getFullYear() - off;
    const start = new Date(y, 0, 1);
    const len = daysBetween(new Date(y + 1, 0, 1), start);
    const pstart = new Date(y - 1, 0, 1);
    return mk(span(start, len), span(pstart, daysBetween(start, pstart)), off === 0 ? "This year" : String(y), String(y - 1), off === 0 ? "this year" : `in ${y}`, off > 0);
  }
  const from = m.first ?? t;
  return mk(span(from, daysBetween(t, from) + 1), null, "All time", "", "so far", false);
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
export const pcMinutes = (m: Model, dates: Date[]) => sum(dates.map((d) => sum(dayAt(m, d).pc.map(([s, e]) => e - s))));
export const clipCount = (m: Model, dates: Date[]) => sum(dates.map((d) => dayAt(m, d).clips.length));

export interface Slot {
  label: string;
  parts: Record<string, number>;
  clips: number;
  future: boolean;
  today?: boolean;
  full: string;
  /** where a click on the bar goes */
  go?: { mode: Mode; off: number };
  /** pc minutes on days before game history, drawn instead of game bars */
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

/** bars for week and month (a day each), year (a month each) and all time (weeks or months) */
export function slots(m: Model, mode: Mode, r: Range): Slot[] {
  const t = m.today;
  const group = (dates: Date[], label: string, full: string, go: Slot["go"]): Slot => {
    const past = dates.filter((d) => !before(t, d));
    const tr = past.filter((d) => isTracked(m, d));
    const pcDays = past.filter((d) => pcOnlyDay(m, d));
    return {
      label,
      full,
      go: past.length ? go : undefined,
      parts: totals(m, tr),
      clips: clipCount(m, tr),
      future: !past.length,
      today: dates.some((d) => d.getTime() === t.getTime()),
      pcOnly: !tr.length && pcDays.length ? pcMinutes(m, pcDays) : undefined,
      counted: tr.length > 0,
    };
  };
  if (mode === "week" || mode === "month" || mode === "day") {
    return r.dates.map((date, i) => {
      const label = mode === "week" ? WD[date.getDay()] : i === 0 || (i + 1) % 5 === 0 ? String(date.getDate()) : "";
      return group([date], label, dstr(date), { mode: "day", off: daysBetween(t, date) });
    });
  }
  const months = (from: Date, to: Date) => {
    const out: Slot[] = [];
    const n = monthsBetween(to, from) + 1;
    for (let i = 0; i < n; i++) {
      const s = new Date(from.getFullYear(), from.getMonth() + i, 1);
      const len = new Date(s.getFullYear(), s.getMonth() + 1, 0).getDate();
      const label = n <= 14 || s.getMonth() % 3 === 0 ? (s.getMonth() === 0 && mode === "all" ? `'${String(s.getFullYear()).slice(2)}` : MON[s.getMonth()]) : "";
      out.push(group(Array.from({ length: len }, (_, k) => addDays(s, k)), label, `${MONL[s.getMonth()]} ${s.getFullYear()}`, { mode: "month", off: monthsBetween(t, s) }));
    }
    return out;
  };
  if (mode === "year") return months(r.dates[0], r.dates[r.dates.length - 1]);
  const from = r.dates[0];
  if (r.dates.length > 26 * 7) return months(from, t);
  const out: Slot[] = [];
  for (let mon = mondayOf(from); !before(t, mon); mon = addDays(mon, 7)) {
    const dates = Array.from({ length: 7 }, (_, k) => addDays(mon, k));
    const i = out.length;
    out.push(group(dates, i % 2 === 0 ? `${MON[mon.getMonth()]} ${mon.getDate()}` : "", `Week of ${MON[mon.getMonth()]} ${mon.getDate()}`, { mode: "week", off: daysBetween(mondayOf(t), mon) / 7 }));
  }
  return out;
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
  const inRange = new Set(r.tracked.map(keyOf));
  for (const g of O) {
    const fp = m.firstPlayed.get(g);
    if (fp == null) continue;
    const firstSeen = dayOf(fp);
    const clipBefore = (m.firstClip.get(g) ?? Infinity) < firstSeen.getTime();
    if (!clipBefore && keyOf(firstSeen) !== firstKey && inRange.has(keyOf(firstSeen))) {
      out.push({ g, kind: "new", kicker: "New", text: `First time playing ${name(g)}, ${fmt(T[g])} so far`, data: { end: lastDate } });
      break;
    }
  }

  if (mode !== "all") {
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

export interface Record_ {
  key: string;
  label: string;
  value: string;
  sub: string;
  g?: string;
  date?: Date;
}

/** personal bests inside the range, each one opens its day */
export function records(m: Model, r: Range): Record_[] {
  const out: Record_[] = [];
  const name = (g: string) => m.games.get(g)?.name ?? g;
  let big: { d: Date; v: number; g: string } | null = null;
  let long: { d: Date; s: Seg } | null = null;
  let late: { d: Date; e: number } | null = null;
  let clips: { d: Date; n: number } | null = null;
  let many: { d: Date; n: number } | null = null;
  let streak = { n: 0, end: null as Date | null };
  let run = 0;
  const todayKey = keyOf(m.today);
  for (const d of r.tracked) {
    const day = dayAt(m, d);
    const T = gameMinutes(day);
    const v = sum(Object.values(T));
    if (v > 0 && (!big || v > big.v)) big = { d, v, g: sortByTime(T)[0] };
    for (const s of day.games) if (!long || s.e - s.s > long.s.e - long.s.s) long = { d, s };
    const e = lastEnd(day);
    if (e != null && keyOf(d) !== todayKey && (!late || e > late.e)) late = { d, e };
    if (day.clips.length && (!clips || day.clips.length > clips.n)) clips = { d, n: day.clips.length };
    const k = Object.keys(T).length;
    if (k > 1 && (!many || k > many.n)) many = { d, n: k };
    run = v > 0 ? run + 1 : 0;
    if (run > streak.n) streak = { n: run, end: d };
  }
  if (big) out.push({ key: "big", label: "Biggest day", value: fmt(big.v), sub: `${dstr(big.d)}, mostly ${name(big.g)}`, g: big.g, date: big.d });
  if (long) out.push({ key: "long", label: "Longest session", value: fmt(long.s.e - long.s.s), sub: `${name(long.s.g)}, ${dstr(long.d)}`, g: long.s.g, date: long.d });
  if (streak.n >= 2 && streak.end) {
    out.push({ key: "streak", label: "Days in a row", value: String(streak.n), sub: `ending ${dstr(streak.end)}`, date: streak.end });
  }
  if (late && late.e >= 16 * 60) out.push({ key: "late", label: "Latest night", value: clock(late.e), sub: dstr(late.d), date: late.d });
  if (clips) out.push({ key: "clips", label: "Most clips in a day", value: String(clips.n), sub: dstr(clips.d), date: clips.d });
  if (many) out.push({ key: "many", label: "Most games in a day", value: String(many.n), sub: dstr(many.d), date: many.d });
  return out;
}

/** minutes per weekday (monday first) and hour (06:00 first) */
export function rhythm(m: Model, dates: Date[]): number[][] {
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const date of dates) {
    const row = grid[(date.getDay() + 6) % 7];
    for (const s of dayAt(m, date).games) {
      for (let h = Math.floor(s.s / 60); h < 24 && h * 60 < s.e; h++) {
        const o = Math.min(s.e, (h + 1) * 60) - Math.max(s.s, h * 60);
        if (o > 0) row[h] += o;
      }
    }
  }
  return grid;
}

/** minutes per hour of the day, 06:00 first */
export function hourProfile(m: Model, dates: Date[]): number[] {
  const grid = rhythm(m, dates);
  return Array.from({ length: 24 }, (_, h) => sum(grid.map((r) => r[h])));
}

export interface GameStat {
  g: string;
  minutes: number;
  sessions: number;
  clips: number;
  longest: number;
  days: number;
  /** last day played inside the range */
  last: Date;
}

export function gameStats(m: Model, r: Range): GameStat[] {
  const o = new Map<string, GameStat>();
  for (const d of r.tracked) {
    const day = dayAt(m, d);
    const seen = new Set<string>();
    for (const s of day.games) {
      let x = o.get(s.g);
      if (!x) o.set(s.g, (x = { g: s.g, minutes: 0, sessions: 0, clips: 0, longest: 0, days: 0, last: d }));
      x.minutes += s.e - s.s;
      // a session over 06:00 is two pieces, the second one starts at minute 0
      if (s.s > 0) x.sessions++;
      x.longest = Math.max(x.longest, s.e - s.s);
      x.last = d;
      if (!seen.has(s.g)) {
        seen.add(s.g);
        x.days++;
      }
    }
    for (const c of day.clips) {
      if (!c.g) continue;
      let x = o.get(c.g);
      if (!x) o.set(c.g, (x = { g: c.g, minutes: 0, sessions: 0, clips: 0, longest: 0, days: 0, last: d }));
      x.clips++;
    }
  }
  for (const x of o.values()) x.sessions = Math.max(x.sessions, x.minutes > 0 ? 1 : 0);
  return [...o.values()].sort((a, b) => b.minutes - a.minutes || b.clips - a.clips);
}

export interface Together {
  id: string;
  /** game time while they were in the call */
  minutes: number;
  /** in a call together, playing or not */
  call: number;
  games: Record<string, number>;
  clips: number;
}

/** who was around: call time from the log, clips from the roster each clip saved */
export function together(m: Model, dates: Date[]): Together[] {
  const o = new Map<string, Together>();
  const get = (id: string) => {
    let x = o.get(id);
    if (!x) o.set(id, (x = { id, minutes: 0, call: 0, games: {}, clips: 0 }));
    return x;
  };
  for (const date of dates) {
    const day = dayAt(m, date);
    for (const c of day.calls) {
      for (const id of c.who) {
        if (id === m.me) continue;
        const x = get(id);
        x.call += c.e - c.s;
        for (const s of day.games) {
          const ov = Math.min(s.e, c.e) - Math.max(s.s, c.s);
          if (ov <= 0) continue;
          x.minutes += ov;
          x.games[s.g] = (x.games[s.g] ?? 0) + ov;
        }
      }
    }
    for (const c of day.clips) for (const id of c.people) if (id !== m.me) get(id).clips++;
  }
  return [...o.values()].filter((x) => m.people.has(x.id)).sort((a, b) => b.minutes - a.minutes || b.clips - a.clips || b.call - a.call);
}

/** whether a game was played on each of the n days ending at `end` */
export function playedOn(m: Model, g: string, end: Date, n: number): boolean[] {
  return Array.from({ length: n }, (_, i) => dayAt(m, addDays(end, i - n + 1)).games.some((s) => s.g === g));
}

/** the dates a range covers, for under its name: "Dec 7 to 13", "Jan 1 to Dec 31, 2026" */
export function rangeSpan(m: Model, mode: Mode, r: Range): string {
  const a = r.dates[0];
  const b = r.dates[r.dates.length - 1];
  if (mode === "day") return `${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][a.getDay()]}, ${MONL[a.getMonth()]} ${a.getDate()}, ${a.getFullYear()}`;
  if (mode === "all") return m.first ? `since ${dlong(m.first)}` : "";
  const end = a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear() ? String(b.getDate()) : `${MON[b.getMonth()]} ${b.getDate()}`;
  return `${MON[a.getMonth()]} ${a.getDate()} to ${end}, ${b.getFullYear()}`;
}

/** the offset in `mode` whose range holds `d`, so switching modes keeps the same stretch in view */
export function offFor(m: Model, mode: Mode, d: Date): number {
  const t = m.today;
  if (mode === "day") return Math.max(0, daysBetween(t, d));
  if (mode === "week") return Math.max(0, Math.round(daysBetween(mondayOf(t), mondayOf(d)) / 7));
  if (mode === "month") return Math.max(0, monthsBetween(t, d));
  if (mode === "year") return Math.max(0, t.getFullYear() - d.getFullYear());
  return 0;
}
