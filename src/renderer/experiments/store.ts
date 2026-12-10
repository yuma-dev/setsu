import { useCallback, useSyncExternalStore } from "react";
import type { ExperimentsState } from "../../types/clips";

// main/experiments.js owns the state, this mirrors it for Settings, Experimental and for broadcasts
// aimed at people who have one on (messages/feed.ts)

let state: ExperimentsState | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
let subscribed = false;

function put(next: ExperimentsState | null | undefined) {
  if (!next) return;
  state = next;
  emit();
}

export function refreshExperiments(): Promise<void> {
  if (!subscribed && window.clips?.onExperimentsChanged) {
    subscribed = true;
    window.clips.onExperimentsChanged(put);
  }
  return window.clips?.experimentsList ? window.clips.experimentsList().then(put, () => undefined) : Promise.resolve();
}

export function experimentsSnapshot(): ExperimentsState | null {
  return state;
}

/** a broadcast's `experiments`: any of them on now, or with `had` also any that ever was on.
 * nothing loaded yet reads as no match, a targeted message never reaches the wrong people */
export function experimentsMatch(ids: string[] | undefined, had: boolean | undefined): boolean {
  if (!ids?.length) return true;
  if (!state) return false;
  return state.items.some((e) => ids.includes(e.id) && (e.on || e.active || (had && (e.everOn || e.struck))));
}

export function useExperiments() {
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
  const set = useCallback(async (id: string, on: boolean) => put(await window.clips.experimentsSet(id, on)), []);
  return { state: current, refresh: refreshExperiments, set };
}
