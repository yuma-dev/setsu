import { getLayers, subscribe } from "./store";

// one frame loop for the layer drivers, only while the player is open. a rAF that never stops makes
// chromium draw every vsync with nothing changing: ~15% of a core plus 5% gpu at 165 Hz, and every
// frame recomputes the library's intersection observers
type Tick = () => void;

const ticks = new Set<Tick>();
let raf = 0;
let stopWatching: (() => void) | null = null;

// the layer clip lands with the open-state batch, a moment after body.player-open
const active = () => Boolean(getLayers().clip) || document.body.classList.contains("player-open");

const frame = () => {
  raf = 0;
  for (const tick of ticks) tick();
  if (active() && ticks.size) raf = requestAnimationFrame(frame);
};

// also runs once after a close, so a driver sees clip null and can undo what it set
const wake = () => {
  if (!raf && ticks.size) raf = requestAnimationFrame(frame);
};

function watch(): () => void {
  const unsubscribe = subscribe(wake);
  const observer = new MutationObserver(wake);
  observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  return () => {
    unsubscribe();
    observer.disconnect();
  };
}

export function onLayerFrame(tick: Tick): () => void {
  ticks.add(tick);
  stopWatching ??= watch();
  wake();
  return () => {
    ticks.delete(tick);
    if (ticks.size) return;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    stopWatching?.();
    stopWatching = null;
  };
}
