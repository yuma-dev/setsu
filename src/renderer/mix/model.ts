// the engine's deck model (same one the stream deck plugin reads) plus config, turned into the
// sources and mixes the page draws. sources are inputs (apps play into them, mics), mixes are
// outputs (every mix is a mic apps can record, playing it on a device is extra)
import type { Band } from "./eq";
import { micFor } from "./micLibrary";
import { readable } from "../../../openwave/streamdeck/com.setsu.mix.sdPlugin/bin/color.js";

export const LOCAL = "com.elgato.mix.local";
export const STREAM = "com.elgato.mix.stream";

export type Look = { icon?: string; color?: string; name?: string; linked?: boolean; link?: Record<string, number> };
/** what a mix plays on when it plays on nothing. the stream mix has a speaker of its own nobody hears */
export const NOWHERE = "PCM_IN_01_V_00_SD2";
export type Send = { level: number; muted: boolean };

/** one row of a source's chain. builtins go by "gate", "shape", "even" and "voice" */
export interface ChainEffect {
  id: string;
  builtin?: boolean;
  enabled: boolean;
  name: string;
  file: string;
  format: string;
  status: "off" | "loading" | "on" | "failed";
  error: string;
}
export interface MicDsp {
  shape: { enabled: boolean; bands: Band[] };
  noise_gate: { enabled: boolean; open_threshold_db: number; hysteresis_db: number; attack_ms: number; hold_ms: number; release_ms: number; range_db: number };
  compressor: { enabled: boolean; threshold_db: number; ratio: number; attack_ms: number; release_ms: number; knee_db: number; makeup_gain_db: number };
}
export interface MicChain {
  effects: ChainEffect[];
  dsp: MicDsp;
  /** noise removal strength, 0 to 1 */
  voice: number;
  /** mics only, the rest runs inside the mixer */
  latencyMs?: number;
}

export interface Source {
  id: string;
  kind: "mic" | "source";
  name: string;
  /** what windows calls it */
  device: string;
  icon: string;
  color: string;
  /** raw pick, unadjusted, for the editor */
  look: Look;
  /** picture, see mics.tsx */
  mic?: string;
  /** missing on engines that could not edit it yet, mics before eval.13, the rest before eval.19 */
  chain?: MicChain;
  available: boolean;
  bypassed: boolean;
  sends: Record<string, Send>;
  /** mixes whose volume moves together, with where they stood when they were tied. the engine keeps
   * how far they are apart */
  link: string[];
  /** in every mix and in clips. a mic has it from eval.30 on, or in the mic itself */
  muted: boolean;
  /** the volume windows has for it. setsu keeps it at 100, missing on mics */
  level?: number;
  /** exe paths that play here, moved by hand or sorted by their group */
  apps: string[];
  /** the ones their group brought here */
  sorted: string[];
  /** what fills this source on its own */
  groups: Group[];
  /** effect names in chain order */
  rack: { name: string; enabled: boolean }[];
  /** index into settings.strips for hardware mics */
  strip?: number;
  /** how the effect commands and live numbers call it, the strip for a mic, the id for the rest */
  key: number | string;
  /** the windows default speaker, kept by the engine's default lock */
  isDefault: boolean;
}

export interface Mix {
  id: string;
  kind: "headphones" | "stream" | "custom";
  name: string;
  icon: string;
  color: string;
  look: Look;
  level: number;
  muted: boolean;
  /** the user's headset instead of the icon, a mic look */
  picture?: string;
  /** virtual device id, for rename and remove */
  device?: string;
  /** what windows calls it */
  windows: string;
  /** output device id it plays on, "" for nowhere */
  output: string;
  /** where to go back to from nowhere, only on my mix */
  was?: string;
  /** the windows default mic */
  isDefault: boolean;
}

/** kinds of apps the engine sorts on its own, openwave/src/auto_apps.rs */
export type Group = "games" | "voice" | "meetings" | "music" | "videos" | "browser" | "launchers" | "boards" | "creative" | "remote";
export const GROUPS: Record<Group, string> = {
  games: "Games", voice: "Voice chat", meetings: "Meetings", music: "Music", videos: "Videos", browser: "Browsers",
  launchers: "Game launchers", boards: "Soundboards", creative: "Music and video making", remote: "Remote PCs",
};

export interface Output {
  id: string;
  name: string;
}

export interface MixState {
  sources: Source[];
  mixes: Mix[];
  outputs: Output[];
  micMuted: boolean;
  /** the windows defaults are taken back when something changes them. missing on engines before eval.27 */
  keepDefaults?: boolean;
  /** false on a new install, until the onboarding made the first sources and mixes */
  ready: boolean;
  /** missing on engines before eval.25 */
  autoApps?: { group: Group; on: boolean; channel: string }[];
  wave: WaveState | null;
  /** virtual source id -> effects with ids, for the effect command */
  effects: Record<string, { id: string; name: string; enabled: boolean }[]>;
  /** the user's own, the engine keeps them */
  eqPresets: { name: string; bands: Band[] }[];
  /** windows ids of the hardware mics in use, plugged in or not */
  inputs: { strip: number; device: string; name: string }[];
}

export interface WaveState {
  name: string;
  muted: boolean;
  gainLevel: number;
  gainDb: number;
  outputLevel: number;
  pcMix: number;
  clipguard: boolean;
}

// first pick for sources and mixes people already have, by name. new ones walk the palette
const SOURCE_DEFAULTS: Record<string, [string, string]> = {
  System: ["monitor", "#5bd9f8"], Music: ["music", "#b6ed4b"], "Voice Chat": ["chat", "#8695ff"],
  Effects: ["zap", "#ffc55d"], SFX: ["zap", "#ffc55d"], Speaker: ["volume", "#5ce0ba"], Laggy: ["radio", "#f88b7b"],
  Game: ["game", "#f88b7b"], Games: ["game", "#f88b7b"], Browser: ["browser", "#57d6ad"],
};
const MIX_DEFAULTS: Record<string, [string, string, string]> = {
  // not "Headphones", that is the thing it plays on
  "My Mix": ["headphones", "#70b5ff", "My Mix"],
  "Stream Mix": ["radio", "#cc86eb", "Stream Mix"], "Mic FX": ["mic", "#ffc64f", "Mic FX"],
  // what engines before eval.28 call them
  "Headphones Mix": ["headphones", "#70b5ff", "My Mix"], "Monitor Mix": ["headphones", "#70b5ff", "My Mix"],
  "Personal Mix": ["headphones", "#70b5ff", "My Mix"], "Microphone FX": ["mic", "#ffc64f", "Mic FX"],
  "TV ONLY": ["tv", "#57d6ad", "TV only"], "Voice Chat Nomalized": ["chat", "#ff83bf", "Voice chat"],
  "Voice Chat Normalized": ["chat", "#ff83bf", "Voice chat"],
};
export const PALETTE = ["#70b5ff", "#cc86eb", "#ffc64f", "#57d6ad", "#ff83bf", "#5bd9f8", "#b6ed4b", "#8695ff", "#ffc55d", "#f88b7b", "#5ce0ba", "#cd83ed"];

/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = any;

const base = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.(vst3|exe|dll)$/i, "");
const pct = (v: unknown) => Math.max(0, Math.min(100, Number(v) || 0)) / 100;

export function micLookFor(name: string, look: Look): string {
  if (look.icon?.startsWith("mic-")) return look.icon.slice(4);
  const known = micFor(name);
  if (known) return "lib-" + known.id;
  return /arctis|headset|nova|hyperx|cloud/i.test(name) ? "headset" : /cam|c9\d\d|brio/i.test(name) ? "webcam" : "dynamic";
}

const chainOf = (raw: Raw): MicChain => ({
  ...raw,
  effects: raw.effects.map((e: Raw): ChainEffect => ({
    ...e,
    name: String(e.name ?? e.id),
    file: String(e.file ?? ""),
    format: /\.dll$/i.test(e.file ?? "") ? "VST2" : "VST3",
    status: e.status ?? "on",
    error: e.error ?? "",
  })),
});

export function derive(model: Raw, settings: Raw): MixState {
  const looks: Record<string, Look> = settings?.looks ?? {};
  const devices: Raw[] = settings?.virtual_mixer?.devices ?? [];
  const routes: Raw[] = settings?.auto_app_routes ?? [];
  const selected: Record<string, string> = model?.selectedOutput ?? {};
  const autos: NonNullable<MixState["autoApps"]> | undefined = model?.autoApps;
  const moved: Raw[] = model?.autoMoved ?? [];
  const here = (list: Raw[], id: string) => list.filter((r) => r.channel === id).map((r) => String(r.executable));

  const mixes: Mix[] = (model?.mixes ?? []).map((m: Raw, i: number): Mix => {
    const kind = m.id === LOCAL ? "headphones" : m.id === STREAM ? "stream" : "custom";
    const look: Look = looks[m.id] ?? {};
    const device = kind === "custom" ? m.id : devices.find((d) => d.bus === (kind === "headphones" ? "monitor" : "stream"))?.spec?.id;
    const [icon, color, name] = MIX_DEFAULTS[m.name] ?? ["lines", PALETTE[i % PALETTE.length], String(m.name ?? "Mix")];
    const key = kind === "headphones" ? "local" : kind === "stream" ? "stream" : m.id;
    const output = selected[key] ?? "";
    return {
      id: m.id, kind, device, look,
      windows: String(devices.find((d) => d.spec?.id === device)?.spec?.name ?? m.name),
      name: look.name || (kind === "custom" ? String(m.name).replace("Nomalized", "Normalized") : name),
      picture: look.icon?.startsWith("mic-") ? look.icon.slice(4) : undefined,
      icon: look.icon && !look.icon.startsWith("mic-") ? look.icon : icon,
      color: readable(look.color || color),
      level: pct(m.level), muted: !!m.isMuted,
      output: output === NOWHERE ? "" : output,
      was: kind === "headphones" ? settings?.monitor_output || "windows-default" : undefined,
      isDefault: !!settings?.lock_capture && settings.lock_capture === m.name,
    };
  });

  let hue = 0;
  const sources: Source[] = [];
  for (const c of (model?.channels ?? []) as Raw[]) {
    const hardware = String(c.id).startsWith("Wave Link ");
    // the legacy wave strips stay in the model but point at nothing
    if (hardware && !c.isAvailable) continue;
    const look: Look = looks[c.id] ?? {};
    const sends: Record<string, Send> = {};
    // the engine keeps the sends into a stream mix that was never made
    for (const s of c.mixes ?? []) if (mixes.some((m) => m.id === s.id)) sends[s.id] = { level: pct(s.level), muted: !!s.isMuted };
    const strip = hardware ? stripIndex(c.id) : undefined;
    const rack: Source["rack"] = hardware
      ? (settings?.strips?.[strip!]?.rack ?? []).map((e: Raw) => ({ name: base(String(e.path ?? e.name ?? "Effect")), enabled: !!e.enabled }))
      : (model?.effects?.[c.id] ?? []).map((e: Raw) => ({ name: String(e.name), enabled: !!e.enabled }));
    const [defIcon, defColor] = SOURCE_DEFAULTS[c.name] ?? ["lines", PALETTE[(hue++ + 5) % PALETTE.length]];
    const mic = hardware ? micLookFor(String(c.name), look) : undefined;
    const raw = hardware ? model?.mics?.[strip!] : model?.chains?.[c.id];
    const micColor = mic === "headset" ? "#eb8eca" : "#cd83ed";
    sources.push({
      id: c.id,
      kind: hardware ? "mic" : "source",
      device: String(c.name),
      name: look.name || (hardware ? (mic === "headset" ? "Headset mic" : "Desk mic") : String(c.name)),
      icon: look.icon && !look.icon.startsWith("mic-") ? look.icon : hardware ? "mic" : defIcon,
      color: readable(look.color || (hardware ? micColor : defColor)),
      look, mic, strip,
      key: strip ?? String(c.id),
      chain: raw ? chainOf(raw) : undefined,
      isDefault: !hardware && settings?.lock_playback === c.name,
      available: !!c.isAvailable,
      bypassed: !!c.isBypassed,
      sends,
      link: (look.linked ? Object.keys(sends) : Object.keys(look.link ?? {}).filter((id) => sends[id])),
      muted: hardware ? !!c.micMuted || (strip === 0 && !!model?.wave?.muted) : !!c.canMute && !!c.isMuted,
      level: c.canMute ? pct(c.level) : undefined,
      apps: hardware ? [] : [...new Set([...here(routes, c.id), ...here(moved, c.id)])],
      sorted: hardware ? [] : here(moved, c.id),
      groups: (autos ?? []).filter((a) => a.on && a.channel === c.id).map((a) => a.group),
      rack,
    });
  }
  // mics first, until the user drags one somewhere. what came after that goes last
  const order: string[] = model?.sourceOrder ?? [];
  const place = (s: Source) => (order.includes(s.id) ? order.indexOf(s.id) : order.length);
  sources.sort((a, b) => place(a) - place(b) || Number(b.kind === "mic") - Number(a.kind === "mic"));

  return {
    sources,
    mixes,
    outputs: (model?.outputs ?? []).map((o: Raw) => ({ id: String(o.id), name: String(o.name) })),
    micMuted: !!model?.micMuted,
    keepDefaults: settings?.lock_defaults,
    ready: settings?.virtual_mixer?.setup_finished !== false,
    autoApps: autos,
    wave: model?.wave ?? null,
    effects: model?.effects ?? {},
    eqPresets: settings?.eq_presets ?? [],
    inputs: (settings?.strips ?? []).flatMap((s: Raw, strip: number) => (s.external_input ? [{ strip, device: String(s.external_input), name: String(s.alias ?? STRIPS[strip]) }] : [])),
  };
}

// engine deck ids for the 9 wave strips, same order as driver_mix::CHANNELS
const STRIPS = ["Mic In", "System", "Music", "Browser", "Voice Chat", "SFX", "Game", "Aux 1", "Aux 2"];
function stripIndex(id: string) {
  const name = id.replace(/^Wave Link /, "").replace(/^Mic In 1$/, "Mic In");
  const i = STRIPS.indexOf(name);
  return i < 0 ? 0 : i;
}

export const appName = (path: string) => {
  const n = base(path);
  return n.length <= 4 ? n.toUpperCase() : n[0].toUpperCase() + n.slice(1);
};

// "Headphones (3- Arctis Nova Pro Wireless)" is the part in brackets, "Smart TV (NVIDIA High Definition Audio)" the other
export const deviceName = (name: string): [string, string | undefined] => {
  const [, kind, device] = name.match(/^(.*?) \((?:\d+- )?(.+)\)$/) ?? [];
  if (!kind) return [name, undefined];
  return /^(\d+- )?(speakers?|headphones?|headset|microphone|lautsprecher|kopfh.rer|mikrofon)\b/i.test(kind) ? [device, kind] : [kind, device];
};
