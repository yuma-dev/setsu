// the things on screen: a pill or strip per source, a chip per mix. they sit at 0,0 and the springs
// place them, plan.ts knows where
import { icons } from "../../../../openwave/streamdeck/com.setsu.mix.sdPlugin/bin/icons.js";
import type { Mix, Source } from "../model";
import { body, drop, type Body, type Values } from "./springs";

export interface Thing {
  d: HTMLElement;
  b: Body;
  key: string;
}

export const stage = document.getElementById("stage")!;
// lucide, like the rest. icons.js only has what the deck needs
const more: Record<string, string> = {
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  loud: '<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>',
  off: '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/>',
};
export const icon = (name: string, size = 16, cls = "") =>
  `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${more[name] ?? (icons as Record<string, string>)[name] ?? icons.lines}</svg>`;
/** names come from the user */
export const safe = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const pen = document.createElement("canvas").getContext("2d")!;
/** how wide a mix is with its name */
export const chip = (m: Mix) => {
  pen.font = '600 12.5px "Inter Variable"';
  return Math.min(190, Math.ceil(pen.measureText(m.name).width) + 44);
};

export const el = (cls: string, html = "") => {
  const d = document.createElement("div");
  d.className = "b " + cls;
  d.innerHTML = html;
  stage.append(d);
  return d;
};
export const clamp = (v: number) => Math.max(0, Math.min(1, v));
const at = (d: HTMLElement, x: number, y: number, s = 1) => {
  d.style.transform = `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)${s === 1 ? "" : ` scale(${s.toFixed(4)})`}`;
};
const vis = (d: HTMLElement, o: number) => {
  d.style.opacity = String(clamp(o));
  d.style.visibility = o < 0.01 ? "hidden" : "visible";
};
const box = (d: HTMLElement, w: number, h: number, r?: number) => {
  d.style.width = Math.max(0, w) + "px";
  d.style.height = Math.max(0, h) + "px";
  if (r !== undefined) d.style.borderRadius = Math.max(0, r) + "px";
};
const vars = (d: HTMLElement, o: Values) => {
  for (const k in o) d.style.setProperty("--" + k, o[k].toFixed(3));
};
const blend = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
const rgb = (a: number[]) => `rgb(${a.map(Math.round)})`;

function drawSource(s: Source, front: (id: string) => boolean): Omit<Thing, "key"> {
  const d = el(
    "src",
    `<div class="card"><div class="wash"></div><div class="up"></div><div class="from"></div><div class="mt"></div><div class="mt"></div><div class="mh"></div><div class="trk"></div><div class="fill"></div></div>
    <div class="tile"></div><div class="edge"></div><div class="thumb"></div><div class="ico">${icon(s.icon, 18, "yes")}${icon("off", 18, "no")}</div><div class="nm">${safe(s.name)}</div><div class="num"></div>
    <button class="off" aria-label="Take out or put back">${icon("x", 12)}</button>`,
  );
  d.dataset.id = s.id;
  d.style.setProperty("--tint", s.color);
  const [card, tile, , thumb, ico, name, num] = d.children as unknown as HTMLElement[];
  const [, , , left, right, under, track, fill] = card.children as unknown as HTMLElement[];
  const color = [1, 3, 5].map((i) => parseInt(s.color.slice(i, i + 2), 16));
  const b = body((g) => {
    at(d, g.x, g.y, g.s);
    box(d, g.w, g.h, g.r);
    vis(d, g.o);
    d.style.zIndex = front(s.id) ? "5" : "1";
    // muted goes grey, colour by colour
    const on = 1 - g.m;
    vars(d, { card: g.card, wash: g.wash * on, up: g.up * (1 - 0.75 * g.m), edge: g.edge * (1 - 0.6 * g.m), from: g.from * (1 - 0.75 * g.m), tile: g.tile * on, mh: g.mh * on, mt: g.mt * on });
    const l = clamp(g.lvl);
    const [fw, fh] = [g.tw * (1 - (1 - l) * (1 - g.vert)), g.th * (1 - (1 - l) * g.vert)];
    at(track, g.tx, g.ty);
    box(track, g.tw, g.th, g.fr);
    track.style.opacity = String(g.to);
    at(fill, g.tx, g.ty + g.th - fh);
    box(fill, fw, fh, g.fr);
    vars(fill, { fo: g.fo, dark: g.lit * on });
    fill.style.background = rgb(blend(color, [98, 98, 110], g.m));
    thumb.style.opacity = String(g.thumb);
    box(thumb, g.hw, g.hh);
    at(thumb, g.tx + g.tw * (g.vert * 0.5 + (1 - g.vert) * l) - g.hw / 2, g.ty + g.th * (g.vert * (1 - l) + (1 - g.vert) * 0.5) - g.hh / 2);
    at(under, g.tx, g.ty + g.th + 5);
    box(under, g.tw, 2);
    at(left, g.tx - 10, g.ty);
    box(left, 3, g.th);
    at(right, g.tx + g.tw + 7, g.ty);
    box(right, 3, g.th);
    at(tile, g.ix - 16, g.iy - 16);
    at(ico, g.ix, g.iy, g.is);
    ico.style.color = rgb(blend(blend(color, [255, 255, 255], g.white), [150, 150, 160], g.m));
    name.style.opacity = String(g.no);
    name.style.fontSize = g.ns + "px";
    name.style.maxWidth = Math.max(0, g.nw) + "px";
    name.style.transform = `translate(${g.nx}px,${g.ny}px) translate(${-100 * g.na}%,-50%)`;
    num.style.opacity = String(g.vo);
    num.style.fontSize = g.vs + "px";
    num.style.transform = `translate(${g.vx}px,${g.vy}px) translate(${-100 * g.va}%,-50%)`;
    const text = String(Math.round(l * 100));
    if (num.textContent !== text) num.textContent = text;
  });
  return { d, b };
}

function drawMix(m: Mix, front: (id: string) => boolean): Omit<Thing, "key"> {
  const d = el("mix", `<span class="g"></span><span class="i">${icon(m.icon, 17)}</span><span class="t">${safe(m.name)}</span>`);
  const [, i, t] = d.children as unknown as HTMLElement[];
  d.dataset.mix = m.id;
  d.style.setProperty("--tint", m.color);
  const b = body((g) => {
    at(d, g.x, g.y);
    box(d, g.w, g.h, g.r);
    vis(d, g.o);
    vars(d, { act: g.act, txt: g.txt, from: g.from });
    i.style.left = g.ix - 8.5 + "px";
    t.style.left = g.nx + "px";
    d.style.zIndex = front(m.id) ? "3" : "2";
  });
  return { d, b };
}

export const sources = new Map<string, Thing>();
export const mixes = new Map<string, Thing>();
/** new ones, new names and colours, and what is gone */
export function sync(state: { sources: Source[]; mixes: Mix[] }, onTop: { source(id: string): boolean; mix(id: string): boolean }) {
  keep(sources, state.sources, (s) => drawSource(s, onTop.source));
  keep(mixes, state.mixes, (m) => drawMix(m, onTop.mix));
}
function keep<T extends { id: string; icon: string; name: string; color: string }>(map: Map<string, Thing>, list: T[], make: (t: T) => Omit<Thing, "key">) {
  const keyOf = (t: T) => [t.icon, t.name, t.color].join("\n");
  for (const [id, old] of map) {
    const now = list.find((l) => l.id === id);
    if (now && keyOf(now) === old.key) continue;
    old.d.remove();
    drop(old.b);
    map.delete(id);
    if (!now) continue;
    const next = { ...make(now), key: keyOf(now) };
    // stands where the old one stood
    next.b.p = old.b.p;
    next.b.fresh = true;
    map.set(id, next);
  }
  for (const l of list) if (!map.has(l.id)) map.set(l.id, { ...make(l), key: keyOf(l) });
}

const isle = el("isl");
export const isleBody = body((g) => {
  at(isle, g.x, g.y);
  box(isle, g.w, g.h, g.r);
  vis(isle, g.o);
});
export const tag = el("tag");
export const tagBody = body((g) => {
  at(tag, g.x - g.w * g.a, g.y);
  tag.style.width = g.w + "px";
  vis(tag, g.o);
});
export const tool = el("tool");
export const toolBody = body((g) => {
  at(tool, g.x, g.y, g.s);
  vis(tool, g.o);
});
