import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, LoaderCircle } from "lucide-react";
import { micFor } from "../micLibrary";
import { micLookFor } from "../model";
import { micLookOf } from "../mics";
import Scene from "./scenes";
import { ORDER, fresh, plain, planOf, restore, store, type Draft, type InstallResult, type Setup, type SourceKey } from "./plan";
import "../mix.css";
import "./onboarding.css";

export type { Device, Found, Group, InstallResult, Plan, Setup } from "./plan";

/** what every step gets to see */
export interface Ctx {
  setup: Setup;
  draft: Draft;
  set(next: Partial<Draft>): void;
  /** nothing to choose, a replay or already created */
  locked: boolean;
  have: SourceKey[];
  look: string;
  micName: string;
  /** picture of the headphones, empty for speakers */
  outputLook: string;
  /** the voice app on this pc, Discord if there is none */
  voiceApp: string;
}

const headset = (name: string) => {
  const known = micFor(name);
  if (known?.kind === "headset") return micLookOf(known);
  return /head|kopfh|ear|buds/i.test(name) ? "headset" : "";
};

type Phase = "idle" | "running" | "restart" | "failed";
const STEPS = [
  ["pile", "One sound"],
  ["split", "Sources"],
  ["listeners", "Mixes"],
  ["install", "Install"],
  ["gear", "Mic and headphones"],
  ["sort", "Your apps"],
  ["unknown", "Unknown apps"],
  ["voice", "Your voice"],
  ["stream", "OBS"],
  ["map", "Your setup"],
  ["apps", "Set this once"],
] as const;
export type StepId = (typeof STEPS)[number][0];

export default function Onboarding({ setup: given, close, replay = false }: { setup: Setup; close(): void; replay?: boolean }) {
  // discord first, it is the one the pictures talk about
  const setup = useMemo(() => {
    const discord = (a: { name: string }) => Number(/discord/i.test(a.name));
    return given.found ? { ...given, found: { ...given.found, voice: [...given.found.voice].sort((a, b) => discord(b) - discord(a)) } } : given;
  }, [given]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<Draft>(() => (replay ? fresh(setup.current) : restore()));
  const [phase, setPhase] = useState<Phase>("idle");
  const [note, setNote] = useState("");
  const [made, setMade] = useState<"no" | "busy" | "yes">("no");
  const [failed, setFailed] = useState("");
  const locked = replay || made === "yes";

  const set = (next: Partial<Draft>) => setDraft((d) => ({ ...d, ...next }));
  useEffect(() => {
    if (!locked) store(draft);
  }, [draft, locked]);
  useLayoutEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  // the one windows uses, or the only one. a saved one that is gone has to be picked again
  useEffect(() => {
    if (locked || !setup.mics) return;
    const all = setup.mics;
    const lost = !!draft.mic && !all.some((m) => m.id === draft.mic!.id);
    if (draft.mic !== undefined && !lost) return;
    const first = all.find((m) => m.isDefault) ?? (all.length === 1 ? all[0] : undefined);
    if (first || lost) set({ mic: first && { id: first.id, name: first.name } });
  }, [setup.mics, locked]);
  useEffect(() => {
    const all = setup.outputs;
    if (locked || !all.length || all.some((o) => o.id === draft.output)) return;
    set({ output: (all.find((o) => o.isDefault) ?? (all.length === 1 ? all[0] : undefined))?.id });
  }, [setup.outputs, locked]);

  const have = ORDER.filter((s) => (s === "system" ? true : s === "mic" ? draft.mic !== null : draft.sources[s]));
  const output = setup.outputs.find((o) => o.id === draft.output);
  const c: Ctx = {
    setup, draft, set, locked, have,
    look: draft.mic?.look ?? micLookFor(draft.mic?.name ?? "", {}),
    micName: draft.mic ? plain(draft.mic.name) : "Your mic",
    outputLook: output ? headset(output.name) : "headset",
    voiceApp: setup.found?.voice[0]?.name ?? "Discord",
  };

  // no mic, no voice step. picking and installing are over once it is locked
  const ready = setup.installed || locked;
  const steps = STEPS.filter(([id]) => !(id === "voice" && draft.mic === null) && !(id === "gear" && locked) && !(id === "install" && ready && draft.step !== id));
  const at = Math.max(0, steps.findIndex(([id]) => id === draft.step));
  const step = steps[at][0];
  const go = (to: number) => set({ step: steps[to][0], seen: [...new Set([...draft.seen, steps[to][0]])] });
  useEffect(() => document.getElementById("smo-title")?.focus(), [step]);

  const missing = setup.mics && draft.mic === undefined ? "Pick your mic" : setup.outputs.length && !draft.output ? "Pick your headphones" : "";
  const busy = made === "busy";

  async function install() {
    setPhase("running");
    setNote("");
    const r = await setup.install().catch((e: Error): InstallResult => ({ ok: false, error: e.message }));
    if (r.restartWindows) setNote("Restart Windows to finish the install. Your choices are saved, open the Mix tab after that and go on here.");
    else if (r.cancelled) setNote("Cancelled at the Windows prompt. Nothing changed.");
    else if (!r.ok) setNote(r.error || "The install failed.");
    setPhase(r.restartWindows ? "restart" : r.ok ? "idle" : "failed");
  }
  async function create() {
    setMade("busy");
    setFailed("");
    try {
      await setup.finish(planOf(draft));
      store(null);
      setMade("yes");
      setDraft((d) => ({ ...d, step: "apps", seen: STEPS.map(([id]) => id) }));
    } catch (e) {
      setFailed((e as Error).message || "That did not work.");
      setMade("no");
    }
  }

  const asks = !ready && (phase === "idle" || phase === "failed");
  const start = { label: phase === "failed" ? "Try again" : "Install", run: () => void install() };
  let main: { label: string; run?(): void } = at === steps.length - 1 ? { label: "Done", run: close } : { label: "Next", run: () => go(at + 1) };
  if (step === "install" && asks) main = start;
  if (step === "gear" && missing) main = { label: missing };
  if (step === "map" && !locked) {
    if (asks) main = start;
    else if (phase === "restart") main = { label: "Restart Windows first" };
    else if (!ready) main = { label: "Installing" };
    else if (missing) main = { label: missing, run: () => go(steps.findIndex(([id]) => id === "gear")) };
    else main = { label: busy ? "Creating" : failed ? "Try again" : "Create it", run: busy ? undefined : () => void create() };
  }

  let says = "";
  let bad = false;
  if (!locked) {
    if (phase === "running") says = step === "install" ? "Installing. The Windows prompt can hide in the taskbar. You can go on meanwhile." : "Installing";
    else if (note) [says, bad] = [note, phase === "failed"];
    else if (step === "map") [says, bad] = [failed || (busy ? "Starting your sources and mixes" : ready ? "Your sound is gone for about 2 seconds while it starts" : "Not installed yet, Windows asks once"), !!failed];
  }

  return (
    <dialog
      ref={dialog}
      className="sm smo"
      aria-labelledby="smo-title"
      onCancel={(e) => {
        // escape in the picture picker is not for us, and creating has to end first
        if (e.target !== dialog.current) return;
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="smo-bar" aria-hidden>
        Setsu Mix
      </div>
      <Scene c={c} id={step} state={busy ? "busy" : (step === "install" || step === "map") && !ready ? "ghost" : "live"} />
      <nav>
        <button className="smo-later" disabled={busy} style={{ visibility: locked && main.label === "Done" ? "hidden" : undefined }} onClick={close}>
          {locked ? "Close" : "Finish later"}
        </button>
        <ol aria-label="Steps">
          {steps.map(([id, name], i) => (
            <li key={id}>
              <button aria-label={name} title={name} aria-current={i === at ? "step" : undefined} data-done={i < at} disabled={busy || (!locked && !draft.seen.includes(id))} onClick={() => go(i)} />
            </li>
          ))}
        </ol>
        <div>
          {says ? (
            <p role="status" data-bad={bad}>
              {phase === "running" ? <LoaderCircle className="sm-spin" /> : null}
              {says}
            </p>
          ) : null}
          {step === "install" && asks ? <button onClick={() => go(at + 1)}>Later</button> : null}
          {at ? (
            <button aria-label="Back" title="Back" disabled={busy} onClick={() => go(at - 1)}>
              <ArrowLeft />
            </button>
          ) : null}
          <button className="smo-next" disabled={!main.run} onClick={main.run}>
            {busy ? <LoaderCircle className="sm-spin" /> : null}
            {main.label}
            {main.label === "Done" ? <Check /> : main.label === "Next" ? <ArrowRight /> : null}
          </button>
        </div>
      </nav>
    </dialog>
  );
}
