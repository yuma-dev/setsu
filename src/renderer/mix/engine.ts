import { useEffect, useSyncExternalStore } from "react";
import { derive, type MixState } from "./model";
import { engineOnline } from "./update";

// one engine connection per window, shared by the mix page and its sidebar rail. it opens with the
// first subscriber and closes a few seconds after the last one leaves, so switching tabs is free

type Session = ReturnType<NonNullable<Window["setsuMix"]>["connect"]>;
export interface Snapshot {
  online: boolean;
  state: MixState | null;
  error: string;
}

let snap: Snapshot = { online: false, state: null, error: "" };
let session: Session | null = null;
let model: unknown = null;
let settings: unknown = null;
let users = 0;
let closeTimer = 0;
let configTimer = 0;
const listeners = new Set<() => void>();
const put = (next: Partial<Snapshot>) => {
  snap = { ...snap, ...next };
  listeners.forEach((l) => l());
};
// in or out of a mix as clicked, until the engine's model says the same. the page and the rail both
// move the source, so it lives here
const wanted = new Map<string, { source: string; mix: string; muted: boolean; until: number }>();
export function wantSend(source: string, mix: string, muted: boolean) {
  wanted.set(source + mix, { source, mix, muted, until: Date.now() + 1500 });
  rebuild();
  window.setTimeout(rebuild, 1600);
}
const rebuild = () => {
  if (!model || !settings) return;
  const state = derive(model, settings);
  for (const [key, w] of wanted) {
    const send = state.sources.find((s) => s.id === w.source)?.sends[w.mix];
    if (!send || send.muted === w.muted || Date.now() > w.until) wanted.delete(key);
    else send.muted = w.muted;
  }
  put({ state });
  keepDefaults(state);
};

// a source or mix without a saved look gets the default it was drawn with written to the engine
// once. that makes the engine config the one place colours come from: the deck plugin, the
// standalone window and setsu's track colours (main/mix/looks.js) all read the same ones
const kept = new Set<string>();
function keepDefaults(state: MixState) {
  for (const item of [...state.sources, ...state.mixes]) {
    if (item.look.color || kept.has(item.id) || !item.id) continue;
    kept.add(item.id);
    void call({ cmd: "look", id: item.id, color: item.color }, true).catch(() => kept.delete(item.id));
  }
}

export async function refresh() {
  if (!session) return;
  try {
    settings = (await session.call({ cmd: "state" })).settings;
    rebuild();
  } catch {
    /* offline, the next model brings it back */
  }
}

function open() {
  clearTimeout(closeTimer);
  if (session || !window.setsuMix) return;
  session = window.setsuMix.connect((event, payload) => {
    if (event === "offline") return engineOnline(false), put({ online: false });
    if (event === "online") return engineOnline(true), put({ online: true });
    model = payload;
    rebuild();
    // a fader drag sends many models, the config behind them rarely changes
    clearTimeout(configTimer);
    configTimer = window.setTimeout(refresh, settings ? 250 : 0);
  });
}

function subscribe(l: () => void) {
  listeners.add(l);
  if (users++ === 0) open();
  return () => {
    listeners.delete(l);
    if (--users === 0) {
      closeTimer = window.setTimeout(() => {
        session?.close();
        session = null;
        model = settings = null;
        snap = { online: false, state: null, error: "" };
      }, 5000);
    }
  };
}

export function useMixStore(): Snapshot {
  return useSyncExternalStore(subscribe, () => snap);
}

// the mix the mixer shows, "" on the other pages. the rail lists what is not in it
let shown = "";
export const showMix = (id: string) => {
  if (id === shown) return;
  shown = id;
  listeners.forEach((l) => l());
};
export const useShownMix = () => useSyncExternalStore(subscribe, () => shown);

const OFFLINE = /not running|closed/;
export async function call(body: { cmd: string; [key: string]: unknown }, quiet = false): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!session) throw new Error("Setsu Mix is not running");
  try {
    return await session.call(body);
  } catch (e) {
    const message = (e as Error).message;
    if (!quiet && !OFFLINE.test(message)) put({ error: message });
    throw e;
  }
}

export const effectCall = (key: number | string, body: Record<string, unknown>, quiet = false) =>
  call({ cmd: "mic_effect", ...(typeof key === "number" ? { strip: key } : { source: key }), ...body }, quiet);
export const deck = (method: string, params: Record<string, unknown>) => call({ cmd: "deck", method, params });
export const clearError = () => put({ error: "" });

const reader = "setsu-" + Math.random().toString(36).slice(2, 8);
// -60 dBFS to 0 across the bar
export const loud = (p: number) => (p <= 0.000001 ? 0 : Math.max(0, Math.min(1, (20 * Math.log10(p) + 60) / 60)));

const text = (node: HTMLElement, value: string) => {
  if (node.textContent !== value) node.textContent = value;
};
// data-mic is "<source key>:<what>", the live numbers of its page
function drawMic(node: HTMLElement, mics: Record<string, { gateOpen: boolean; gateLevel?: number; reductionDb: number; dropouts?: number; take?: number | null; cpu?: Record<string, number> }>) {
  const [strip, what, id] = node.dataset.mic!.split(":");
  const m = mics[strip];
  if (!m) return;
  if (what === "gate") {
    node.dataset.on = String(m.gateOpen);
    text(node, m.gateOpen ? "Open" : "Closed");
  } else if (what === "gateLevel") node.style.setProperty("--l", loud(10 ** ((m.gateLevel ?? -120) / 20)).toFixed(3));
  else if (what === "even") node.style.setProperty("--gr", Math.min(1, m.reductionDb / 24).toFixed(3));
  else if (what === "evenDb") text(node, (m.reductionDb < 0.05 ? "0.0" : "-" + m.reductionDb.toFixed(1)) + " dB");
  else if (what === "take") node.style.setProperty("--at", m.take == null ? "-1" : m.take.toFixed(4));
  else if (what === "dropouts") text(node, String(m.dropouts ?? 0));
  // the engine counts one core as 100, task manager the whole cpu
  else if (what === "cpu" && m.cpu) text(node, ((m.cpu[id] ?? 0) / navigator.hardwareConcurrency).toFixed(1) + "% cpu");
}

// -80 dB, an open stream has noise below that
const QUIET = 0.0001;
type Peaks = Map<string, [number, number]>;
export type AppPeak = { path: string; source: string | null; device: string; peak: number };
// the flow page draws things the engine has no meter for, it adds them to the map before it is drawn
let more: ((peaks: Peaks, apps: AppPeak[]) => void) | null = null;
export const addMeters = (fn: typeof more) => void (more = fn);
// data-live-of is on or off and not a level, held a moment so speech does not flicker
const heardAt = new WeakMap<Element, number>();
function drawLive(root: HTMLElement, peaks: Peaks) {
  const now = performance.now();
  for (const node of root.querySelectorAll<HTMLElement>("[data-live-of]")) {
    if (Math.max(...(peaks.get(node.dataset.liveOf!) ?? [0])) > QUIET) heardAt.set(node, now);
    const live = String(now - (heardAt.get(node) ?? -1e9) < 500);
    if (node.dataset.live !== live) node.dataset.live = live;
  }
}

// ~30 hz while visible and online, nothing when hidden or minimised. peaks go straight onto
// elements with data-meter="<source id>" as --l / --r, react never renders for a meter
export function useMeters(root: React.RefObject<HTMLElement | null>, online: boolean) {
  useEffect(() => {
    if (!online) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      if (stop) return;
      if (document.visibilityState === "visible" && root.current?.querySelector("[data-meter]")) {
        try {
          const live = root.current.querySelectorAll<HTMLElement>("[data-mic]");
          const reply = await call({ cmd: "meters", reader, ...(live.length ? { mics: true } : {}), ...(more ? { apps: true } : {}) }, true);
          for (const node of live) drawMic(node, reply.mics ?? {});
          const map: Peaks = new Map();
          for (const s of reply.sources ?? []) if (s.id) map.set(s.id, s.peak);
          for (const m of reply.mixes ?? []) map.set(m.id, m.peak);
          if (more && root.current) more(map, reply.apps ?? []), drawLive(root.current, map);
          for (const node of root.current?.querySelectorAll<HTMLElement>("[data-meter]") ?? []) {
            const p = map.get(node.dataset.meter!) ?? [0, 0];
            node.style.setProperty("--l", loud(p[0]).toFixed(3));
            node.style.setProperty("--r", loud(p[1]).toFixed(3));
          }
        } catch {
          /* engine away, online flips and stops this */
        }
      }
      if (!stop) timer = window.setTimeout(tick, 33);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [online, root]);
}
