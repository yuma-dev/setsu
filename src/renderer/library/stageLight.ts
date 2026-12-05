// the player's backdrop: dark everywhere except a soft spot on the card being watched. it sits under
// #player-overlay (whose own dim is off) so it can outlast the close: the spot follows the card while
// the grid scrolls back to it, and the room fades back in once it's at rest. so the dark lasts as long
// as the trip back, a card that never moved gets the shortest version

// spot radii as a share of the card; the clear core ends at 62% of them (player.css)
const RX = 0.82;
const RY = 0.92;
// card right there: dark this long after the close, then a short fade
const MIN_HOLD_MS = 120;
const FADE_NEAR_MS = 600;
// card the spot had to travel to: lit and still this long first, then the long fade
const SETTLE_BEAT_MS = 200;
const FADE_FAR_MS = 900;
// past this much travel it counts as a trip, below it's layout jitter
const TRAVEL_PX = 8;
// still scrolling by then, fade anyway
const MAX_HOLD_MS = 1500;
// a card that hasn't shown up by then (windowed row, deleted clip) gets a plain fade
const GIVE_UP_MS = 900;
// closed without a reveal (aborted open, library not mounted): land on our own
const RELEASE_MS = 400;

interface Spot {
  x: number;
  y: number;
  rx: number;
  ry: number;
}

let el: HTMLDivElement | null = null;
let name: string | null = null;
let cur: Spot | null = null;
let raf = 0;
// 0 while the player is open
let landedAt = 0;
let fadeAt = 0;
let fadeMs = 0;
// last frame the spot was still catching up with the card, 0 if it never had to
let movedAt = 0;
let travelled = false;
let releaseTimer = 0;

function layer(): HTMLDivElement {
  if (!el) {
    el = document.createElement("div");
    el.className = "stage-light";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
  }
  return el;
}

function target(): Spot {
  const card = name ? document.querySelector<HTMLElement>(`.clip-item[data-original-name="${CSS.escape(name)}"]`) : null;
  const r = card?.getBoundingClientRect();
  if (r && r.width > 0 && r.bottom > 0 && r.top < window.innerHeight) {
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, rx: r.width * RX, ry: r.height * RY };
  }
  // not on screen: the whole room dark, the spot collapsed behind the frame
  return { x: window.innerWidth / 2, y: window.innerHeight / 2, rx: 0, ry: 0 };
}

function paint(s: Spot): void {
  const st = layer().style;
  st.setProperty("--sx", `${s.x}px`);
  st.setProperty("--sy", `${s.y}px`);
  // a zero-size gradient is undefined territory, 1px is invisible anyway
  st.setProperty("--rx", `${Math.max(1, s.rx)}px`);
  st.setProperty("--ry", `${Math.max(1, s.ry)}px`);
}

function frame(now: number): void {
  raf = 0;
  const t = target();
  const c = cur ?? t;
  cur = { x: c.x + (t.x - c.x) * 0.25, y: c.y + (t.y - c.y) * 0.25, rx: c.rx + (t.rx - c.rx) * 0.25, ry: c.ry + (t.ry - c.ry) * 0.25 };
  const gap = Math.abs(t.x - cur.x) + Math.abs(t.y - cur.y) + Math.abs(t.rx - cur.rx) + Math.abs(t.ry - cur.ry);
  const settled = gap < 1;
  if (settled) cur = t;
  paint(cur);
  if (!landedAt) {
    // open: prev/next moved it, nothing to track once it arrives
    if (!settled) raf = requestAnimationFrame(frame);
    return;
  }
  // landing: keep following the card through the reveal's smooth scroll, through the fade too
  if (!fadeAt) {
    if (!settled) movedAt = now;
    if (gap > TRAVEL_PX) travelled = true;
    const since = now - landedAt;
    const lit = t.rx > 0 && settled;
    const ready = travelled ? lit && now - movedAt >= SETTLE_BEAT_MS : lit && since >= MIN_HOLD_MS;
    if (ready || since >= MAX_HOLD_MS || (t.rx === 0 && since >= GIVE_UP_MS)) {
      fadeAt = now;
      fadeMs = travelled ? FADE_FAR_MS : FADE_NEAR_MS;
      const l = layer();
      l.style.setProperty("--fade", `${fadeMs}ms`);
      l.classList.add("fading");
      l.classList.remove("on");
    }
  }
  if (fadeAt && now - fadeAt >= fadeMs) {
    reset();
    return;
  }
  raf = requestAnimationFrame(frame);
}

function reset(): void {
  cancelAnimationFrame(raf);
  raf = 0;
  cur = null;
  landedAt = 0;
  fadeAt = 0;
  movedAt = 0;
  travelled = false;
  el?.classList.remove("on", "fading");
}

function schedule(): void {
  if (!raf) raf = requestAnimationFrame(frame);
}

/** player opened on this clip, or moved to it with prev/next */
export function stageOpen(clipName: string): void {
  window.clearTimeout(releaseTimer);
  const l = layer();
  const lit = l.classList.contains("on");
  if (!lit) reset();
  name = clipName;
  landedAt = 0;
  fadeAt = 0;
  l.classList.remove("fading");
  l.classList.add("on");
  if (lit) {
    schedule();
  } else {
    // placed before it fades in, no slide from nowhere
    cur = target();
    paint(cur);
  }
}

/** player closed; the reveal normally lands it right after */
export function stageRelease(): void {
  window.clearTimeout(releaseTimer);
  releaseTimer = window.setTimeout(() => {
    if (name) stageLand(name);
  }, RELEASE_MS);
}

/** the grid is scrolling back to this card: light it, hold, then bring the room back */
export function stageLand(clipName: string): void {
  window.clearTimeout(releaseTimer);
  if (!el?.classList.contains("on") || landedAt) return;
  name = clipName;
  landedAt = performance.now();
  movedAt = 0;
  travelled = false;
  schedule();
}
