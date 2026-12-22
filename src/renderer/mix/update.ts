import { useSyncExternalStore } from "react";
import type { MixState } from "./model";

// finishing an engine update swaps the device service, every device goes and comes back one by one.
// the page and the rail show this instead of redrawing at each of them. it lives outside react so
// leaving the tab does not lose it
export type Phase = "idle" | "asking" | "installing" | "starting" | "devices" | "done";
export interface UpdateDevice {
  id: string;
  name: string;
  icon: string;
  color: string;
  /** "Music (Setsu Mix)", part of the name windows lists */
  windows: string;
  ready: boolean;
}
export interface Update {
  phase: Phase;
  devices: UpdateDevice[];
  error: string;
}

let now: Update = { phase: "idle", devices: [], error: "" };
let online = false;
const listeners = new Set<() => void>();
const put = (next: Partial<Update>) => {
  now = { ...now, ...next };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
export const useUpdate = () => useSyncExternalStore(subscribe, () => now);
export const clearUpdateError = () => put({ error: "" });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inUse = (phase: Phase) => phase !== "idle";

// the engine store tells, importing it here would go round in a circle
export function engineOnline(is: boolean) {
  online = is;
  if (now.phase === "asking" && !is) put({ phase: "installing" });
}

export function devicesOf(state: MixState): UpdateDevice[] {
  return [
    ...state.sources.filter((s) => s.kind === "source").map((s) => ({ id: s.id, name: s.name, icon: s.icon, color: s.color, windows: s.device })),
    ...state.mixes.map((m) => ({ id: m.id, name: m.name, icon: m.icon, color: m.color, windows: m.windows })),
  ].map((d) => ({ ...d, windows: d.windows + " (Setsu Mix)", ready: false }));
}

export async function finishUpdate(state: MixState | null) {
  if (inUse(now.phase) || !window.setsuMix?.repair) return;
  put({ phase: "asking", error: "", devices: state ? devicesOf(state) : [] });
  // seen missing once. before that a device in the list is the old one, still on its way out
  const gone = new Set<string>();
  let started = 0;
  const scan = async () => {
    const labels = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).map((d) => d.label);
    if (!inUse(now.phase) || now.phase === "done") return;
    const there = (d: UpdateDevice) => labels.some((l) => l.includes("(" + d.windows + ")"));
    for (const d of now.devices) if (!there(d)) gone.add(d.id);
    if (now.phase === "asking" && gone.size) put({ phase: "installing" });
    if (!started) return;
    const devices = now.devices.map((d) => ({ ...d, ready: there(d) && (gone.has(d.id) || Date.now() - started > 8000) }));
    if (devices.some((d, i) => d.ready !== now.devices[i].ready)) put({ devices });
    if (now.phase === "starting" && online && devices.some((d) => d.ready)) put({ phase: "devices" });
  };
  const changed = () => void scan();
  navigator.mediaDevices.addEventListener("devicechange", changed);
  try {
    const result = await window.setsuMix.repair().catch((e: Error) => ({ ok: false, error: e.message, cancelled: false, restartWindows: false }));
    if (!result.ok) return put({ phase: "idle", error: result.cancelled ? "" : (result.error ?? "Did not work.") });
    if (result.restartWindows) return put({ phase: "idle", error: "Restart Windows to finish." });
    started = Date.now();
    put({ phase: "starting" });
    // devicechange does most of it, windows swallows some when ten arrive at once. ends with the update
    while (Date.now() - started < 120_000) {
      await scan();
      if (online && now.devices.every((d) => d.ready)) {
        put({ phase: "done" });
        await wait(1100);
        return put({ phase: "idle" });
      }
      await wait(1000);
    }
    const missing = now.devices.filter((d) => !d.ready).map((d) => d.name);
    put({ phase: "idle", error: missing.length ? `${missing.join(", ")} did not come back. Restarting the PC usually brings them.` : "The audio engine did not start." });
  } finally {
    navigator.mediaDevices.removeEventListener("devicechange", changed);
  }
}
