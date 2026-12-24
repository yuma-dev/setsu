import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

// one spring for everything on the page. a new target only bends the way a thing is already on, so
// nothing jumps when somebody clicks again halfway

export type Values = Record<string, number>;
interface Body {
  p: Record<string, { v: number; s: number; to: number }>;
  draw(v: Values): void;
  end?(): void;
}

const calm = matchMedia("(prefers-reduced-motion: reduce)");
const alive = new Set<Body>();
let last = 0;
let running = false;

// one letter names go 0 to 1, the longer ones are pixels. "v" is a volume, it has to stay under the hand
const fine = (key: string) => key.length === 1;
const stiff = (key: string) => (key === "v" ? [620, 44] : [340, 31]);
const show = (b: Body) => b.draw(Object.fromEntries(Object.entries(b.p).map(([k, q]) => [k, q.v])));

function tick(now: number) {
  const dt = Math.min(0.04, Math.max(0, (now - last) / 1000));
  last = now;
  for (const b of alive) {
    let busy = false;
    for (const key in b.p) {
      const q = b.p[key];
      if (q.v === q.to && !q.s) continue;
      if (calm.matches) {
        q.v = q.to;
        q.s = 0;
        continue;
      }
      const [k, c] = stiff(key);
      for (let i = 0; i < 6; i++) {
        q.s += (((q.to - q.v) * k - q.s * c) * dt) / 6;
        q.v += (q.s * dt) / 6;
      }
      const small = fine(key) ? 0.001 : 0.08;
      if (Math.abs(q.to - q.v) < small && Math.abs(q.s) < small * 10) {
        q.v = q.to;
        q.s = 0;
      } else busy = true;
    }
    show(b);
    if (busy) continue;
    alive.delete(b);
    b.end?.();
  }
  running = alive.size > 0;
  if (running) requestAnimationFrame(tick);
}

function send(b: Body, target: Values, now: boolean) {
  let moved = false;
  for (const key in target) {
    const q = b.p[key];
    if (!q || now) b.p[key] = { v: target[key], s: 0, to: target[key] };
    else if (q.to !== target[key]) q.to = target[key];
    else continue;
    moved = true;
  }
  if (!moved) return;
  if (now) return show(b);
  alive.add(b);
  if (running) return;
  running = true;
  last = performance.now();
  requestAnimationFrame(tick);
}

/** null waits, for sizes that are not measured yet. from is where it comes from the first time */
export function useSpring(target: Values | null, draw: (v: Values) => void, { from, end }: { from?: Values; end?(): void } = {}) {
  const fns = useRef({ draw, end });
  fns.current = { draw, end };
  const body = useRef<Body | null>(null);
  useLayoutEffect(() => {
    if (!target) return;
    if (!body.current) {
      body.current = { p: {}, draw: (v) => fns.current.draw(v), end: () => fns.current.end?.() };
      send(body.current, { ...target, ...from }, true);
    }
    send(body.current, target, false);
  });
  useEffect(
    () => () => {
      if (body.current) alive.delete(body.current);
      body.current = null;
    },
    [],
  );
}

/** a var the same as before still makes the browser look at everything under it */
export function setVar(el: HTMLElement, name: string, v: number) {
  const s = String(Math.round(clamp(v) * 1000) / 1000);
  if (el.style.getPropertyValue(name) !== s) el.style.setProperty(name, s);
}

export function useSize(ref: RefObject<HTMLElement | null>, key?: unknown) {
  const [size, set] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => set((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, key]);
  return size;
}

export const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));

interface Hand {
  dir: "x" | "y";
  /** the way from 0 to 1 in pixels */
  size(): number;
  get(): number;
  set(v: number): void;
  click?(): void;
  /** where a press puts it at once, a fader does that and the bars do not */
  jump?(e: PointerEvent): number | undefined;
  off?: boolean;
}

// drag from anywhere on it, from the first pixels. a press alone changes nothing unless it jumps
export function useHand(hand: Hand) {
  const now = useRef(hand);
  now.current = hand;
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  return (e: React.PointerEvent<HTMLElement>) => {
    const h = now.current;
    const on = e.currentTarget;
    const button = (e.target as Element).closest("button");
    if (h.off || e.button || (button && button !== on && !button.hasAttribute("data-drag"))) return;
    e.stopPropagation();
    const [x, y] = [e.clientX, e.clientY];
    let from = h.get();
    let moving = false;
    const jumped = h.jump?.(e.nativeEvent);
    if (jumped !== undefined) h.set((from = clamp(jumped)));
    const over = new AbortController();
    const end = () => {
      over.abort();
      stop.current = null;
      delete on.dataset.hand;
    };
    stop.current = end;
    window.addEventListener(
      "pointermove",
      (q) => {
        const by = h.dir === "x" ? q.clientX - x : y - q.clientY;
        if (!moving) {
          if (Math.abs(by) < 3) return;
          moving = true;
          on.dataset.hand = "true";
        }
        now.current.set(clamp(from + by / Math.max(1, now.current.size())));
      },
      { signal: over.signal },
    );
    window.addEventListener(
      "pointerup",
      () => {
        end();
        if (moving) eatClick();
        else if (!button || button === on) now.current.click?.();
      },
      { signal: over.signal },
    );
    window.addEventListener("pointercancel", end, { signal: over.signal });
  };
}

/** letting go over a button after a drag is not a click on it */
export function eatClick() {
  const eat = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
  window.addEventListener("click", eat, { capture: true, once: true });
  window.setTimeout(() => window.removeEventListener("click", eat, true), 0);
}

/** react 18 does not know inert yet and drops a plain true */
export const inert = (on: boolean) => (on ? { inert: "" } : {}) as object;
