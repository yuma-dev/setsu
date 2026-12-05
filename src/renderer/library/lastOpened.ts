// the card the player closed on: scrolled back to when off screen (prev/next can leave the grid far
// behind), lit by the stage light (stageLight.ts), and marked with where playback stopped until the
// next close moves the mark
import { useSyncExternalStore } from "react";
import { stageLand } from "./stageLight";

export interface WatchedMark {
  name: string;
  /** seconds */
  at: number;
  duration: number;
  /** performance.now() of the close, a card mounting well after it shows the mark settled */
  since: number;
}

let mark: WatchedMark | null = null;
const listeners = new Set<() => void>();
let revealer: ((name: string) => void) | null = null;

/** ClipGrid's scroll-to-card, null while the library isn't mounted. */
export function setClipRevealer(fn: (name: string) => void): () => void {
  revealer = fn;
  return () => {
    if (revealer === fn) revealer = null;
  };
}

export function revealClip(name: string, at?: number, duration?: number): void {
  // under a second in is a peek, not a watch
  if (at !== undefined && duration !== undefined && Number.isFinite(at) && Number.isFinite(duration) && duration > 0 && at >= 1) {
    mark = { name, at: Math.min(at, duration), duration, since: performance.now() };
    for (const l of listeners) l();
  }
  revealer?.(name);
  stageLand(name);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** the mark when it's on this clip, else null */
export function useWatchedMark(name: string): WatchedMark | null {
  return useSyncExternalStore(subscribe, () => (mark?.name === name ? mark : null));
}
