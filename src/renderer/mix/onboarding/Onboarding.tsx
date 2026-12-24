import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, LoaderCircle } from "lucide-react";
import { micFor } from "../micLibrary";
import { micLookFor } from "../model";
import { micLookOf } from "../mics";
import { useAppIcon } from "../parts";
import Clips, { picked, settled } from "./Clips";
import Keys from "./Keys";
import Scene, { DOES, START, todo, type Demo } from "./scenes";
import { GROUPS, MIXES, ORDER, SOURCES, fresh, plain, planOf, restore, store, type ClipPlan, type Device, type Draft, type Found, type Group, type InstallResult, type Setup, type SourceKey } from "./plan";
import { useDevices } from "./useDevices";
import "../mix.css";
import "./onboarding.css";

export type { ClipPlan, Device, Found, Group, InstallResult, Plan, Setup } from "./plan";

/** what every step gets to see */
export interface Ctx {
  setup: Setup;
  draft: Draft;
  set(next: Partial<Draft>): void;
  /** nothing to choose, a replay or already created */
  locked: boolean;
  /** created just now */
  made: boolean;
  have: SourceKey[];
  mics: Device[] | null;
  outputs: Device[];
  look: string;
  micName: string;
  /** picture of the headphones, empty for speakers */
  outputLook: string;
  /** the one from the device name alone */
  outputPlain: string;
  colors: { mic: string; headphones: string };
  /** the voice app on this pc, Discord if there is none */
  voiceApp: string;
  /** do you stream */
  answer(yes: boolean): void;
  /** may setsu mix be the windows default */
  allow(yes: boolean): void;
  /** apps the user has to set up, setsu cannot */
  todo: Todo[];
  did: Todo[];
  tick(app: Todo): void;
}

type Todo = "voice" | "obs";
const headset = (name: string) => {
  const known = micFor(name);
  if (known?.kind === "headset") return micLookOf(known);
  return /head|kopfh|ear|buds/i.test(name) ? "headset" : "";
};
// the same device again, by id or by name
const same = (list: Device[], d: { id: string; name: string } | null | undefined) => d && (list.find((l) => l.id === d.id) ?? list.find((l) => l.name === d.name));
const theOne = (list: Device[]) => list.find((d) => d.isDefault) ?? (list.length === 1 ? list[0] : undefined);

// says which apps have a picture, the ones without go last
function Probe({ path, has }: { path: string; has(path: string): void }) {
  const src = useAppIcon(path);
  useEffect(() => {
    if (src) has(path);
  }, [src]);
  return null;
}

type Phase = "idle" | "running" | "restart" | "failed";
const STEPS = [
  ["phones", "Headphones"],
  ["mic", "Mic"],
  ["pile", "One volume"],
  ["split", "Sources"],
  ["sort", "Your apps"],
  ["unknown", "Unknown apps"],
  ["you", "Mixes"],
  ["voice", "Your friends"],
  ["ask", "Streaming"],
  ["obs", "OBS"],
  ["defaults", "Default devices"],
  ["map", "Your setup"],
  ["clips", "Your clips"],
  ["keys", "Volume keys"],
  ["apps", "Your other apps"],
] as const;
export type StepId = (typeof STEPS)[number][0];

/** dev only, the ? button with devMode in settings.json. what somebody new gets, the install and Finish are fake */
export function TestRun({ setup, close }: { setup: Setup; close(): void }) {
  const [installed, setInstalled] = useState(false);
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  const fake: Setup = {
    ...setup,
    installed,
    current: undefined,
    install: async () => {
      await wait(1800);
      setInstalled(true);
      return { ok: true };
    },
    finish: () => wait(1500),
    record: () => wait(600),
  };
  return <Onboarding setup={fake} close={close} test />;
}

export default function Onboarding({ setup: given, close, replay = false, test = false }: { setup: Setup; close(): void; replay?: boolean; test?: boolean }) {
  const [pictured, setPictured] = useState<ReadonlySet<string>>(new Set());
  const has = useCallback((path: string) => setPictured((all) => new Set(all).add(path)), []);
  // discord first, it is the one the pictures talk about, then what has an icon
  const setup = useMemo(() => {
    if (!given.found) return given;
    const rank = (a: Found) => Number(/discord/i.test(a.name)) * 2 + Number(pictured.has(a.path));
    const found = Object.fromEntries(GROUPS.map((g) => [g, [...(given.found![g] ?? [])].sort((a, b) => rank(b) - rank(a))])) as Record<Group, Found[]>;
    return { ...given, found };
  }, [given, pictured]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<Draft>(() => (replay ? { ...fresh(given.current), step: "pile", seen: ["pile"] } : test ? fresh() : restore()));
  const [demo, setDemo] = useState<Demo>(START);
  const [nudge, setNudge] = useState(0);
  const [did, setDid] = useState<Todo[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [note, setNote] = useState("");
  const [made, setMade] = useState<"no" | "busy" | "yes">("no");
  const [failed, setFailed] = useState("");
  // the recorder's tracks, there until the user said yes or no
  const [tracks, setTracks] = useState<ClipPlan | null>(null);
  const [clips, setClips] = useState<string[]>([]);
  const [recording, setRecording] = useState(false);
  const locked = replay || made === "yes";

  const set = (next: Partial<Draft>) => setDraft((d) => ({ ...d, ...next }));
  useEffect(() => {
    if (!locked && !test) store(draft);
  }, [draft, locked, test]);
  useLayoutEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  const early = useDevices(!replay && (!setup.mics || !setup.outputs.length));
  const mics = setup.mics ?? early?.mics ?? null;
  const outputs = setup.outputs.length ? setup.outputs : early?.outputs ?? [];
  // the one windows uses, or the only one. a saved one that is gone has to be picked again
  useEffect(() => {
    if (locked || !mics || draft.mic === null) return;
    const now = same(mics, draft.mic);
    if (now && now.id === draft.mic?.id) return;
    const next = now ?? theOne(mics);
    if (next || draft.mic) set({ mic: next && { ...(now ? draft.mic : { color: draft.mic?.color }), id: next.id, name: next.name } });
  }, [mics, locked]);
  useEffect(() => {
    if (locked || !outputs.length) return;
    const now = same(outputs, draft.output);
    if (now && now.id === draft.output?.id) return;
    const next = now ?? theOne(outputs);
    if (next || draft.output) set({ output: next && { id: next.id, name: next.name } });
  }, [outputs, locked]);

  const have = ORDER.filter((s) => (s === "system" ? true : s === "mic" ? draft.mic !== null : draft.sources[s]));
  const output = same(outputs, draft.output) ?? draft.output;

  // no mic, no friends to hear it. picking is over once it is locked
  const ready = setup.installed || locked;
  // the new mic is only there to pick once it is created
  const chores: Todo[] = [...(draft.mic ? (["voice"] as const) : []), ...(draft.stream ? (["obs"] as const) : [])];
  // it works on the real volumes, so they have to be there
  const keys = locked && !!window.setsuMix?.overlay;
  const steps = STEPS.filter(([id]) => !(id === "voice" && draft.mic === null) && !((id === "phones" || id === "mic" || id === "defaults") && locked) && !(id === "obs" && !draft.stream) && !(id === "clips" && !tracks) && !(id === "keys" && !keys) && !(id === "apps" && (!locked || !chores.length)));
  const at = Math.max(0, steps.findIndex(([id]) => id === draft.step));
  const step = steps[at][0];
  const visit = (id: StepId, more?: Partial<Draft>) => setDraft((d) => ({ ...d, ...more, step: id, seen: [...new Set([...d.seen, id])] }));
  const go = (to: number) => visit(steps[to][0]);
  useEffect(() => {
    setNudge(0);
    document.getElementById("smo-title")?.focus();
  }, [step]);

  const c: Ctx = {
    setup, draft, set, locked, have, mics, outputs,
    made: made === "yes",
    look: draft.mic?.look ?? micLookFor(draft.mic?.name ?? "", {}),
    micName: draft.mic ? plain(draft.mic.name) : "Your mic",
    outputPlain: output?.name ? headset(output.name) : "headset",
    outputLook: draft.phones.look ?? (output?.name ? headset(output.name) : "headset"),
    colors: { mic: draft.mic?.color ?? SOURCES.mic.color, headphones: draft.phones.color ?? MIXES.headphones.color },
    voiceApp: setup.found?.voice[0]?.name ?? "Discord",
    todo: chores,
    did,
    tick: (app) => setDid((d) => (d.includes(app) ? d.filter((a) => a !== app) : [...d, app])),
    answer: (stream) => visit(stream ? "obs" : locked ? "map" : "defaults", { stream }),
    allow: (defaults) => visit("map", { defaults }),
  };
  const missing = mics && draft.mic === undefined ? ["Pick your mic", "mic"] : outputs.length && !draft.output ? ["Pick your headphones", "phones"] : null;
  const busy = made === "busy";
  const task = todo(step, demo, have);
  // people click Next until it is over and have learned nothing. a step they were past does not wait again
  const held = !!task && !draft.seen.includes(steps[at + 1]?.[0]);

  async function install() {
    setPhase("running");
    setNote("");
    const r = await setup.install().catch((e: Error): InstallResult => ({ ok: false, error: e.message }));
    if (r.restartWindows) setNote("Restart Windows to finish the install. Your choices are saved, open the Mix tab after that and go on here.");
    else if (r.cancelled) setNote("Cancelled at the Windows prompt. Nothing changed.");
    else if (!r.ok) setNote(r.error || "The install failed.");
    setPhase(r.restartWindows ? "restart" : r.ok ? "idle" : "failed");
    // it is on now, so the one volume comes apart. not if the user went ahead meanwhile
    if (r.ok && !r.restartWindows) setDraft((d) => (d.step === "pile" ? { ...d, step: "split", seen: [...new Set([...d.seen, "split"])] } : d));
  }
  async function create() {
    setMade("busy");
    setFailed("");
    try {
      // the one on screen, picked or found by name
      const plan = planOf({ ...draft, phones: { look: c.outputLook || undefined, color: draft.phones.color } });
      await setup.finish(plan);
      if (!test) store(null);
      const now = await setup.clips(plan).catch(() => null);
      setMade("yes");
      if (now && !settled(now)) {
        setTracks(now);
        setClips(picked(now));
        visit("clips");
      } else rest();
    } catch (e) {
      setFailed((e as Error).message || "That did not work.");
      setMade("no");
    }
  }

  // what comes after the clips
  function rest() {
    if (window.setsuMix?.overlay) visit("keys");
    else if (chores.length) visit("apps");
    else visit("map");
  }
  function leaveClips() {
    rest();
    setTracks(null);
  }
  async function record() {
    setRecording(true);
    setFailed("");
    try {
      await setup.record(tracks!.next.map((t) => t.id!).filter((id) => clips.includes(id)));
      leaveClips();
    } catch (e) {
      setFailed((e as Error).message);
    }
    setRecording(false);
  }

  const asks = !ready && (phase === "idle" || phase === "failed");
  const start = { label: phase === "failed" ? "Try again" : "Turn on Setsu Mix", run: () => void install() };
  let main: { label: string; run?(): void } = at === steps.length - 1 ? { label: "Done", run: close } : { label: "Next", run: () => go(at + 1) };
  if (step === "phones" && missing?.[1] === "phones") main = { label: missing[0] };
  else if (step === "mic" && missing?.[1] === "mic") main = { label: missing[0] };
  else if ((step === "ask" && draft.stream === undefined) || (step === "defaults" && draft.defaults === undefined)) main = { label: "Next" };
  else if (step === "pile" && !locked) {
    if (asks) main = start;
    else if (phase === "running") main = { label: "Turning on" };
    else if (ready) main = { label: "Turn on Setsu Mix", run: () => go(at + 1) };
  } else if (step === "map" && !locked) {
    if (asks) main = start;
    else if (phase === "restart") main = { label: "Restart Windows first" };
    else if (!ready) main = { label: "Installing" };
    // picked before the install, the engine has not named its devices yet
    else if (!setup.mics && draft.mic) main = { label: "Looking for your mic" };
    else if (missing) main = { label: missing[0], run: () => visit(missing[1] as StepId) };
    else main = { label: busy ? "Starting" : failed ? "Try again" : "Finish", run: busy ? undefined : () => void create() };
  }

  if (step === "clips") main = { label: recording ? "Changing" : "Change my clips", run: recording || !clips.length ? undefined : () => void record() };
  if (step === "apps" && chores.some((a) => !did.includes(a))) main = { label: "I'll do it later", run: close };
  if (held) main.run = () => setNudge((n) => n + 1);

  let says = "";
  let bad = false;
  if (!locked) {
    if (phase === "running") says = step === "pile" ? "Installing, up to a minute. The Windows prompt can hide in the taskbar." : "Installing";
    else if (note) [says, bad] = [note, phase === "failed"];
    else if (step === "pile" && asks && !held) says = "Windows asks once, maybe it wants a restart.";
    else if (DOES.includes(step)) says = "Just to try it, nothing changes on your PC.";
    else if (step === "map") [says, bad] = [failed || (busy ? "Starting your sources and mixes" : ready ? "Your sound is gone for about 2 seconds" : "Not installed yet, Windows asks once"), !!failed];
  }
  if (step === "clips") [says, bad] = [failed || "The recorder restarts for this. The last minutes it holds are gone.", !!failed];
  const ahead = step === "clips" ? (recording ? "" : "Keep it as it is") : step === "pile" && !ready && !held ? (phase === "running" ? "Go on meanwhile" : phase === "restart" ? "" : "Look around first") : "";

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
      {given.found ? GROUPS.flatMap((g) => (given.found![g] ?? []).slice(0, 8).map((a) => <Probe key={a.path} path={a.path} has={has} />)) : null}
      <div className="smo-bar" aria-hidden>
        Setsu Mix{test ? <b>Demonstration only</b> : null}
      </div>
      {step === "keys" ? <Keys fresh={!replay && !test} next={main.label} done={main.run ?? close} /> : step === "clips" && tracks ? <Clips plan={tracks} on={clips} set={setClips} busy={recording} /> : <Scene c={c} id={step} state={busy ? "busy" : "live"} demo={demo} change={(next) => setDemo((d) => ({ ...d, ...next }))} nudge={nudge} />}
      <nav>
        <button className="smo-later" disabled={busy} style={{ visibility: locked && main.label === "Done" ? "hidden" : undefined }} onClick={close}>
          {locked ? "Close" : "Finish later"}
        </button>
        <ol aria-label="Steps">
          {steps.map(([id, name], i) => (
            <li key={id}>
              <button aria-label={name} title={name} aria-current={i === at ? "step" : undefined} data-done={i < at} disabled={busy || !draft.seen.includes(id)} onClick={() => go(i)} />
            </li>
          ))}
        </ol>
        <div>
          {says ? (
            <p role="status" data-bad={bad} data-up={step === "pile"}>
              {phase === "running" ? <LoaderCircle className="sm-spin" /> : null}
              {says}
            </p>
          ) : null}
          {ahead ? <button onClick={() => (step === "clips" ? leaveClips() : go(at + 1))}>{ahead}</button> : null}
          {at && step !== "clips" ? (
            <button aria-label="Back" title="Back" disabled={busy} onClick={() => go(at - 1)}>
              <ArrowLeft />
            </button>
          ) : null}
          {step === "keys" ? null : <button className="smo-next" disabled={!main.run} aria-disabled={held} data-done={DOES.includes(step) && !task} onClick={main.run}>
            {busy || recording ? <LoaderCircle className="sm-spin" /> : null}
            {main.label}
            {main.label === "Done" ? <Check /> : main.label === "Next" ? <ArrowRight /> : null}
          </button>}
        </div>
      </nav>
    </dialog>
  );
}
