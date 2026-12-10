// one copy of clipdip's playtime log for the Playtime page and the rail, and where the page was
// left so coming back or a rail click lands on the same view

import { useEffect, useSyncExternalStore } from "react";
import type { PlaytimeData } from "../../types/clips";
import { listIconUrl } from "../library/games";
import type { Mode } from "./model";

export type Hues = Record<string, { h: number; s: number } | null>;

interface Snap {
  data: PlaytimeData | null;
  hues: Hues;
  at: number;
}

let snap: Snap = { data: null, hues: {}, at: 0 };
let inflight: Promise<void> | null = null;
let iconKey = "";
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function refreshPlaytime(): Promise<void> {
  inflight ??= (async () => {
    try {
      const data = await window.clips.getPlaytime();
      snap = { ...snap, data: { ...data, calls: data.calls ?? [] }, at: Date.now() };
      emit();
      const icons = [...new Set(data.games.map((g) => g.icon).filter(Boolean) as string[])].sort();
      const key = icons.join("\n");
      if (!key || key === iconKey) return;
      // asked for the small list size; main caches them so this is one fetch per game ever
      const small = icons.map((u) => listIconUrl(u) ?? u);
      const res = await window.clips.playtimeIconHues(small);
      const hues: Hues = {};
      icons.forEach((u, i) => (hues[u] = res[small[i]] ?? null));
      iconKey = key;
      snap = { ...snap, hues };
      emit();
    } catch {
      // log unreadable this time, the last copy stays up
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** the log, refetched once it's `pollMs` old; `delayMs` holds the first read back (the rail at boot) */
export function usePlaytime(pollMs: number, delayMs = 0): Snap {
  const s = useSyncExternalStore(subscribe, () => snap);
  useEffect(() => {
    const tick = () => {
      if (Date.now() - snap.at >= pollMs - 1000) void refreshPlaytime();
    };
    const first = window.setTimeout(tick, delayMs);
    const id = window.setInterval(tick, pollMs);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [pollMs, delayMs]);
  return s;
}

/** minutes per game in each rolling week ending now, oldest first, same buckets as the rail clip strip */
export function weeklyPlay(data: PlaytimeData, now: number, weeks: number): Map<string, number[]> {
  const W = 7 * 86_400_000;
  const out = new Map<string, number[]>();
  for (const g of data.games) {
    if (g.e < now - weeks * W) continue;
    let a = out.get(g.id);
    if (!a) out.set(g.id, (a = new Array<number>(weeks).fill(0)));
    for (let i = 0; i < weeks; i++) {
      const end = now - (weeks - 1 - i) * W;
      const ov = Math.min(g.e, end) - Math.max(g.s, end - W);
      if (ov > 0) a[i] += ov / 60_000;
    }
  }
  return out;
}

export interface View {
  mode: Mode;
  off: number;
  /** lens: everything on the page narrows to this game */
  game: string | null;
  /** lens: only time spent in a call with this discord user */
  person: string | null;
}

let view: View = { mode: "week", off: 0, game: null, person: null };
const viewListeners = new Set<() => void>();

export function setView(next: Partial<View>): void {
  view = { ...view, ...next };
  viewListeners.forEach((l) => l());
}

export function useView(): View {
  return useSyncExternalStore(
    (l) => {
      viewListeners.add(l);
      return () => viewListeners.delete(l);
    },
    () => view,
  );
}
