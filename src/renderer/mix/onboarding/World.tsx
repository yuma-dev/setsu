import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, type PointerEvent as ReactPointer, type ReactNode, type MutableRefObject } from "react";

// things and the cables between them. every step only says where things are, they travel there from
// wherever they were, so nothing fades into the next step with the result already in it.
// positions are 0 to 1 over the box, one frame loop moves the dom nodes and draws all cables

type Side = "l" | "r" | "t" | "b" | "c" | "tl" | "tr";
export interface Place {
  x?: number;
  y?: number;
  /** sits on another thing instead, px from that side */
  at?: [id: string, side: Side, dx?: number, dy?: number];
  s?: number;
  /** px, up to 1 is a part of the box. without it the content decides */
  w?: number;
  h?: number;
  /** 1 */
  o?: number;
  /** ms */
  delay?: number;
  /** jumps there and lands, instead of gliding */
  hop?: boolean;
  /** the first time it falls in from above */
  drop?: boolean;
  /** the first time it is the i-th of n pieces of this thing, which is gone then */
  out?: [id: string, i: number, n: number];
}
export interface Signal {
  color: string;
  level: number;
  /** hiss, never pauses like a voice does */
}
export type End = [id: string, side: Side, shift?: number];
export interface Cable {
  id: string;
  from: End;
  to: End;
  signal: Signal[];
  dim?: boolean;
  delay?: number;
}
export interface Thing {
  id: string;
  body: ReactNode;
  z?: number;
}

interface Body {
  el: HTMLElement | null;
  w: number;
  h: number;
  x: number;
  y: number;
  s: number;
  o: number;
  tilt: number;
  squash: number;
  from: { x: number; y: number; s: number; o: number; w: number; h: number };
  to: Place | null;
  key: string;
  start: number;
  held: boolean;
}
interface Plug {
  end: End;
  was: End | null;
  start: number;
}
interface Line {
  cable: Cable;
  a: Plug;
  b: Plug;
  born: number;
  gone: number;
}

const GLIDE = 720;
const GRAVITY = 1400;
const ease = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
const clamp = (p: number) => Math.max(0, Math.min(1, p));
const DIR: Record<Side, [number, number]> = { l: [-1, 0], r: [1, 0], t: [0, -1], b: [0, 1], c: [0, 0], tl: [-1, -1], tr: [1, -1] };
// speech like, fixed per tick, so a tick keeps its size while it travels
const voice = (n: number) => 0.3 + 0.7 * Math.abs(Math.sin(n * 1.7) * 0.6 + Math.sin(n * 0.61) * 0.4);
const talks = (n: number) => Math.sin(n * 0.13) + Math.sin(n * 0.047) > -0.55;

interface Grip {
  /** targets are ids of things. null = let go somewhere else */
  drag(e: ReactPointer, id: string, targets: string[], drop: (target: string | null) => void): void;
}
const GripContext = createContext<Grip>({ drag() {} });
export const useGrip = () => useContext(GripContext);

/** for guide.ts, px from the top left of the box */
export interface Stage {
  box: HTMLElement;
  /** what floats: a copy of a thing, a fader's handle or a pointer. null = nothing */
  ghost(of: Element | "handle" | "tap" | null): void;
  /** where it is, how much of it shows, its size, and the way it came */
  float(x: number, y: number, o: number, s: number, trail: [number, number][]): void;
  /** where a place is, px */
  point(p: Place): [number, number];
  /** marks where it lands */
  hint(id: string | null): void;
}

export default function World({ things, places, cables, stage, children }: { things: Thing[]; places: Record<string, Place>; cables: Cable[]; stage: MutableRefObject<Stage | null>; children?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const trail = useRef<{ way: [number, number][]; o: number }>({ way: [], o: 0 });
  const bodies = useRef(new Map<string, Body>());
  const lines = useRef(new Map<string, Line>());
  const size = useRef({ w: 1, h: 1, k: 1 });
  const still = useMemo(() => matchMedia("(prefers-reduced-motion: reduce)").matches, []);
  const paint = useRef<(now: number) => void>(() => {});

  const body = (id: string) => {
    let b = bodies.current.get(id);
    if (!b) {
      b = { el: null, w: 0, h: 0, x: 0, y: 0, s: 0.6, o: 0, tilt: 0, squash: 0, from: { x: 0, y: 0, s: 0.6, o: 0, w: 0, h: 0 }, to: null, key: "", start: 0, held: false };
      bodies.current.set(id, b);
    }
    return b;
  };
  const edge = (id: string, side: Side, shift = 0): [number, number] => {
    const b = body(id);
    const [dx, dy] = DIR[side];
    return [b.x + ((dx / 2 + (dy ? shift : 0)) * b.w) * b.s, b.y + ((dy / 2 + (dx ? shift : 0)) * b.h) * b.s];
  };
  const target = (p: Place): [number, number] => {
    if (!p.at) return [(p.x ?? 0.5) * size.current.w, (p.y ?? 0.5) * size.current.h];
    const [x, y] = edge(p.at[0], p.at[1]);
    return [x + (p.at[2] ?? 0) * size.current.k, y + (p.at[3] ?? 0) * size.current.k];
  };

  const wide = (n: number) => (n <= 1 ? n * size.current.w : n * size.current.k);
  const high = (n: number) => (n <= 1 ? n * size.current.h : n * size.current.k);

  paint.current = (now) => {
    const { w, h } = size.current;
    // riders after what they sit on, or they lag a frame behind it
    const order = [...bodies.current.values()].sort((a, b) => Number(!!a.to?.at) - Number(!!b.to?.at));
    for (const b of order) {
      if (!b.el) continue;
      if (!b.held && b.to) {
        const [tx, ty] = target(b.to);
        const wait = b.start + (still ? 0 : (b.to.delay ?? 0));
        b.tilt = 0;
        b.squash = 0;
        if (b.to.hop && !still) {
          const top = Math.min(b.from.y, ty) - (b.from.y < -10 ? 0 : 46);
          const up = Math.sqrt((2 * Math.max(0, b.from.y - top)) / GRAVITY);
          const air = up + Math.sqrt((2 * Math.max(1, ty - top)) / GRAVITY);
          const t = Math.max(0, (now - wait) / 1000);
          const p = clamp(t / air);
          b.x = b.from.x + (tx - b.from.x) * p;
          b.y = p >= 1 ? ty : top + (GRAVITY / 2) * (t - up) ** 2;
          b.s = b.from.s + ((b.to.s ?? 1) - b.from.s) * p;
          b.o = clamp(b.from.o + p * 4);
          if (p < 1) b.tilt = Math.sin(p * Math.PI) * 16 * Math.sign(tx - b.from.x);
          else if (t - air < 0.2) b.squash = Math.sin(((t - air) / 0.2) * Math.PI) * 0.16;
        } else {
          const p = still ? 1 : ease(clamp((now - wait) / GLIDE));
          b.x = b.from.x + (tx - b.from.x) * p;
          b.y = b.from.y + (ty - b.from.y) * p;
          b.s = b.from.s + ((b.to.s ?? 1) - b.from.s) * p;
          b.o = b.from.o + ((b.to.o ?? 1) - b.from.o) * p;
          // real size, not scale: what is written on it keeps its size
          if (b.to.w && b.to.h) {
            b.w = b.from.w + (wide(b.to.w) - b.from.w) * p;
            b.h = b.from.h + (high(b.to.h) - b.from.h) * p;
            b.el.style.width = b.w.toFixed(1) + "px";
            b.el.style.height = b.h.toFixed(1) + "px";
          }
        }
      } else if (!b.held) {
        const p = still ? 1 : clamp((now - b.start) / 260);
        b.o = b.from.o * (1 - p);
        b.s = b.from.s * (1 - 0.3 * p);
      }
      b.el.style.opacity = b.o < 0.995 ? b.o.toFixed(3) : "";
      b.el.style.visibility = b.o < 0.01 ? "hidden" : "visible";
      b.el.style.transform = `translate(${b.x.toFixed(1)}px, ${b.y.toFixed(1)}px) translate(-50%, -50%) rotate(${b.tilt.toFixed(1)}deg) scale(${(b.s * (1 + b.squash)).toFixed(3)}, ${(b.s * (1 - b.squash)).toFixed(3)})`;
    }

    const g = canvas.current?.getContext("2d");
    if (!g) return;
    const dpr = devicePixelRatio || 1;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.lineCap = "round";
    const spot = (plug: Plug, delay: number): [number, number, number, number] => {
      const [x, y] = edge(...plug.end);
      const [dx, dy] = DIR[plug.end[1]];
      const p = still || !plug.was ? 1 : ease(clamp((now - plug.start - delay) / GLIDE));
      if (p >= 1 || !plug.was) return [x, y, dx, dy];
      const [ox, oy] = edge(...plug.was);
      // unplugged, over the others, back in
      return [ox + (x - ox) * p, oy + (y - oy) * p - Math.sin(p * Math.PI) * 50, dx, dy];
    };
    for (const [id, line] of lines.current) {
      const { cable } = line;
      const delay = cable.delay ?? 0;
      let grow = still ? 1 : ease(clamp((now - line.born - delay) / 600));
      if (line.gone) grow *= still ? 0 : 1 - ease(clamp((now - line.gone) / 280));
      if (line.gone && grow <= 0) {
        lines.current.delete(id);
        continue;
      }
      if (grow <= 0) continue;
      const [ax, ay, adx, ady] = spot(line.a, delay);
      const [bx, by, bdx, bdy] = spot(line.b, delay);
      const pull = Math.max(36, Math.hypot(bx - ax, by - ay) * 0.42);
      // a loose plug has no side, its cable leaves towards the other end
      const c1x = ax + adx * pull, c1y = ay + (adx || ady ? ady : Math.sign(by - ay)) * pull;
      const c2x = bx + bdx * pull, c2y = by + (bdx || bdy ? bdy : Math.sign(ay - by)) * pull;
      const at = (t: number): [number, number] => {
        const u = 1 - t;
        return [u * u * u * ax + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * bx, u * u * u * ay + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * by];
      };
      const N = 28;
      const pts: [number, number, number][] = [];
      let length = 0;
      for (let i = 0; i <= N; i++) {
        const [x, y] = at((i / N) * grow);
        if (i) length += Math.hypot(x - pts[i - 1][0], y - pts[i - 1][1]);
        pts.push([x, y, length]);
      }
      g.lineWidth = 2;
      g.strokeStyle = cable.dim ? "rgba(255,255,255,0.05)" : "rgba(255,255,255,0.13)";
      g.beginPath();
      pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.stroke();
      const sig = cable.signal;
      if (!sig.length || cable.dim) continue;
      const gap = 7;
      const run = still ? 0 : now * 0.075;
      const base = Math.floor(run / gap);
      let seg = 1;
      g.lineWidth = 3;
      for (let i = 0, d = run % gap; d < length; i++, d += gap) {
        while (seg < N && pts[seg][2] < d) seg++;
        const [x0, y0, d0] = pts[seg - 1];
        const [x1, y1, d1] = pts[seg];
        const f = d1 > d0 ? (d - d0) / (d1 - d0) : 0;
        const n = i - base;
        const s = sig[((n % sig.length) + sig.length) % sig.length];
        const loud = talks(n) ? voice(n) : 0.12;
        const tall = s.level * loud * 11 * clamp(Math.min(d, length - d) / 22);
        if (tall < 0.4) continue;
        const nx = -(y1 - y0) / (d1 - d0 || 1);
        const ny = (x1 - x0) / (d1 - d0 || 1);
        const x = x0 + (x1 - x0) * f;
        const y = y0 + (y1 - y0) * f;
        g.strokeStyle = s.color;
        g.beginPath();
        g.moveTo(x - nx * tall, y - ny * tall);
        g.lineTo(x + nx * tall, y + ny * tall);
        g.stroke();
      }
    }
    const { way, o } = trail.current;
    if (way.length) {
      g.lineWidth = 2;
      g.strokeStyle = `rgba(255,255,255,${o * 0.7})`;
      g.setLineDash([1, 8]);
      g.beginPath();
      way.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.stroke();
      g.setLineDash([]);
    }
  };

  // before the one below, places need the size
  useLayoutEffect(() => {
    const el = box.current!;
    const fit = () => {
      const [w, h] = [el.clientWidth, el.clientHeight];
      size.current = { w, h, k: h < 500 ? 0.8 : 1 };
      const dpr = devicePixelRatio || 1;
      canvas.current!.width = w * dpr;
      canvas.current!.height = h * dpr;
      for (const b of bodies.current.values()) if (b.el && !b.to?.w) [b.w, b.h] = [b.el.offsetWidth, b.el.offsetHeight];
      paint.current(performance.now());
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // what react says now becomes where things have to go
  useLayoutEffect(() => {
    const now = performance.now();
    for (const { id } of things) {
      const b = body(id);
      if (b.el && !places[id]?.w) [b.w, b.h] = [b.el.offsetWidth, b.el.offsetHeight];
    }
    const split = new Set<Body>();
    for (const [id, b] of bodies.current) {
      const to = places[id] ?? null;
      const key = to ? JSON.stringify([to.x, to.y, to.at, to.s, to.w, to.h, to.o]) : "";
      if (key === b.key) continue;
      const fresh = !b.key && b.o < 0.02;
      b.key = key;
      b.to = to;
      b.start = now;
      if (fresh && to) {
        // straight down onto where the bin will be, not where it still is
        const bin = to.drop && to.at && places[to.at[0]];
        const [x, y] = bin ? [target(bin)[0] + (to.at![2] ?? 0) * size.current.k, 0] : target(to);
        [b.x, b.y, b.s, b.o] = to.drop ? [x, -60, to.s ?? 1, 0] : [x, y, (to.s ?? 1) * 0.6, 0];
        if (to.w && to.h) [b.w, b.h] = [wide(to.w), high(to.h)];
        const whole = to.out && bodies.current.get(to.out[0]);
        if (whole?.o) {
          const [, i, n] = to.out!;
          [b.x, b.y, b.w, b.h, b.s, b.o] = [whole.x + ((i + 0.5) / n - 0.5) * whole.w * whole.s, whole.y, whole.w / n, whole.h, whole.s, 1];
          if (!places[to.out![0]]) split.add(whole);
        }
      }
      b.from = { x: b.x, y: b.y, s: b.s, o: b.o, w: b.w, h: b.h };
      b.el?.toggleAttribute("inert", !to);
    }
    for (const b of split) b.o = b.from.o = 0;
    const seen = new Set<string>();
    for (const cable of cables) {
      seen.add(cable.id);
      const line = lines.current.get(cable.id);
      if (!line || line.gone) {
        lines.current.set(cable.id, { cable, a: { end: cable.from, was: null, start: now }, b: { end: cable.to, was: null, start: now }, born: now, gone: 0 });
        continue;
      }
      line.cable = cable;
      for (const [plug, end] of [[line.a, cable.from], [line.b, cable.to]] as const) {
        // a piece of what it was in, it never got unplugged
        if (places[end[0]]?.out?.[0] === plug.end[0]) plug.was = null;
        else if (plug.end[0] !== end[0]) [plug.was, plug.start] = [plug.end, now];
        plug.end = end;
      }
    }
    for (const [id, line] of lines.current) if (!seen.has(id) && !line.gone) line.gone = now;
    if (still) paint.current(now);
  });

  // stops on its own when the window is hidden, nothing to do at all with reduced motion
  useEffect(() => {
    if (still) return;
    let frame = 0;
    const tick = (now: number) => {
      paint.current(now);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [still]);

  const release = (b: Body) => {
    b.held = false;
    b.from = { x: b.x, y: b.y, s: b.s, o: 1, w: b.w, h: b.h };
    b.start = performance.now();
  };
  useLayoutEffect(() => {
    let hinted: string | null = null;
    let size = 1;
    const hint = (id: string | null) => {
      if (id === hinted) return;
      if (hinted) body(hinted).el?.removeAttribute("data-hint");
      if (id) body(id).el?.setAttribute("data-hint", "true");
      hinted = id;
    };
    stage.current = {
      box: box.current!,
      hint,
      point: target,
      // also called when the whole thing closes, the box is gone by then
      ghost(of) {
        hint(null);
        trail.current = { way: [], o: 0 };
        const el = ghost.current;
        if (!el) return;
        el.inert = true;
        el.style.opacity = "0";
        el.dataset.kind = typeof of === "string" ? of : of ? "copy" : "";
        const copy = of instanceof HTMLElement ? of.firstElementChild?.cloneNode(true) : undefined;
        size = of instanceof HTMLElement ? of.getBoundingClientRect().width / (of.offsetWidth || 1) : 1;
        el.replaceChildren(...(copy ? [copy] : []));
      },
      float(x, y, o, s, way) {
        const el = ghost.current;
        if (!el) return;
        el.style.opacity = o.toFixed(3);
        el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%) scale(${(s * size).toFixed(3)})`;
        trail.current = { way, o };
      },
    };
  }, []);

  const grip = useMemo<Grip>(
    () => ({
      drag(e, id, targets, drop) {
        if (e.button) return;
        const b = body(id);
        const r = box.current!.getBoundingClientRect();
        const [sx, sy] = [e.clientX, e.clientY];
        const [ox, oy] = [b.x, b.y];
        let moved = false;
        let over: string | null = null;
        const stop = new AbortController();
        const mark = (next: string | null) => {
          if (next === over) return;
          if (over) body(over).el?.removeAttribute("data-over");
          if (next) body(next).el?.setAttribute("data-over", "true");
          over = next;
        };
        const end = (ok: boolean) => {
          stop.abort();
          const to = over;
          mark(null);
          if (!moved) return;
          release(b);
          // a drag is not a click on whatever is under it
          const eat = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
          window.addEventListener("click", eat, { capture: true, once: true });
          window.setTimeout(() => window.removeEventListener("click", eat, true), 0);
          if (ok) drop(to);
        };
        const on = (type: "pointermove" | "pointerup" | "pointercancel", run: (e: PointerEvent) => void) => window.addEventListener(type, run, { signal: stop.signal });
        on("pointermove", (m) => {
          if (!moved && Math.hypot(m.clientX - sx, m.clientY - sy) < 5) return;
          moved = b.held = true;
          b.x = ox + m.clientX - sx;
          b.y = oy + m.clientY - sy;
          b.tilt = 0;
          b.squash = 0;
          const [px, py] = [m.clientX - r.left, m.clientY - r.top];
          mark(
            targets.find((t) => {
              const o = body(t);
              return Math.abs(px - o.x) < (o.w * o.s) / 2 + 26 && Math.abs(py - o.y) < (o.h * o.s) / 2 + 16;
            }) ?? null,
          );
          if (still) paint.current(performance.now());
        });
        on("pointerup", () => end(true));
        on("pointercancel", () => end(false));
      },
    }),
    [],
  );

  return (
    <GripContext.Provider value={grip}>
      <div className="smo-world" ref={box}>
        <canvas ref={canvas} aria-hidden />
        {things.map((t) => (
          <div key={t.id} className="smo-thing" data-thing={t.id} style={{ zIndex: t.z ?? 1 }} ref={(el) => void (body(t.id).el = el)}>
            {t.body}
          </div>
        ))}
        {children}
        <div ref={ghost} className="smo-ghost" aria-hidden />
      </div>
    </GripContext.Provider>
  );
}
