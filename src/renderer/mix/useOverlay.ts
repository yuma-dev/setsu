import { useEffect, useState } from "react";

/** the volume keys and what they show, main/mix/overlay-prefs.cjs keeps it for both windows */
export interface OverlayPrefs {
  on: boolean;
  look: "dock" | "strips" | "side";
  /** dock top or bottom, strips right or left, side left or right */
  place: Record<"dock" | "strips" | "side", "a" | "b">;
  dark: boolean;
  /** "" is my mix */
  mix: string;
  /** mix id -> its sources, left to right. new ones come last */
  order: Record<string, string[]>;
  /** mix id -> the ones taken out of the overlay */
  off: Record<string, string[]>;
  /** the setup page is open, until then */
  setup: number;
  /** another program has the keys */
  taken: boolean;
}

export function useOverlay(): [OverlayPrefs | null, (patch: Partial<OverlayPrefs>) => void] {
  const bridge = window.setsuMix?.overlay;
  const [prefs, set] = useState<OverlayPrefs | null>(() => bridge?.get() ?? null);
  useEffect(() => bridge?.watch(set), [bridge]);
  return [prefs, (patch) => bridge && set(bridge.set(patch))];
}
