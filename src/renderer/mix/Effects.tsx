import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, ChevronDown, GripVertical, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { call, deck, effectCall } from "./engine";
import Equalizer from "./Equalizer";
import { response, toFreq, type Band } from "./eq";
import type { ChainEffect, MicChain, MicDsp, Source } from "./model";
import { Toggle, useDismiss, useThrottle } from "./parts";

type Patch = { [K in keyof MicDsp]?: Partial<MicDsp[K]> };
type Edit = (patch: Patch) => void;

const BUILTINS: Record<string, [name: string, kind: string, what: string]> = {
  shape: ["Shape", "equalizer", "Bass, presence and air, up to 24 bands"],
  even: ["Even out", "compressor", "Brings loud and quiet parts closer together"],
  gate: ["Quiet room", "gate", "Goes silent below a level you set"],
  voice: ["Noise removal", "built in, DeepFilterNet", "For voices. Takes out fans, keys and street noise"],
};

type Key = Source["key"];
const send = (key: Key, body: Record<string, unknown>) => effectCall(key, body).catch(() => undefined);

// what the user is dragging wins over the engine until it had time to answer
function useDsp(which: Key, chain: MicChain) {
  const [draft, setDraft] = useState<{ dsp: MicDsp; voice: number } | null>(null);
  const timer = useRef(0);
  const waiting = useRef<{ dsp: Patch; voice?: number }>({ dsp: {} });
  const flush = useThrottle(() => {
    const body = waiting.current;
    waiting.current = { dsp: {} };
    void send(which, { op: "set", ...body });
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  const now = draft ?? { dsp: chain.dsp, voice: chain.voice };
  const hold = (next: typeof now) => {
    setDraft(next);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDraft(null), 700);
    flush(undefined);
  };
  const edit: Edit = (patch) => {
    const dsp = { ...now.dsp };
    const out = waiting.current.dsp as Record<string, object>;
    for (const [key, value] of Object.entries(patch)) {
      Object.assign(dsp, { [key]: { ...now.dsp[key as keyof MicDsp], ...value } });
      out[key] = { ...out[key], ...value };
    }
    hold({ ...now, dsp });
  };
  const setVoice = (voice: number) => {
    waiting.current.voice = voice;
    hold({ ...now, voice });
  };
  return { ...now, edit, setVoice };
}

// the chain top to bottom, one effect open at a time, the rest folded to a row that still shows what
// it is doing
export default function Effects({ source, head, foot }: { source: Source; head: ReactNode; foot: ReactNode }) {
  const chain = source.chain!;
  const which = source.key;
  const dsp = useDsp(which, chain);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const { order, handle, dragging, row } = useReorder(chain.effects.map((e) => e.id), (effect, before) => void send(which, { op: "move", effect, before }));
  const effects = order.map((id) => chain.effects.find((e) => e.id === id)).filter((e) => !!e);

  const add = async (body: Record<string, unknown>) => {
    setAdding(false);
    const reply = await send(which, { op: "add", ...body });
    if (reply?.effect) setOpen(reply.effect);
  };

  return (
    <section className="sm-chain">
      <div className="sm-chain-head">
        <strong>Effects</strong>
        <small>{source.kind === "mic" ? "run top to bottom, changes are live" : "built in ones run first, then your VSTs. changes are live"}</small>
        <button className="sm-chip" data-panel-anchor aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <Plus /> Add effect or VST
        </button>
        {adding ? <AddEffect chain={chain} add={add} close={() => setAdding(false)} /> : null}
      </div>
      {source.bypassed && effects.length ? (
        <div className="sm-row sm-bypassed">
          <span>All effects are off.</span>
          <button className="sm-chip" onClick={() => void deck("setChannel", { id: source.id, isBypassed: false })}>
            Turn on
          </button>
        </div>
      ) : null}
      <div className="sm-wire">
        {head}
        {effects.map((e, i) => (
          <div key={e.id} ref={row(e.id)} className="sm-node" data-off={!e.enabled} data-dragging={dragging === e.id}>
            <span className="sm-num">{i + 1}</span>
            <Effect
              effect={e}
              which={which}
              source={source}
              dsp={dsp}
              grip={handle(e.id)}
              open={open === e.id}
              toggle={() => setOpen(open === e.id ? null : e.id)}
            />
          </div>
        ))}
        {effects.length ? null : (
          <div className="sm-node">
            <span className="sm-num">
              <Plus size={12} />
            </span>
            <button className="sm-effect sm-effect-empty" data-panel-anchor onClick={() => setAdding(true)}>
              No effects yet, the sound goes out as it comes in.
            </button>
          </div>
        )}
        {foot}
      </div>
    </section>
  );
}

type Dsp = ReturnType<typeof useDsp>;

function Effect({ effect, which, source, dsp, grip, open, toggle }: { effect: ChainEffect; which: Key; source: Source; dsp: Dsp; grip: object; open: boolean; toggle(): void }) {
  const builtin = BUILTINS[effect.id];
  const name = builtin ? builtin[0] : effect.name;
  const busy = effect.enabled && effect.status === "loading";
  const box = useRef<HTMLDivElement>(null);
  // the eq is tall, opened low in the list most of it would be under the edge
  useEffect(() => {
    if (open) box.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <div className="sm-fx" data-open={open} ref={box}>
      <div className="sm-fx-head">
        <button className="sm-grip" aria-label={`Move ${name}, arrow keys work too`} {...grip}>
          <GripVertical />
        </button>
        <button className="sm-fx-name" aria-expanded={open} onClick={toggle}>
          <strong>{name}</strong>
          <small>{builtin ? builtin[1] : effect.format}</small>
        </button>
        {effect.error ? <span className="sm-fx-error" title={effect.error}>{busy ? "Restarting" : "Did not load"}</span> : <Mini effect={effect} which={which} dsp={dsp} busy={busy} />}
        {builtin ? null : (
          <button className="sm-chip" onClick={() => void send(which, { op: "window", effect: effect.id })}>
            <AppWindow /> Open window
          </button>
        )}
        <Toggle on={effect.enabled} label={name} onChange={(enabled) => void send(which, { op: "enable", effect: effect.id, enabled })} />
        <button className="sm-icon-btn sm-fold" aria-label={open ? "Fold " + name : "Open " + name} aria-expanded={open} onClick={toggle}>
          <ChevronDown />
        </button>
      </div>
      {open ? (
        <div className="sm-fx-body">
          {effect.id === "shape" ? <Equalizer which={which} bands={dsp.dsp.shape.bands} set={(bands) => dsp.edit({ shape: { bands } })} /> : null}
          {effect.id === "even" ? <EvenBody dsp={dsp} which={which} /> : null}
          {effect.id === "gate" ? <GateBody dsp={dsp} which={which} source={source} /> : null}
          {effect.id === "voice" ? <VoiceBody dsp={dsp} mic={source.kind === "mic"} /> : null}
          {builtin ? null : <PluginBody effect={effect} which={which} />}
          <button className="sm-link sm-fx-remove" onClick={() => void send(which, { op: "remove", effect: effect.id })}>
            <Trash2 /> Remove
          </button>
        </div>
      ) : null}
    </div>
  );
}

// engine.ts useMeters fills everything with data-mic, react only draws the shell
function Mini({ effect, which, dsp, busy }: { effect: ChainEffect; which: Key; dsp: Dsp; busy: boolean }) {
  if (busy) {
    return (
      <span className="sm-fx-mini">
        <Loader2 className="sm-spin" /> Loading
      </span>
    );
  }
  if (!effect.enabled) return <span className="sm-fx-mini">off</span>;
  switch (effect.id) {
    case "shape":
      return (
        <svg className="sm-fx-mini sm-eq-mini" viewBox="0 0 120 26" preserveAspectRatio="none" aria-hidden>
          <path d={curve(dsp.dsp.shape.bands, 120, 26, 48)} />
        </svg>
      );
    case "even":
      return (
        <span className="sm-fx-mini">
          <i className="sm-gr" data-mic={which + ":even"} />
          <span className="sm-db" data-mic={which + ":evenDb"} />
        </span>
      );
    case "gate":
      return <span className="sm-pill sm-fx-mini" data-mic={which + ":gate"} />;
    case "voice":
      return <span className="sm-fx-mini">{Math.round(dsp.voice * 100)}%</span>;
    default:
      return <span className="sm-fx-mini" data-mic={`${which}:cpu:${effect.id}`} />;
  }
}

const RANGE = 18;
const FREQS = (n: number) => Array.from({ length: n + 1 }, (_, i) => toFreq(i / n));
function curve(bands: Band[], w: number, h: number, points: number) {
  const db = response(bands, FREQS(points));
  const y = (v: number) => (h / 2 - (Math.max(-RANGE * 1.2, Math.min(RANGE * 1.2, v)) / RANGE) * (h / 2)).toFixed(1);
  return db.map((v, i) => `${i ? "L" : "M"}${((i / points) * w).toFixed(1)} ${y(v)}`).join("");
}

function Knob({ label, value, min, max, step = 1, show, onChange }: { label: string; value: number; min: number; max: number; step?: number; show(v: number): string; onChange(v: number): void }) {
  return (
    <label className="sm-knob">
      <span>{label}</span>
      <input
        className="sm-hslider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ "--level": ((value - min) / (max - min)) * 100 + "%" } as CSSProperties}
        onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
      />
      <output>{show(value)}</output>
    </label>
  );
}

const db = (v: number) => (v > 0 ? "+" : "") + v.toFixed(v % 1 ? 1 : 0) + " dB";
const ms = (v: number) => Math.round(v) + " ms";

type Comp = MicDsp["compressor"];
// the engine keeps f32, -20.8 comes back as -20.799999, so compare loosely
const COMP_PRESETS: [string, Partial<Comp>][] = [
  ["Gentle", { threshold_db: -20, ratio: 2, attack_ms: 15, release_ms: 180, knee_db: 8, makeup_gain_db: 2 }],
  ["Podcast", { threshold_db: -24, ratio: 3.5, attack_ms: 8, release_ms: 140, knee_db: 6, makeup_gain_db: 5 }],
  // RoughRider3 the way the numbers were measured, see BuiltinCompressor
  ["Radio voice", { threshold_db: -20.8, ratio: 4, attack_ms: 10, release_ms: 250, knee_db: 0.8, makeup_gain_db: 5 }],
  ["Always loud", { threshold_db: -30, ratio: 6, attack_ms: 4, release_ms: 90, knee_db: 6, makeup_gain_db: 9 }],
];

function EvenBody({ dsp, which }: { dsp: Dsp; which: Key }) {
  const c = dsp.dsp.compressor;
  const set = (patch: Partial<Comp>) => dsp.edit({ compressor: patch });
  // in against out, -60 to 0 dB both ways, same knee as the engine
  const line = Array.from({ length: 61 }, (_, i) => {
    const over = i - 60 - c.threshold_db;
    const slope = 1 - 1 / c.ratio;
    const cut = c.knee_db > 0 && 2 * over < c.knee_db ? (slope * Math.max(0, over + c.knee_db / 2) ** 2) / (2 * c.knee_db) : Math.max(0, over) * slope;
    return `${i ? "L" : "M"}${i * 3} ${(180 - Math.max(0, Math.min(60, i - cut + c.makeup_gain_db)) * 3).toFixed(1)}`;
  }).join("");
  return (
    <div className="sm-even">
      <svg className="sm-curve" viewBox="0 0 180 180" aria-hidden>
        <path className="sm-curve-flat" d="M0 180L180 0" />
        <line x1={(c.threshold_db + 60) * 3} x2={(c.threshold_db + 60) * 3} y1="0" y2="180" />
        <path d={line} />
      </svg>
      <div className="sm-knobs">
        <Knob label="Starts at" value={c.threshold_db} min={-60} max={0} step={0.1} show={db} onChange={(threshold_db) => set({ threshold_db })} />
        <Knob label="Strength" value={c.ratio} min={1} max={12} step={0.5} show={(v) => v.toFixed(1) + ":1"} onChange={(ratio) => set({ ratio })} />
        <Knob label="Louder after" value={c.makeup_gain_db} min={0} max={24} step={0.5} show={db} onChange={(makeup_gain_db) => set({ makeup_gain_db })} />
        <Knob label="Grabs in" value={c.attack_ms} min={1} max={100} show={ms} onChange={(attack_ms) => set({ attack_ms })} />
        <Knob label="Lets go in" value={c.release_ms} min={20} max={1000} step={10} show={ms} onChange={(release_ms) => set({ release_ms })} />
        <div className="sm-even-now">
          <span>Turning down</span>
          <i className="sm-gr" data-mic={which + ":even"} />
          <span className="sm-db" data-mic={which + ":evenDb"} />
        </div>
      </div>
      <div className="sm-presets">
        <small>Presets</small>
        {COMP_PRESETS.map(([name, preset]) => (
          <button key={name} aria-pressed={Object.entries(preset).every(([k, v]) => Math.abs(Number(c[k as keyof Comp]) - Number(v)) < 0.01)} onClick={() => set(preset)}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}

function GateBody({ dsp, which, source }: { dsp: Dsp; which: Key; source: Source }) {
  const g = dsp.dsp.noise_gate;
  const set = (patch: Partial<MicDsp["noise_gate"]>) => dsp.edit({ noise_gate: patch });
  // it reads rms, after the effects above it. off it measures nothing, then the mic's own level will do
  const meter = g.enabled ? { "data-mic": which + ":gateLevel" } : { "data-meter": source.id };
  return (
    <div className="sm-gate">
      <div key={String(g.enabled)} className="sm-gate-level" {...meter} style={{ "--at": ((g.open_threshold_db + 60) / 60) * 100 + "%" } as CSSProperties}>
        <i />
        <input
          type="range"
          min={-60}
          max={0}
          step={0.1}
          value={g.open_threshold_db}
          aria-label="Opens at"
          onChange={(e) => set({ open_threshold_db: e.currentTarget.valueAsNumber })}
        />
      </div>
      <p className="sm-hint">Opens at {db(g.open_threshold_db)}. {source.kind === "mic" ? "Put the line above the noise of your room and below your voice." : "Put the line above the noise and below what you want to hear."}</p>
      <div className="sm-knobs">
        <Knob label="Stays open" value={g.hold_ms} min={0} max={800} step={10} show={ms} onChange={(hold_ms) => set({ hold_ms })} />
        <Knob label="Fades out in" value={g.release_ms} min={10} max={1000} step={10} show={ms} onChange={(release_ms) => set({ release_ms })} />
        <Knob label="How quiet" value={g.range_db} min={-80} max={0} show={(v) => (v <= -80 ? "Silent" : db(v))} onChange={(range_db) => set({ range_db })} />
      </div>
    </div>
  );
}

function VoiceBody({ dsp, mic }: { dsp: Dsp; mic: boolean }) {
  return (
    <div className="sm-gate">
      <div className="sm-knobs">
        <Knob label="Strength" value={Math.round(dsp.voice * 100)} min={0} max={100} show={(v) => v + "%"} onChange={(v) => dsp.setVoice(v / 100)} />
      </div>
      <p className="sm-hint">{mic ? "Turns the mic mono and adds about 20 ms on top of the 30 ms the first plugin or this costs." : "Made for voices, music suffers. Turns the sound mono and adds about 20 ms."}</p>
    </div>
  );
}

function PluginBody({ effect, which }: { effect: ChainEffect; which: Key }) {
  const [name, setName] = useState<string | null>(null);
  const save = () => {
    if (name !== null && name.trim() !== effect.name) void send(which, { op: "rename", effect: effect.id, name });
    setName(null);
  };
  return (
    <>
      {effect.error ? <p className="sm-fx-why">{effect.error}</p> : null}
      <p className="sm-hint">
        {effect.file}. Its settings are in its own window and are saved as you change them.
      </p>
      {name === null ? (
        <button className="sm-link" onClick={() => setName(effect.name)}>
          <Pencil /> Rename
        </button>
      ) : (
        <input
          className="sm-name"
          autoFocus
          value={name}
          maxLength={80}
          aria-label="Effect name"
          placeholder={effect.file}
          onChange={(e) => setName(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") setName(null);
          }}
        />
      )}
    </>
  );
}

interface Plugin {
  name: string;
  path: string;
  format: string;
}

function AddEffect({ chain, add, close }: { chain: MicChain; add(body: Record<string, unknown>): void; close(): void }) {
  const ref = useDismiss(true, close);
  const [plugins, setPlugins] = useState<Plugin[] | null>(null);
  const [query, setQuery] = useState("");
  useEffect(() => {
    let live = true;
    call({ cmd: "plugins" }, true)
      .then((r) => live && setPlugins(r.plugins))
      .catch(() => live && setPlugins([]));
    return () => {
      live = false;
    };
  }, []);
  const q = query.trim().toLowerCase();
  const builtins = Object.entries(BUILTINS).filter(([id, b]) => !chain.effects.some((e) => e.id === id) && b.join(" ").toLowerCase().includes(q));
  const found = plugins?.filter((p) => p.name.toLowerCase().includes(q));
  return (
    <div className="sm-panel sm-addfx" ref={ref} role="dialog" aria-label="Add effect or VST">
      <input className="sm-search" type="search" autoFocus placeholder="Search effects" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="sm-addfx-list">
        {builtins.length ? <h3>Built in</h3> : null}
        {builtins.map(([id, [name, , what]]) => (
          <button key={id} onClick={() => add({ effect: id })}>
            <strong>{name}</strong>
            <small>{what}</small>
          </button>
        ))}
        <h3>Your VSTs</h3>
        {found?.map((p) => (
          <button key={p.path} title={p.path} onClick={() => add({ path: p.path })}>
            <strong>{p.name}</strong>
            <small>{p.format}</small>
          </button>
        ))}
        {found && !found.length ? <p className="sm-hint">{plugins?.length ? "Nothing by that name." : "None in the usual VST folders."}</p> : null}
        {found ? null : <p className="sm-hint">Looking through your VST folders</p>}
      </div>
    </div>
  );
}

// rows trade places while the grip is held, the engine hears about it on release
function useReorder(ids: string[], move: (id: string, before: string | undefined) => void) {
  const [drag, setDrag] = useState<{ id: string; order: string[] } | null>(null);
  const [settle, setSettle] = useState<string[] | null>(null);
  const rows = useRef(new Map<string, HTMLElement>());
  const key = ids.join();
  // the engine answered
  useEffect(() => setSettle(null), [key]);
  const drop = (id: string, order: string[]) => {
    if (order.join() === key) return;
    setSettle(order);
    window.setTimeout(() => setSettle(null), 1500);
    move(id, order[order.indexOf(id) + 1]);
  };
  const handle = (id: string) => ({
    // on the window, a row that trades places leaves the page for a moment and loses a pointer capture
    onPointerDown(e: React.PointerEvent) {
      if (e.button) return;
      let order = settle ?? ids;
      setDrag({ id, order });
      const over = new AbortController();
      const on = (type: "pointermove" | "pointerup" | "pointercancel", run: (e: PointerEvent) => void) => window.addEventListener(type, run, { signal: over.signal });
      const end = () => {
        over.abort();
        setDrag(null);
      };
      on("pointermove", (e) => {
        const rest = order.filter((o) => o !== id);
        const at = rest.findIndex((o) => {
          const r = rows.current.get(o)?.getBoundingClientRect();
          return r && e.clientY < r.top + Math.min(r.height, 60) / 2;
        });
        rest.splice(at < 0 ? rest.length : at, 0, id);
        if (rest.join() === order.join()) return;
        order = rest;
        setDrag({ id, order });
      });
      on("pointerup", () => {
        end();
        drop(id, order);
      });
      on("pointercancel", end);
    },
    onKeyDown(e: KeyboardEvent) {
      const by = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      const from = ids.indexOf(id);
      if (!by || from + by < 0 || from + by >= ids.length) return;
      e.preventDefault();
      const order = ids.filter((o) => o !== id);
      order.splice(from + by, 0, id);
      drop(id, order);
    },
  });
  const row = (id: string) => (node: HTMLElement | null) => {
    if (node) rows.current.set(id, node);
    else rows.current.delete(id);
  };
  return { order: drag?.order ?? settle ?? ids, dragging: drag?.id, handle, row };
}
