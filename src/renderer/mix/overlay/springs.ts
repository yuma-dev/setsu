// every number of every thing has a spring, a new target only bends the way it is already on. same
// idea as ../motion.ts without react, and a start can wait its turn
export type Values = Record<string, number>;
interface Part {
  v: number;
  s: number;
  to: number;
}
export interface Body {
  p: Record<string, Part>;
  draw(v: Values): void;
  wait: number;
  next: Values | null;
  fresh: boolean;
}

const STIFF: Record<string, [number, number]> = { o: [380, 40], lvl: [620, 44], m: [260, 34] };
export const calm = matchMedia("(prefers-reduced-motion: reduce)");
/** before every frame, true keeps it going. held is the thing under the hand, rest is when all stands still */
export const during: { before?(now: number): boolean; held?: Body; rest?(): void } = {};
const bodies = new Set<Body>();
let running = false;
let last = 0;

export function body(draw: (v: Values) => void): Body {
  const b: Body = { p: {}, draw, wait: 0, next: null, fresh: false };
  bodies.add(b);
  return b;
}
export const drop = (b: Body) => void bodies.delete(b);

function put(b: Body, to: Values) {
  for (const k in to) {
    if (b.p[k]) b.p[k].to = to[k];
    else b.p[k] = { v: to[k], s: 0, to: to[k] };
  }
}
export function send(b: Body, to: Values, delay = 0) {
  b.next = null;
  if (delay && !calm.matches) {
    b.next = to;
    b.wait = performance.now() + delay;
  } else put(b, to);
  kick();
}
export function jump(b: Body, to: Values) {
  for (const k in to) b.p[k] = { v: to[k], s: 0, to: to[k] };
  b.next = null;
  b.fresh = true;
  kick();
}

export function kick() {
  if (running) return;
  running = true;
  last = performance.now();
  requestAnimationFrame(tick);
}
function tick(now: number) {
  const dt = Math.min(0.04, Math.max(0, (now - last) / 1000));
  last = now;
  let busy = during.before?.(now) ?? false;
  for (const b of bodies) {
    if (b.next) {
      busy = true;
      if (now >= b.wait) {
        put(b, b.next);
        b.next = null;
      }
    }
    let moved = false;
    for (const k in b.p) {
      const q = b.p[k];
      if (q.v === q.to && !q.s) continue;
      moved = true;
      if (calm.matches) {
        q.v = q.to;
        q.s = 0;
        continue;
      }
      const [ks, c] = during.held === b && k === "lvl" ? [2600, 100] : (STIFF[k] ?? [330, 29]);
      const n = Math.max(1, Math.ceil(dt / 0.006));
      for (let i = 0; i < n; i++) {
        q.s += (((q.to - q.v) * ks - q.s * c) * dt) / n;
        q.v += (q.s * dt) / n;
      }
      // volumes go 0 to 1, pixels do not need to be that exact
      const near = k === "lvl" ? 0.0005 : 0.004;
      if (Math.abs(q.to - q.v) < near && Math.abs(q.s) < near * 8) {
        q.v = q.to;
        q.s = 0;
      }
    }
    if (!moved && !b.fresh) continue;
    b.fresh = false;
    busy = true;
    b.draw(Object.fromEntries(Object.entries(b.p).map(([k, q]) => [k, q.v])));
  }
  running = busy;
  if (busy) requestAnimationFrame(tick);
  else during.rest?.();
}
