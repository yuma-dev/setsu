// what the volume keys do and what one sees of it. the window around it, the keys and the darkening are
// main/mix/overlay.cjs, this only tells it where things are
import "@fontsource-variable/inter";
import { call, deck, loud as toBar, nowMix, watchMix } from "../engine";
import type { MixState } from "../model";
import { muteSource, setMix } from "../parts";
import type { OverlayPrefs } from "../useOverlay";
import { chip, clamp, icon, isleBody, mixes, safe, sources, stage, sync, tag, tagBody, tool, toolBody } from "./draw";
import { plan, type Places } from "./plan";
import { calm, during, jump, kick, send, type Values } from "./springs";
import "./overlay.css";

/** from the engine's "keys" line (openwave/src/keys.rs) and from overlay.cjs */
interface Message {
  key?: "up" | "down" | "mute";
  /** let go again */
  up?: boolean;
  shift?: boolean;
  loud?: Record<string, number>;
  front?: { source: string | null; name: string };
  open?: boolean;
  /** another look was picked */
  look?: boolean;
  width?: number;
  height?: number;
  prefs?: OverlayPrefs;
  mouse?: boolean;
}
type Area = [number, number, number, number];
interface Told {
  ready?: boolean;
  count?: number;
  near?: Area;
  hits?: Area[];
  held?: boolean;
  dark?: boolean;
  gone?: boolean;
}
declare global {
  interface Window {
    setsuOverlay: {
      prefs(): OverlayPrefs;
      save(patch: Partial<OverlayPrefs>): OverlayPrefs;
      on(receive: (m: Message) => void): void;
      tell(m: Told): void;
    };
  }
}
const bridge = window.setsuOverlay;

const STEP = 0.04;
const STAY = 2600;
// mute held this long starts the grey, and after as long again and more it is all of them
const HOLD = [160, 520];
const gain = (level: number) => level ** 1.75;

let state: MixState | null = null;
let prefs = bridge.prefs();
let [W, H] = [1000, 132];
let shown = false;
/** somewhere between the first press and the last pixel gone */
let there = false;
let hover = false;
let edit = false;
let pick = false;
let over: string | null = null;
let shift = false;
/** what it shows, back to the usual one with the next go */
let mix = "";
let sel = "";
let why: "" | "loud" | "front" | "you" = "";
let note = "";
let loudest: Record<string, number> = {};
let front: Message["front"];
/** the app in front, although its source was taken out of the overlay */
let guest = "";
let lastMuted = "";
let hold: { at: number; p: number } | null = null;
let held = false;
let drag: { id: string; x: number; y: number; live: boolean } | null = null;
let sort: { id: string; dx: number; dy: number; slots: [number, number][]; order: string[] } | null = null;

const source = (id: string) => state?.sources.find((s) => s.id === id);
const mixNow = () => state?.mixes.find((m) => m.id === mix);
const isFirst = () => mix === state?.mixes[0]?.id;

// what the hand or the key just did. what the engine says right after is from before
const mine = new Map<string, { v: number | boolean; until: number }>();
function claim(key: string, v: number | boolean) {
  mine.set(key, { v, until: performance.now() + 700 });
  window.setTimeout(() => shown && go(), 720);
}
function seen<T extends number | boolean>(key: string, engine: T): T {
  const m = mine.get(key);
  if (m && performance.now() < m.until) return m.v as T;
  mine.delete(key);
  return engine;
}
const level = (id: string) => seen("level" + id + mix, source(id)?.sends[mix]?.level ?? 0);
const isMuted = (id: string) => seen("mute" + id, source(id)?.muted ?? false);
const allMuted = () => seen("all" + mix, mixNow()?.muted ?? false);

// one on the way per slider and the newest after it, a held key is 30 a second
const flying = new Map<string, number | null>();
async function tellLevel(id: string, first: number) {
  const to = mix;
  const key = id + "\n" + to;
  if (flying.has(key)) return void flying.set(key, first);
  for (let v: number | null = first; v !== null; v = flying.get(key) ?? null) {
    flying.set(key, null);
    await deck("setChannel", { id, mixes: [{ id: to, level: Math.round(v * 100) }] }).catch(() => undefined);
  }
  flying.delete(key);
}
function setLevel(id: string, to: number) {
  const v = Math.round(clamp(to) * 100) / 100;
  claim("level" + id + mix, v);
  void tellLevel(id, v);
  if (isMuted(id)) mute(id, false);
  if (allMuted()) muteAll(false);
  go();
}
function mute(id: string, on: boolean) {
  claim("mute" + id, on);
  lastMuted = on ? id : "";
  void muteSource(source(id)!, on).catch(() => undefined);
}
function muteAll(on: boolean) {
  claim("all" + mix, on);
  void setMix(mixNow()!, { muted: on }).catch(() => undefined);
}

/** in this mix, in the order the user gave them here. all is with the ones taken out, editing shows
 * them where they were */
function members(all = false): string[] {
  const order = prefs.order[mix] ?? [];
  const at = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const ids = sort?.order ?? (state?.sources ?? []).filter((s) => s.sends[mix] && !s.sends[mix].muted).map((s) => s.id).sort((a, b) => at(a) - at(b));
  return all ? ids : ids.filter((id) => !isOut(id));
}
const isOut = (id: string) => (prefs.off[mix] ?? []).includes(id) && id !== guest;

// while mute is held the grey runs through, let go early it runs back
const quiet = (i: number, n: number, id: string) => {
  const wave = (hold?.p ?? 0) > (i + 0.6) / (n + 0.2);
  return allMuted() ? !wave : isMuted(id) || wave;
};

let tagWide = 60;
// where the pencil was when it was clicked. it turns into the check there, whatever the rest does
let pencil: number | null = null;
let was: string[] = [];
const hide = (p: Places) => {
  for (const q of [...Object.values(p.sources), ...Object.values(p.mixes), p.isle, p.tag, p.tool]) Object.assign(q, { o: 0, x: q.x + p.out.x, y: q.y + p.out.y });
};
function look(): [Places, string[]] {
  const list = members(edit);
  const p = plan({ look: prefs.look, flip: prefs.place[prefs.look] === "b", W, H, mixes: state!.mixes, mix, list, sel, edit, pick, hover, over, chip, tagWide });
  if (edit && pencil !== null && prefs.look === "dock" && pencil > p.tool.x) {
    p.tool.x = pencil;
    // the dock stays as wide as it was with one open
    const half = pencil - 8 - W / 2;
    Object.assign(p.isle, { x: W / 2 - half, w: half * 2 });
  }
  list.forEach((id, i) => {
    const q = quiet(i, list.length, id);
    const out = isOut(id);
    Object.assign(p.sources[id], { lvl: level(id), m: q ? 1 : 0 }, out ? { o: 0.62 } : {});
    Object.assign(sources.get(id)!.d.dataset, { m: q, on: id === sel, ghost: out });
  });
  return [p, list];
}

/** everything on its way to where it belongs now */
function go(stagger = 0) {
  if (!state || !mixNow()) return;
  const [p, list] = look();
  if (!shown) hide(p);
  for (const [id, { b }] of sources) {
    const to = p.sources[id];
    if (!to) {
      if (b.p.x) send(b, { o: 0, s: 0.7, ...(prefs.look === "side" ? { x: b.p.x.to + p.out.x * 0.5 } : {}) });
      continue;
    }
    // a new one grows in where it belongs
    if (!was.includes(id) || !b.p.x) {
      const from: Values = { ...to, o: 0 };
      if (prefs.look === "side") from.x += p.out.x * 0.5;
      else from.s = 0.6;
      if (prefs.look === "strips") from.y += 26;
      jump(b, from);
    }
    if (sort?.id === id) {
      const { x: _x, y: _y, s: _s, ...rest } = to;
      send(b, rest);
    } else send(b, to, stagger * list.indexOf(id));
  }
  was = list;
  for (const [id, { b }] of mixes) send(b, p.mixes[id]);
  send(isleBody, p.isle);
  send(toolBody, p.tool);
  write(p.tag);
  stage.classList.toggle("editing", edit);
  stage.dataset.look = prefs.look;
  stage.style.setProperty("--gx", prefs.place[prefs.look] === "b" ? "100%" : "0%");
  tool.dataset.on = String(edit);
  const mark = edit ? "check" : "pencil";
  if (tool.dataset.icon !== mark) {
    tool.dataset.icon = mark;
    tool.innerHTML = icon(mark, 14);
  }
  if (shown) report(p, list);
}

/** out of sight at the place it comes in from. the look or the screen can be another than last time */
function begin() {
  const [p, list] = look();
  hide(p);
  for (const [id, { b }] of sources) {
    if (p.sources[id]) jump(b, p.sources[id]);
    else if (b.p.x) jump(b, { o: 0 });
  }
  for (const [id, { b }] of mixes) jump(b, p.mixes[id]);
  for (const [b, to] of [[isleBody, p.isle], [toolBody, p.tool], [tagBody, { ...p.tag, w: tagWide }]] as const) jump(b, to);
  was = list;
}

function report(p: Places, list: string[]) {
  const main = [...(pick ? [] : list.map((id) => p.sources[id])), ...(pick || prefs.look === "strips" ? Object.values(p.mixes) : [])];
  if (!main.length) return bridge.tell({ near: [0, 0, 0, 0], hits: [] });
  const area = (q: Values, by: number): Area => [q.x - by, q.y - by, q.x + q.w + by, q.y + q.h + by];
  const hits = main.map((q) => area(q, 4));
  if (p.tool.o) hits.push(area({ ...p.tool, w: 30, h: 30 }, 2));
  if (tag.dataset.go === "true") hits.push(area({ x: p.tag.x - tagWide * p.tag.a, y: p.tag.y, w: tagWide, h: 26 }, 2));
  const [left, top] = [Math.min(...main.map((q) => q.x)), Math.min(...main.map((q) => q.y))];
  const [right, bottom] = [Math.max(...main.map((q) => q.x + q.w)), Math.max(...main.map((q) => q.y + q.h))];
  bridge.tell({ near: [left - 44, top - 40, right + 46, bottom + 44], hits });
}

// the line under it says why this one, and with the mouse on it which mix it is
let wrote = "";
function write(place: Values) {
  const m = mixNow()!;
  const chooser = `<b style="color:${m.color}">${icon(m.icon, 13)}</b>${safe(m.name)}${icon("down", 13)}`;
  let text = "";
  if (pick) text = "Pick a mix";
  else if (edit) text = "Drag to sort";
  else if (note) text = safe(note);
  else if (allMuted()) text = icon("off", 12) + (isFirst() ? "All muted" : safe(m.name) + " is muted") + ". Hold mute to undo";
  // another mix than the one you hear always says so
  else if (prefs.look !== "strips" && (hover || !isFirst())) text = chooser;
  else if (why === "front") text = "<kbd>Shift</kbd>" + safe(front?.name || "App in front");
  else if (why === "loud") text = icon("loud", 12) + "Loudest";
  tag.dataset.go = String(text === chooser);
  if (text !== wrote) {
    for (const old of tag.querySelectorAll("span:not(.out)")) {
      old.className = "out";
      window.setTimeout(() => old.remove(), 240);
    }
    wrote = text;
    if (text) {
      const s = document.createElement("span");
      s.className = "in";
      s.innerHTML = text;
      tag.append(s);
      // reading it also lays it out, the class below then has something to move from
      tagWide = s.offsetWidth;
      s.className = "";
    }
  }
  send(tagBody, { ...place, w: tagWide, o: text ? place.o : 0 });
}

let bye = 0;
let touched = 0;
function wake() {
  clearTimeout(bye);
  touched = performance.now();
  bye = window.setTimeout(leave, STAY);
  if (shown) return;
  pick = edit = false;
  mix = state!.mixes.some((m) => m.id === prefs.mix) ? prefs.mix : state!.mixes[0].id;
  choose();
  if (!there) begin();
  shown = there = true;
  bridge.tell({ dark: true, count: members().length });
  go(26);
  void meters();
}
function leave() {
  // somebody who walked off in the middle of editing does not want it there for good
  const editing = edit && performance.now() - touched < 30000;
  if (drag || sort || hold || hover || editing) return void (bye = window.setTimeout(leave, 900));
  shown = pick = edit = false;
  bridge.tell({ dark: false });
  go(18);
}
during.rest = () => {
  if (shown || !there) return;
  there = false;
  bridge.tell({ gone: true });
};

/** which source the keys turn */
function choose() {
  note = guest = "";
  const list = members();
  if (shift && front?.name) {
    const s = state!.sources.find((o) => o.id === front!.source || o.device === front!.source);
    const inside = !!s && !!s.sends[mix] && !s.sends[mix].muted;
    if (inside && !list.includes(s.id)) guest = s.id;
    sel = inside ? s.id : "";
    why = "front";
    if (!inside) note = s ? `${front.name} plays in ${s.name}, that is not in ${mixNow()!.name}` : `${front.name} does not play through Setsu`;
    return;
  }
  const of = (id: string) => (isMuted(id) ? 0 : (loudest[id] ?? 0) * gain(level(id)));
  const top = [...list].sort((a, b) => of(b) - of(a))[0];
  const heard = !!top && of(top) > 0.0003;
  // nothing plays: the one from last time, or the one for everything else
  sel = heard ? top : list.includes(sel) ? sel : list.find((id) => source(id)?.isDefault) ?? list[0] ?? "";
  why = heard ? "loud" : "";
}
function take(id: string) {
  sel = id;
  why = "you";
  note = "";
}

function step(by: number) {
  pick = edit = false;
  const fresh = !shown;
  wake();
  if (!sel) return go();
  const before = level(sel);
  setLevel(sel, before + by);
  if (fresh || calm.matches) return;
  // a small nudge, and a bump when there is nothing left
  const { p } = sources.get(sel)!.b;
  const up = prefs.look === "strips";
  if ((before >= 1 && by > 0) || (before <= 0 && by < 0)) p[up ? "y" : "x"].s += (up ? -1 : 1) * Math.sign(by) * 150;
  else if (prefs.look !== "side") p.s.s += 0.35;
}
function muteDown() {
  if (hold) return;
  pick = edit = false;
  const fresh = !shown;
  wake();
  // pressed again to bring it back. it is silent now, so it is never the loudest
  if (fresh && !shift && lastMuted && isMuted(lastMuted) && members().includes(lastMuted)) {
    take(lastMuted);
    go();
  }
  held = false;
  hold = { at: performance.now(), p: 0 };
  kick();
}
function muteUp() {
  if (!hold) return;
  hold = null;
  if (!held) {
    if (allMuted()) muteAll(false);
    else if (sel) mute(sel, !isMuted(sel));
  }
  go();
}
during.before = (now) => {
  if (!hold || held) return false;
  const p = clamp((now - hold.at - HOLD[0]) / HOLD[1]);
  if (p === hold.p) return true;
  hold.p = p;
  if (p >= 1) {
    held = true;
    muteAll(!allMuted());
    hold.p = 0;
  }
  go();
  return true;
};

bridge.on((m) => {
  if (m.prefs) prefs = m.prefs;
  if (m.open) [W, H] = [m.width!, m.height!];
  if (m.loud) loudest = m.loud;
  if (m.front) front = m.front;
  if (!state) return;
  if (m.shift !== undefined && m.shift !== shift) {
    shift = m.shift;
    if (shown && !pick && !edit && !drag) choose();
  }
  if (m.look) {
    pick = edit = false;
    if (shown) go(18);
    wake();
  } else if (m.key === "mute") (m.up ? muteUp : muteDown)();
  else if (m.key) step(m.key === "up" ? STEP : -STEP);
  else if (m.mouse !== undefined && m.mouse !== hover) {
    hover = m.mouse;
    if (!hover) {
      pick = false;
      over = null;
    }
    if (!shown) return;
    go();
    wake();
  } else if (shown) go();
});

const on = (e: Event, what: string) => (e.target as Element).closest<HTMLElement>(what);
stage.addEventListener("pointerover", (e) => {
  if (!shown) return;
  const m = pick && on(e, ".mix");
  if (m && over !== m.dataset.mix) {
    over = m.dataset.mix!;
    go();
  }
  const s = on(e, ".src");
  if (s && !drag && !edit && !pick && s.dataset.id !== sel) {
    take(s.dataset.id!);
    go();
  }
});
const under = (id: string, e: PointerEvent) => {
  const { p } = sources.get(id)!.b;
  return p.vert.to ? 1 - (e.clientY - p.y.to - p.ty.to) / p.th.to : (e.clientX - p.x.to - p.tx.to) / p.tw.to;
};
stage.addEventListener("pointerdown", (e) => {
  if (!shown || e.button) return;
  wake();
  const chosen = on(e, ".mix");
  const off = on(e, ".off");
  const s = on(e, ".src");
  if (off) return takeOut(s!.dataset.id!);
  if (on(e, ".tool")) {
    edit = !edit;
    pencil = toolBody.p.x.to;
    pick = false;
    return go();
  }
  if (on(e, ".tag") && tag.dataset.go === "true") {
    pick = true;
    over = null;
    return go();
  }
  if (chosen) {
    mix = chosen.dataset.mix!;
    pick = false;
    over = null;
    choose();
    return go(24);
  }
  if (!s) {
    pick = false;
    return go();
  }
  e.preventDefault();
  const id = s.dataset.id!;
  const { b } = sources.get(id)!;
  if (edit) {
    if (isOut(id)) return;
    const order = members(true);
    sort = { id, dx: e.clientX - b.p.x.v, dy: e.clientY - b.p.y.v, slots: order.map((o) => [sources.get(o)!.b.p.x.to, sources.get(o)!.b.p.y.to]), order };
    b.p.s.to = 1.06;
  } else {
    // a drag works from the first pixel, even while it opens. a plain click on one that was still
    // closed just takes it, nobody aimed at a volume they could not see
    const live = id === sel && b.p.w.v > b.p.w.to * 0.6;
    take(id);
    drag = { id, x: e.clientX, y: e.clientY, live };
    during.held = b;
    if (live) setLevel(id, under(id, e));
    else go();
  }
  bridge.tell({ held: true });
  stage.setPointerCapture(e.pointerId);
  kick();
});
stage.addEventListener("pointermove", (e) => {
  if (drag) {
    if (!drag.live && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3) return;
    drag.live = true;
    return setLevel(drag.id, under(drag.id, e));
  }
  if (!sort) return;
  const axis = prefs.look === "side" ? 1 : 0;
  const pos = [e.clientX - sort.dx, e.clientY - sort.dy][axis];
  const { slots, id } = sort;
  const to = slots.reduce((best, s, i) => (Math.abs(pos - s[axis]) < Math.abs(pos - slots[best][axis]) ? i : best), 0);
  if (to !== sort.order.indexOf(id)) {
    sort.order = sort.order.filter((o) => o !== id);
    sort.order.splice(to, 0, id);
    go();
  }
  const { b } = sources.get(id)!;
  Object.assign(b.p[axis ? "y" : "x"], { v: pos, to: pos, s: 0 });
  b.fresh = true;
  kick();
});
const letGo = () => {
  if (!drag && !sort) return;
  if (sort) prefs = bridge.save({ order: { ...prefs.order, [mix]: sort.order } });
  drag = sort = null;
  during.held = undefined;
  bridge.tell({ held: false });
  go();
  wake();
};
stage.addEventListener("pointerup", letGo);
stage.addEventListener("pointercancel", letGo);
stage.addEventListener(
  "wheel",
  (e) => {
    const id = on(e, ".src")?.dataset.id;
    if (!id || edit || !shown) return;
    e.preventDefault();
    take(id);
    setLevel(id, level(id) + (e.deltaY < 0 ? STEP : -STEP));
    wake();
  },
  { passive: false },
);
function takeOut(id: string) {
  const out = prefs.off[mix] ?? [];
  const back = out.includes(id);
  // an empty overlay helps nobody
  if (!back && members().length < 2) return;
  prefs = bridge.save({ off: { ...prefs.off, [mix]: back ? out.filter((o) => o !== id) : [...out, id] } });
  guest = "";
  if (!members().includes(sel)) sel = members()[0];
  go();
}

// the engine is only asked while there is something to see
const heard = new Map<string, number>();
let asking = false;
async function meters() {
  if (asking) return;
  asking = true;
  while (shown) {
    try {
      const reply = await call({ cmd: "meters", reader: "overlay" }, true);
      const peaks = new Map<string, number>();
      for (const s of [...(reply.sources ?? []), ...(reply.mixes ?? [])]) if (s.id) peaks.set(s.id, Math.max(...(s.after ?? s.peak)));
      const list = members();
      list.forEach((id, i) => {
        const now = Math.max(quiet(i, list.length, id) ? 0 : peaks.get(id) ?? 0, (heard.get(id) ?? 0) * 0.8);
        heard.set(id, now);
        const { style } = sources.get(id)!.d;
        style.setProperty("--l", toBar(now).toFixed(3));
        style.setProperty("--m", toBar(now * gain(level(id))).toFixed(3));
      });
    } catch {
      /* engine away, the keys are windows' again in a moment */
    }
    await new Promise((done) => setTimeout(done, 33));
  }
  asking = false;
}

let ready = false;
const onTop = { source: (id: string) => sort?.id === id, mix: (id: string) => id === mix };
void document.fonts.load('600 12.5px "Inter Variable"');
watchMix(() => {
  const now = nowMix();
  state = now.state;
  const works = now.online && !!state?.mixes.length;
  if (works) {
    sync(state!, onTop);
    if (!mixNow()) mix = state!.mixes[0].id;
    if (!source(sel)) sel = "";
    if (shown) go();
  }
  if (works !== ready) bridge.tell({ ready: (ready = works) });
});
