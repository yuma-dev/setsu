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

// the volume overlay has no react
export const watchMix = subscribe;
export const nowMix = () => snap;

export function useMixStore(): Snapshot {
  return useSyncExternalStore(subscribe, () => snap);
}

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
interface Live {
  gateOpen: boolean;
  gateLevel?: number;
  reductionDb: number;
  /** what the compressor measures, engines from eval.30 on */
  evenLevel?: number;
  /** peaks before and after noise removal, mics only */
  voice?: [number, number];
  dropouts?: number;
  take?: number | null;
  cpu?: Record<string, number>;
}
// data-mic is "<source key>:<what>", the live numbers of its page
function drawMic(node: HTMLElement, mics: Record<string, Live>) {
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
  else if (what === "ball") {
    // where the sound is on the curve right now, 3 px per dB
    const at = Math.max(-60, Math.min(0, m.evenLevel ?? -60));
    const out = Math.max(-60, Math.min(0, at - m.reductionDb + Number(node.dataset.after)));
    node.setAttribute("cx", ((at + 60) * 3).toFixed(1));
    node.setAttribute("cy", (-out * 3).toFixed(1));
  } else if (what === "dropouts") text(node, String(m.dropouts ?? 0));
  // the engine counts one core as 100, task manager the whole cpu
  else if (what === "cpu" && m.cpu) text(node, ((m.cpu[id] ?? 0) / navigator.hardwareConcurrency).toFixed(1) + "% cpu");
}

// the last few seconds, grey what noise removal takes out and in colour what it leaves
const BARS = 130;
const past = new WeakMap<HTMLCanvasElement, [number, number][]>();
function drawVoice(canvas: HTMLCanvasElement, [before, after]: [number, number]) {
  const bars = past.get(canvas) ?? [];
  if (!bars.length) past.set(canvas, bars);
  bars.push([loud(before), loud(Math.min(before, after))]);
  if (bars.length > BARS) bars.shift();
  const sharp = window.devicePixelRatio;
  const [w, h] = [Math.round(canvas.clientWidth * sharp), Math.round(canvas.clientHeight * sharp)];
  const g = canvas.getContext("2d");
  if (!g || !w) return;
  if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
  g.clearRect(0, 0, w, h);
  const one = w / BARS;
  const from = BARS - bars.length;
  const paint = (which: 0 | 1, color: string) => {
    g.fillStyle = color;
    bars.forEach((bar, i) => {
      const tall = Math.max(sharp, bar[which] * h * 0.92);
      g.fillRect((from + i) * one, (h - tall) / 2, one - sharp, tall);
    });
  };
  paint(0, "rgba(255, 255, 255, 0.2)");
  paint(1, getComputedStyle(canvas).color);
}

// -80 dB, an open stream has noise below that
const QUIET = 0.0001;
type Peaks = Map<string, [number, number]>;
type Raw = { id: string; peak: [number, number]; after?: [number, number] };
export type AppPeak = { path: string; source: string | null; device: string; peak: number };
// the engine's slider curve, level.rs
const gain = (level: number) => level ** 1.75;
// what the engine has no meter for. "after <source>" is behind its effects, "send <source> <mix>" is that
// with its slider, "in <source> <mix>" with the mix's volume too, "mix <mix>" is what a mix puts out
function addMixes(map: Peaks, reply: { sources?: Raw[]; mixes?: Raw[]; outs?: Raw[]; master?: [number, number][] }) {
  for (const s of [...(reply.sources ?? []), ...(reply.mixes ?? [])]) if (s.id) map.set("after " + s.id, s.after ?? s.peak);
  const outs = new Map((reply.outs ?? []).map((o) => [o.id, o.peak]));
  for (const m of snap.state?.mixes ?? []) {
    const parts: [number, number][] = [];
    for (const s of snap.state!.sources) {
      const send = s.sends[m.id];
      const at = !send || send.muted || s.muted || m.muted ? 0 : gain(send.level);
      const [l, r] = map.get("after " + s.id) ?? [0, 0];
      map.set(`send ${s.id} ${m.id}`, [l * at, r * at]);
      const all = at * gain(m.level);
      map.set(`in ${s.id} ${m.id}`, [l * all, r * all]);
      parts.push([l * all, r * all]);
    }
    const real = outs.get(m.device ?? m.id);
    map.set("mix " + m.id, real && Math.max(...real) > 0 ? real : [Math.max(0, ...parts.map((p) => p[0])), Math.max(0, ...parts.map((p) => p[1]))]);
  }
}

// the flow page adds the apps and the speakers to the map before it is drawn
let more: ((peaks: Peaks, apps: AppPeak[], ears: { path: string; at: string }[]) => void) | null = null;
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
          addMixes(map, reply);
          for (const canvas of root.current?.querySelectorAll<HTMLCanvasElement>("canvas[data-voice]") ?? []) {
            const [key, id] = canvas.dataset.voice!.split(":");
            const raw = Math.max(...(map.get(id) ?? [0]));
            const both: [number, number] = [raw, Math.max(...(map.get("after " + id) ?? [0]))];
            drawVoice(canvas, canvas.dataset.on !== "true" ? [raw, raw] : (reply.mics?.[key]?.voice ?? both));
          }
          if (more && root.current) more(map, reply.apps ?? [], reply.ears ?? []), drawLive(root.current, map);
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
