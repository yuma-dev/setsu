// where everything belongs in the three looks: dock is one line at the top, strips a small mixer in the
// corner, side a list that slides in from the edge. "flip" is the other place each one can have
import type { Mix } from "../model";
import type { OverlayPrefs } from "../useOverlay";
import type { Values } from "./springs";

export interface Scene {
  look: OverlayPrefs["look"];
  flip: boolean;
  W: number;
  H: number;
  mixes: Mix[];
  mix: string;
  /** sources in order, left to right */
  list: string[];
  sel: string;
  edit: boolean;
  /** the mixes are shown to pick one */
  pick: boolean;
  hover: boolean;
  /** the mix under the mouse */
  over: string | null;
  chip(m: Mix): number;
  tagWide: number;
}
export interface Places {
  sources: Record<string, Values>;
  mixes: Record<string, Values>;
  isle: Values;
  tag: Values;
  tool: Values;
  /** it leaves the way it came */
  out: { x: number; y: number };
}

const ZERO: Values = {
  x: 0, y: 0, w: 46, h: 46, o: 0, s: 1, r: 23, card: 1, wash: 1, up: 0, edge: 0, lit: 0, tile: 0, from: 0, mh: 0, hw: 26, hh: 12, mt: 0, tx: 0, ty: 0, tw: 46, th: 46,
  to: 0, fr: 0, vert: 0, fo: 0.5, thumb: 0, ix: 23, iy: 23, is: 1, white: 1, nx: 46, ny: 23, no: 0, ns: 13, nw: 116, na: 0, vx: 30, vy: 23, vo: 0, vs: 15, va: 1,
};
const line = (list: number[], gap = 5) => list.reduce((sum, v) => sum + v + gap, -gap);

export function plan(s: Scene): Places {
  const tool: Values = { x: 0, y: 0, o: (s.hover || s.edit) && s.list.length && !s.pick ? 1 : 0, s: 1 };
  const made = { dock, strips, side }[s.look](s, tool);
  const { list, flip } = s;
  let isle = made.isle;
  if (!isle) {
    // keeps up with the others, for the way back to a dock
    const [a, z] = [made.sources[list[0]] ?? ZERO, made.sources[list[list.length - 1]] ?? ZERO];
    isle = { x: a.x, y: a.y, w: z.x + z.w - a.x, h: z.y + z.h - a.y, r: 20, o: 0 };
  }
  const out = s.look === "dock" ? { x: 0, y: flip ? 84 : -84 } : s.look === "strips" ? { x: 0, y: 44 } : { x: flip ? 130 : -130, y: 0 };
  return { ...made, isle, tool, out };
}

type Made = Pick<Places, "sources" | "mixes" | "tag"> & { isle?: Values };

// sources or mixes, never both. the mix waits in the line under the dock
function dock({ W, H, flip, mixes, mix, list, sel, edit, pick, over, chip }: Scene, tool: Values): Made {
  const y = flip ? H - 78 : 20;
  const top = y + 6;
  const ty = flip ? y - 34 : y + 66;
  const spell = (m: Mix) => mixes.length < 6 || m.id === (over ?? mix);
  const ws = list.map((id) => (id === sel && !edit ? 216 : 46));
  const mws = mixes.map((m) => (spell(m) ? chip(m) + 18 : 46));
  const wide = Math.max(46, line(pick ? mws : ws));
  const left = (W - wide) / 2;
  const isle = { x: left - 6, y, w: wide + 12, h: 58, r: 29, o: pick || list.length ? 1 : 0 };
  const made: Made = { sources: {}, mixes: {}, isle, tag: { x: W / 2, y: ty, a: 0.5, o: 1 } };
  let x = left;
  mixes.forEach((m, i) => {
    const act = m.id === mix ? 1 : 0;
    made.mixes[m.id] = pick
      ? { x, y: top, w: mws[i], h: 46, r: 23, o: 1, act, txt: spell(m) ? 1 : 0, from: 0, ix: 23, nx: 41 }
      : { x: W / 2 - 23, y: act ? ty - 11 : top, w: 46, h: 46, r: 23, o: 0, act, txt: 0, from: 0, ix: 23, nx: 41 };
    if (pick) x += mws[i] + 5;
  });
  x = (W - line(ws)) / 2;
  list.forEach((id, i) => {
    const w = ws[i];
    const on = id === sel && !edit;
    const open = on && !pick ? 1 : 0;
    made.sources[id] = {
      ...ZERO, x: pick ? W / 2 + (x + w / 2 - W / 2) * 0.55 - w * 0.35 : x, y: top, w: pick ? w * 0.7 : w, o: pick ? 0 : 1, tw: pick ? w * 0.7 : w,
      lit: 1, fo: on ? 0.95 : 0.9, no: open, vx: w - 17, vo: open,
    };
    x += w + 5;
  });
  tool.x = isle.x + isle.w + 8;
  tool.y = y + 14;
  return made;
}

function strips({ W, H, flip, mixes, mix, list, sel, chip, tagWide }: Scene, tool: Values): Made {
  const g = 7;
  const n = Math.max(1, list.length);
  const cw = Math.min(86, (W - 80) / n - g);
  const ch = 226;
  const total = n * cw + (n - 1) * g;
  const y = H - 22 - ch;
  const left = flip ? 22 : W - 22 - total;
  const chips = line(mixes.map((m) => (m.id === mix ? chip(m) : 36)));
  // next to the mixes if there is room
  const fits = total - chips > tagWide + 12;
  const low = flip && !fits;
  const made: Made = { sources: {}, mixes: {}, tag: { x: low ? 22 : left + total, y: fits ? y - 38 : y - 76, a: low ? 0 : 1, o: 1 } };
  let x = flip ? 22 : Math.min(left, W - 22 - chips);
  for (const m of mixes) {
    const act = m.id === mix ? 1 : 0;
    const w = act ? chip(m) : 36;
    made.mixes[m.id] = { x, y: y - 44, w, h: 36, r: 11, o: 1, act, txt: act, from: 0, ix: 18, nx: 34 };
    x += w + 5;
  }
  list.forEach((id, i) => {
    const on = id === sel;
    made.sources[id] = {
      ...ZERO, x: left + i * (cw + g), y, w: cw, h: ch, o: 1, r: 14, wash: 0, up: on ? 1 : 0.42, edge: on ? 1 : 0, mt: 1, tx: cw / 2 - 3.5, ty: 66, tw: 7, th: 104, to: 0.75, fr: 3.5,
      vert: 1, fo: 1, thumb: 1, ix: cw / 2, iy: 24, white: 0, nx: cw / 2, ny: 46, na: 0.5, no: 1, ns: 11.5, nw: cw - 10, vx: cw / 2, vy: ch - 26, va: 0.5, vo: 1, vs: on ? 21 : 16,
    };
  });
  tool.x = flip ? left + total + 8 : left - 38;
  tool.y = y + ch - 30;
  return made;
}

// the strips on their side, the glow comes from the edge of the screen it slid in from
function side({ W, H, flip, mixes, mix, list, sel, pick, over }: Scene, tool: Values): Made {
  const wide = 262;
  const more = pick ? 0 : 22;
  const g = 6;
  const n = Math.max(1, pick ? mixes.length : list.length);
  const h = Math.min(56, (H - 76 - more) / n - g);
  const top = Math.max(14, (H - n * (h + g) - more - 34) / 2);
  const from = (w: number) => (flip ? W - 22 - w : 22);
  const away = flip ? 120 : -120;
  const made: Made = { sources: {}, mixes: {}, tag: { x: flip ? W - 22 : 22, y: top + n * (h + g) + more + 4, a: flip ? 1 : 0, o: 1 } };
  let y = top;
  for (const id of list) {
    const on = id === sel;
    const w = on ? wide + 46 : wide;
    const hh = on ? h + 22 : h;
    const right = w - 18;
    made.sources[id] = {
      ...ZERO, x: from(w) + (pick ? away : 0), y, w, h: hh, o: pick ? 0 : 1, r: 14, wash: 0, from: on ? 1 : 0.45, edge: on ? 1 : 0, tile: 1, mh: 1, tx: 58, ty: hh * (on ? 0.66 : 0.68) - 3,
      tw: right - 58, th: on ? 8 : 6, to: 0.75, fr: 4, fo: 1, thumb: 1, hw: on ? 12 : 9, hh: on ? 26 : 20, ix: 29, iy: hh / 2, is: 0.95, white: 0, nx: 57, ny: hh * 0.32, no: 1,
      ns: on ? 14 : 12.5, nw: right - 104, vx: right, vy: hh * (on ? 0.31 : 0.32), vo: 1, vs: on ? 23 : 14,
    };
    y += hh + g;
  }
  y = top;
  for (const m of mixes) {
    const on = m.id === (over ?? mix);
    const w = on ? 226 : 200;
    made.mixes[m.id] = { x: from(w) + (pick ? 0 : away), y, w, h, r: 14, o: pick ? 1 : 0, act: m.id === mix ? 1 : 0, txt: 1, from: on ? 1 : 0.4, ix: 29, nx: 54 };
    y += h + g;
  }
  tool.x = flip ? W - 22 - wide - 84 : 22 + wide + 54;
  tool.y = top + 2;
  return made;
}
