// background work costing a frame (card streaming) yields while input is recent
// so scrolling/typing never share a frame with it. one set of passive listeners
// for the whole renderer
let lastInputAt = -Infinity;
let lastScroller: Element | null = null;
let installed = false;

const EVENTS = ["wheel", "scroll", "pointerdown", "pointermove", "keydown", "touchstart"] as const;

function note(e: Event): void {
  lastInputAt = performance.now();
  if (e.type === "scroll" && e.target instanceof Element) lastScroller = e.target;
}

export function installInputActivity(): void {
  if (installed) return;
  installed = true;
  for (const ev of EVENTS) window.addEventListener(ev, note, { capture: true, passive: true });
}

/** True if there was input within `withinMs`. */
export function inputRecently(withinMs: number): boolean {
  return performance.now() - lastInputAt < withinMs;
}

/** True if the element scrolled last is within `screens` viewports of its end. */
export function nearScrollEnd(screens: number): boolean {
  const el = lastScroller;
  if (!el || !el.isConnected || !el.clientHeight) return false;
  return el.scrollHeight - el.scrollTop - el.clientHeight < screens * el.clientHeight;
}
