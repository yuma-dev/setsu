/** an app on this pc */
export interface Found {
  name: string;
  path: string;
}
export type Group = "games" | "voice" | "music" | "browser";
export interface Device {
  id: string;
  name: string;
  /** the one windows uses right now, gets picked for the user */
  isDefault?: boolean;
}
export interface InstallResult {
  ok: boolean;
  cancelled?: boolean;
  restartWindows?: boolean;
  error?: string;
}
/** one track of the recorder. id is only there for a device of ours, no name = follows windows' default */
export interface ClipTrack {
  kind: "system_loopback" | "microphone";
  id: string | null;
  name: string | null;
  color: string | null;
}
export interface ClipPlan {
  now: ClipTrack[];
  next: ClipTrack[];
}
/** all data and actions, the page around it implements this */
export interface Setup {
  installed: boolean;
  /** null while loading */
  mics: Device[] | null;
  /** real speakers and headphones, none of ours */
  outputs: Device[];
  found: Record<Group, Found[]> | null;
  install(): Promise<InstallResult>;
  /** creates it, rejects with an Error to show */
  finish(plan: Plan): Promise<void>;
  /** the recorder's tracks after finish, null when there is nothing to say about clips */
  clips(plan: Plan): Promise<ClipPlan | null>;
  record(ids: string[]): Promise<void>;
  /** what runs right now, so a replay draws the real setup and not the defaults */
  current?: Plan;
}
export interface Plan {
  /** null = no mic. look is the picture, only there when the user picked another one */
  mic: { id: string; name: string; look?: string; color?: string } | null;
  /** where the user's own mix plays */
  output: string | null;
  /** colour of the user's own mix and the picture of the headset, only what the user changed */
  phones?: { look?: string; color?: string };
  /** wants a mix for viewers */
  stream?: boolean;
  /** ours become the windows defaults and stay it */
  defaults?: boolean;
  sources: { games: boolean; voice: boolean; music: boolean; browser: boolean; effects: boolean };
  /** fill it with recognised apps */
  auto: Record<Group, boolean>;
}

export type SourceKey = "system" | keyof Plan["sources"] | "mic";
export type MixKey = "headphones" | "stream" | "fx";
interface Card {
  name: string;
  icon: string;
  color: string;
}

// colours are the ones model.ts gives these names, so the Mix page looks the same right after
export const SOURCES: Record<SourceKey, Card> = {
  system: { name: "System", icon: "monitor", color: "#5bd9f8" },
  games: { name: "Games", icon: "game", color: "#f88b7b" },
  voice: { name: "Voice Chat", icon: "chat", color: "#8695ff" },
  music: { name: "Music", icon: "music", color: "#b6ed4b" },
  browser: { name: "Browser", icon: "browser", color: "#57d6ad" },
  effects: { name: "Effects", icon: "zap", color: "#ffc55d" },
  mic: { name: "Your mic", icon: "mic", color: "#cd83ed" },
};
/** windows is what a dropdown lists, openwave/src/starter.rs creates them */
export const MIXES: Record<MixKey, Card & { who: string; windows: string }> = {
  headphones: { name: "My Mix", icon: "headphones", color: "#70b5ff", who: "You", windows: "My Mix" },
  stream: { name: "Stream Mix", icon: "radio", color: "#cc86eb", who: "Your viewers", windows: "Stream Mix" },
  fx: { name: "Mic FX", icon: "mic", color: "#ffc64f", who: "Your friends", windows: "Mic FX" },
};
export const GROUPS: Group[] = ["games", "voice", "music", "browser"];
export const ORDER: SourceKey[] = ["system", ...GROUPS, "effects", "mic"];

const IN: Record<MixKey, SourceKey[]> = {
  headphones: ["system", ...GROUPS],
  stream: ORDER,
  fx: ["effects", "mic"],
};
/** what is in a mix, in the order the pictures use */
export const inside = (mix: MixKey, have: SourceKey[]) => IN[mix].filter((s) => have.includes(s));

/** undefined = not picked yet */
export interface Draft {
  step: string;
  /** steps the user has been to, those can be jumped to */
  seen: string[];
  mic?: Plan["mic"];
  /** by name too, the list before the install has other ids */
  output?: { id: string; name: string };
  phones: NonNullable<Plan["phones"]>;
  stream?: boolean;
  defaults?: boolean;
  sources: Plan["sources"];
}
export const fresh = (from?: Plan): Draft => ({
  step: "phones",
  seen: ["phones"],
  mic: from?.mic,
  output: from?.output ? { id: from.output, name: "" } : undefined,
  phones: from?.phones ?? {},
  stream: from?.stream,
  sources: { games: true, voice: true, music: true, browser: false, effects: true, ...from?.sources },
});
export const planOf = (d: Draft): Plan => ({
  mic: d.mic ?? null,
  output: d.output?.id ?? null,
  phones: d.phones,
  stream: !!d.stream,
  defaults: d.defaults !== false,
  sources: d.sources,
  auto: Object.fromEntries(GROUPS.map((g) => [g, d.sources[g]])) as Plan["auto"],
});

// survives closing early and the windows restart the driver can ask for
const KEY = "mix-onboarding-2";
export function restore(): Draft {
  const base = fresh();
  try {
    const d = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return d ? { ...base, ...d, sources: { ...base.sources, ...d.sources } } : base;
  } catch {
    return base;
  }
}
export function store(d: Draft | null) {
  try {
    if (d) localStorage.setItem(KEY, JSON.stringify(d));
    else localStorage.removeItem(KEY);
  } catch {
    /* private window */
  }
}

/** "Microphone (2- HyperX QuadCast S)" is the QuadCast to everybody but windows. "LG ULTRAGEAR (NVIDIA
 * High Definition Audio)" is the other way round, the bracket only names the driver */
export function plain(device: string) {
  const [, kind, model] = /^([^(]+?) \((?:\d+- )?(.+)\)$/.exec(device) ?? [];
  if (!model) return device;
  return /realtek|high definition audio|display audio|usb audio device/i.test(model) ? kind : model;
}
