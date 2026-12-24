import { useEffect, useState } from "react";
import { call, refresh, useMixStore, type Snapshot } from "./engine";
import type { MixState } from "./model";
import type { ClipPlan, Device, Found, Group, Plan, Setup } from "./onboarding/Onboarding";

// what the onboarding needs from the engine and setsu. openwave/src/starter.rs builds the plan

let latest: Snapshot | null = null;

async function until(done: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
  return true;
}

async function install(): ReturnType<Setup["install"]> {
  const result = await window.setsuMix!.setup!().catch((e: Error) => ({ ok: false, error: e.message }));
  // the tray app starts the engine, the next step wants its mics
  if (result.ok && !("restartWindows" in result && result.restartWindows)) {
    if (!(await until(() => !!latest?.online && !!latest.state, 30000))) return { ok: false, error: "The audio engine did not start. Restart Windows and open this again." };
  }
  return result;
}

async function finish(plan: Plan) {
  await call({ cmd: "starter", ...plan }, true);
  // it restarts for the mic and windows brings the new devices up, a few seconds each time
  await until(() => !latest?.online, 3000);
  const up = await until(() => !!latest?.online && !!latest.state?.ready && latest.state.sources.some((s) => s.kind === "source" && s.available), 40000);
  if (!up) throw new Error("Windows did not bring up the new devices. Restart Windows, your choices are saved.");
  await refresh();
  // System first like in the pictures, the mic last. the engine's own order puts mics in front
  const rank = ["System", "Games", "Voice Chat", "Music", "Browser", "Effects"];
  const place = (s: { kind: string; device: string }) => (s.kind === "mic" ? 99 : rank.includes(s.device) ? rank.indexOf(s.device) : 50);
  const ids = [...(latest?.state?.sources ?? [])].sort((a, b) => place(a) - place(b)).map((s) => s.id);
  await call({ cmd: "source_order", ids }, true).catch(() => undefined);
}

// without the defaults everything still ends on the real speaker, and that is what the recorder has
async function clips(plan: Plan): Promise<ClipPlan | null> {
  const recorder = window.setsuMix?.recorder;
  const state = latest?.state;
  if (!plan.defaults || !recorder?.plan || !state) return null;
  // no Effects, they are in Mic FX already and would be in there twice
  const sources = ["System", "Games", "Voice Chat", "Music", "Browser"].map((name) => state.sources.find((s) => s.kind === "source" && s.device === name)?.id);
  const mic = plan.mic ? state.mixes.find((m) => m.name === "Mic FX")?.id : undefined;
  const ids = [...sources, mic].filter((id): id is string => !!id);
  // windows lists the new devices one by one
  for (let tries = 0; tries < 12; tries++) {
    const r = await recorder.plan(ids).catch(() => null);
    if (!r?.ok) return null;
    if (r.next.length === ids.length && r.next.every((t) => t.available)) return { now: r.now, next: r.next };
    await new Promise((done) => setTimeout(done, 700));
  }
  return null;
}

async function record(ids: string[]) {
  const r = await window.setsuMix!.recorder!.replace!(ids);
  if (!r.ok) throw new Error(r.error === "not_available" ? "Windows does not have all of them right now. Try again in a moment." : "The recorder did not take it.");
}

// a replay draws what is there, a source counts by its group or its name
function current({ sources, mixes, outputs, autoApps }: MixState): Plan {
  const named = (name: string) => sources.some((s) => s.kind === "source" && s.device === name);
  const auto = (group: Group) => autoApps?.find((a) => a.group === group);
  const mic = sources.find((s) => s.kind === "mic");
  const phones = mixes.find((m) => m.kind === "headphones");
  const output = phones?.output;
  return {
    mic: mic ? { id: mic.id, name: mic.device, look: mic.mic, color: mic.color } : null,
    output: outputs.some((o) => o.id === output) ? output! : null,
    phones: phones && { look: phones.picture, color: phones.color },
    stream: mixes.some((m) => m.kind === "stream"),
    sources: {
      games: !!auto("games") || named("Games"), voice: !!auto("voice") || named("Voice Chat"), music: !!auto("music") || named("Music"),
      browser: !!auto("browser") || named("Browser"), effects: named("Effects"),
    },
    auto: { games: !!auto("games")?.on, voice: !!auto("voice")?.on, music: !!auto("music")?.on, browser: !!auto("browser")?.on },
  };
}

export function useSetup(installed: boolean, open: boolean): Setup {
  const snap = useMixStore();
  latest = snap;
  const { online, state } = snap;
  const [mics, setMics] = useState<Setup["mics"]>(null);
  const [speaker, setSpeaker] = useState("");
  const [found, setFound] = useState<Setup["found"]>(null);
  useEffect(() => {
    if (!open || !online) return;
    let live = true;
    const load = () => {
      call({ cmd: "inputs" }, true).then((r: { inputs: Device[]; speaker?: string }) => {
        if (!live) return;
        setMics(r.inputs);
        setSpeaker(r.speaker ?? "");
      }, () => undefined);
      call({ cmd: "auto_found" }, true).then((r: { found: Record<string, Found[]> }) => live && setFound(r.found as Setup["found"]), () => undefined);
    };
    load();
    // someone plugs their mic in while reading
    const timer = window.setInterval(load, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [open, online]);
  const outputs = (state?.outputs ?? []).filter((o) => o.id !== "windows-default").map((o) => ({ ...o, isDefault: o.name === speaker }));
  return { installed, mics, found, outputs, install, finish, clips, record, current: state?.ready ? current(state) : undefined };
}
