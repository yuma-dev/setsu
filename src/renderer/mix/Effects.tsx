import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, ChevronDown, GripVertical, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { call } from "./engine";
import { HIGH, LOW, PRESETS, hz, response, toFreq, toX, type Band } from "./eq";
import type { ChainEffect, MicChain, MicDsp, Source } from "./model";
import { Toggle, useDismiss, useThrottle } from "./parts";

type Patch = { [K in keyof MicDsp]?: Partial<MicDsp[K]> };
type Edit = (patch: Patch) => void;

const BUILTINS: Record<string, [name: string, kind: string, what: string]> = {
  shape: ["Shape", "equalizer", "Bass, presence and air, drag the dots"],
  even: ["Even out", "compressor", "Brings loud and quiet words closer together"],
  gate: ["Quiet room", "gate", "Shuts the mic while you do not talk"],
  voice: ["Noise removal", "built in, DeepFilterNet", "Takes out fans, keys and street noise"],
};

const send = (strip: number, body: Record<string, unknown>) => call({ cmd: "mic_effect", strip, ...body }).catch(() => undefined);

// what the user is dragging wins over the engine until it had time to answer
function useDsp(strip: number, chain: MicChain) {
  const [draft, setDraft] = useState<{ dsp: MicDsp; voice: number } | null>(null);
  const timer = useRef(0);
  const waiting = useRef<{ dsp: Patch; voice?: number }>({ dsp: {} });
  const flush = useThrottle(() => {
    const body = waiting.current;
    waiting.current = { dsp: {} };
    void send(strip, { op: "set", ...body });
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
export default function Effects({ mic, head, foot }: { mic: Source; head: ReactNode; foot: ReactNode }) {
  const chain = mic.chain!;
  const strip = mic.strip!;
  const dsp = useDsp(strip, chain);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const { order, handle, dragging, row } = useReorder(chain.effects.map((e) => e.id), (effect, before) => void send(strip, { op: "move", effect, before }));
  const effects = order.map((id) => chain.effects.find((e) => e.id === id)).filter((e) => !!e);

  const add = async (body: Record<string, unknown>) => {
    setAdding(false);
    const reply = await send(strip, { op: "add", ...body });
    if (reply?.effect) setOpen(reply.effect);
  };

  return (
    <section className="sm-chain">
      <div className="sm-chain-head">
        <strong>Effects</strong>
        <small>run top to bottom, changes are live</small>
        <button className="sm-chip" data-panel-anchor aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <Plus /> Add effect or VST
        </button>
        {adding ? <AddEffect chain={chain} add={add} close={() => setAdding(false)} /> : null}
      </div>
      <div className="sm-wire">
        {head}
        {effects.map((e, i) => (
          <div key={e.id} ref={row(e.id)} className="sm-node" data-off={!e.enabled} data-dragging={dragging === e.id}>
            <span className="sm-num">{i + 1}</span>
            <Effect
              effect={e}
              strip={strip}
              source={mic.id}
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
              No effects yet, your voice goes out as it comes in.
            </button>
          </div>
        )}
        {foot}
      </div>
    </section>
  );
}

type Dsp = ReturnType<typeof useDsp>;

function Effect({ effect, strip, source, dsp, grip, open, toggle }: { effect: ChainEffect; strip: number; source: string; dsp: Dsp; grip: object; open: boolean; toggle(): void }) {
  const builtin = BUILTINS[effect.id];
  const name = builtin ? builtin[0] : effect.name;
  const busy = effect.enabled && effect.status === "loading";
  return (
    <div className="sm-fx" data-open={open}>
      <div className="sm-fx-head">
        <button className="sm-grip" aria-label={`Move ${name}, arrow keys work too`} {...grip}>
          <GripVertical />
        </button>
        <button className="sm-fx-name" aria-expanded={open} onClick={toggle}>
          <strong>{name}</strong>
          <small>{builtin ? builtin[1] : effect.format}</small>
        </button>
        {effect.error ? <span className="sm-fx-error" title={effect.error}>{busy ? "Restarting" : "Did not load"}</span> : <Mini effect={effect} strip={strip} dsp={dsp} busy={busy} />}
        {builtin ? null : (
          <button className="sm-chip" onClick={() => void send(strip, { op: "window", effect: effect.id })}>
            <AppWindow /> Open window
          </button>
        )}
        <Toggle on={effect.enabled} label={name} onChange={(enabled) => void send(strip, { op: "enable", effect: effect.id, enabled })} />
        <button className="sm-icon-btn sm-fold" aria-label={open ? "Fold " + name : "Open " + name} aria-expanded={open} onClick={toggle}>
          <ChevronDown />
        </button>
      </div>
      {open ? (
        <div className="sm-fx-body">
          {effect.id === "shape" ? <ShapeBody dsp={dsp} /> : null}
          {effect.id === "even" ? <EvenBody dsp={dsp} strip={strip} /> : null}
          {effect.id === "gate" ? <GateBody dsp={dsp} source={source} /> : null}
          {effect.id === "voice" ? <VoiceBody dsp={dsp} /> : null}
          {builtin ? null : <PluginBody effect={effect} strip={strip} />}
          <button className="sm-link sm-fx-remove" onClick={() => void send(strip, { op: "remove", effect: effect.id })}>
            <Trash2 /> Remove
          </button>
        </div>
      ) : null}
    </div>
  );
}

// engine.ts useMeters fills everything with data-mic, react only draws the shell
function Mini({ effect, strip, dsp, busy }: { effect: ChainEffect; strip: number; dsp: Dsp; busy: boolean }) {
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
          <i className="sm-gr" data-mic={strip + ":even"} />
          <span className="sm-db" data-mic={strip + ":evenDb"} />
        </span>
      );
    case "gate":
      return <span className="sm-pill sm-fx-mini" data-mic={strip + ":gate"} />;
    case "voice":
      return <span className="sm-fx-mini">{Math.round(dsp.voice * 100)}%</span>;
    default:
      return <span className="sm-fx-mini" data-mic={`${strip}:cpu:${effect.id}`} />;
  }
}

const RANGE = 18;
const FREQS = (n: number) => Array.from({ length: n + 1 }, (_, i) => toFreq(i / n));
function curve(bands: Band[], w: number, h: number, points: number) {
  const db = response(bands, FREQS(points));
  const y = (v: number) => (h / 2 - (Math.max(-RANGE * 1.2, Math.min(RANGE * 1.2, v)) / RANGE) * (h / 2)).toFixed(1);
  return db.map((v, i) => `${i ? "L" : "M"}${((i / points) * w).toFixed(1)} ${y(v)}`).join("");
}

const DOTS = ["#5fd4f4", "#b8f04a", "#f0857a", "#818cf8", "#ffc55d", "#5ce0ba", "#ff83bf", "#cd83ed"];
const isCut = (b: Band) => b.shape === "LowCut" || b.shape === "HighCut";

function ShapeBody({ dsp }: { dsp: Dsp }) {
  const bands = dsp.dsp.shape.bands;
  const graph = useRef<HTMLDivElement>(null);
  const [picked, pick] = useState<number | null>(null);
  const set = (next: Band[]) => dsp.edit({ shape: { bands: next } });
  const change = (i: number, patch: Partial<Band>) => set(bands.map((b, j) => (j === i ? { ...b, ...patch } : b)));
  const at = (e: { clientX: number; clientY: number }) => {
    const r = graph.current!.getBoundingClientRect();
    const freq = Math.round(toFreq((e.clientX - r.left) / r.width));
    const gain = Math.max(-RANGE, Math.min(RANGE, (0.5 - (e.clientY - r.top) / r.height) * 2 * RANGE));
    return { freq_hz: Math.max(LOW, Math.min(HIGH, freq)), gain_db: Math.round(gain * 10) / 10 };
  };
  const remove = (i: number) => (pick(null), set(bands.filter((_, j) => j !== i)));
  const keys = (e: KeyboardEvent, i: number) => {
    const b = bands[i];
    const step = e.shiftKey ? 3 : 1;
    if (e.key === "Delete") return remove(i);
    if (e.key === "ArrowUp" && !isCut(b)) change(i, { gain_db: Math.min(RANGE, b.gain_db + 0.5 * step) });
    else if (e.key === "ArrowDown" && !isCut(b)) change(i, { gain_db: Math.max(-RANGE, b.gain_db - 0.5 * step) });
    else if (e.key === "ArrowRight") change(i, { freq_hz: Math.min(HIGH, Math.round(b.freq_hz * 1.03 ** step)) });
    else if (e.key === "ArrowLeft") change(i, { freq_hz: Math.max(LOW, Math.round(b.freq_hz / 1.03 ** step)) });
    else return;
    e.preventDefault();
  };
  const now = JSON.stringify(bands.map((b) => [b.shape, b.freq_hz, b.gain_db]));
  const active = picked !== null ? bands[picked] : undefined;
  return (
    <div className="sm-eq">
      <div className="sm-eq-main">
        <div
          className="sm-eq-graph"
          ref={graph}
          onDoubleClick={(e) => {
            if ((e.target as Element).closest(".sm-eq-dot") || bands.length >= 24) return;
            set([...bands, { enabled: true, shape: "Bell", q: 1, ...at(e) }]);
            pick(bands.length);
          }}
        >
          <svg viewBox="0 0 600 190" preserveAspectRatio="none" aria-hidden>
            <line x1="0" x2="600" y1="95" y2="95" />
            <path className="sm-eq-fill" d={curve(bands, 600, 190, 160) + "L600 190L0 190Z"} />
            <path d={curve(bands, 600, 190, 160)} />
          </svg>
          {bands.map((b, i) => (
            <button
              key={i}
              className="sm-eq-dot"
              aria-label={`${hz(b.freq_hz)}, ${isCut(b) ? "cut" : b.gain_db.toFixed(1) + " dB"}`}
              aria-pressed={picked === i}
              style={{ left: toX(b.freq_hz) * 100 + "%", top: 50 - ((isCut(b) ? 0 : b.gain_db) / RANGE) * 50 + "%", "--dot": DOTS[i % DOTS.length] } as CSSProperties}
              onPointerDown={(e) => (e.currentTarget.setPointerCapture(e.pointerId), pick(i))}
              onPointerMove={(e) => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                const p = at(e);
                change(i, isCut(b) ? { freq_hz: p.freq_hz } : p);
              }}
              onWheel={(e) => change(i, { q: Math.max(0.2, Math.min(10, b.q * (e.deltaY > 0 ? 0.9 : 1.1))) })}
              onKeyDown={(e) => keys(e, i)}
              onContextMenu={(e) => (e.preventDefault(), remove(i))}
            />
          ))}
        </div>
        <div className="sm-eq-words" aria-hidden>
          <span>rumble</span>
          <span>warmth</span>
          <span>boxy</span>
          <span>presence</span>
          <span>air</span>
        </div>
        <p className="sm-hint">
          {active
            ? `${hz(active.freq_hz)}${isCut(active) ? ", cuts everything past it" : `, ${active.gain_db > 0 ? "+" : ""}${active.gain_db.toFixed(1)} dB`}. Scroll on the dot for width, right-click removes it.`
            : "Drag a dot. Double-click adds one."}
        </p>
      </div>
      <div className="sm-presets">
        <small>Presets</small>
        {PRESETS.map(([name, preset]) => (
          <button key={name} aria-pressed={now === JSON.stringify(preset.map((b) => [b.shape, b.freq_hz, b.gain_db]))} onClick={() => (pick(null), set(preset))}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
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
const COMP_PRESETS: [string, Partial<Comp>][] = [
  ["Gentle", { threshold_db: -20, ratio: 2, attack_ms: 15, release_ms: 180, knee_db: 8, makeup_gain_db: 2 }],
  ["Podcast", { threshold_db: -24, ratio: 3.5, attack_ms: 8, release_ms: 140, knee_db: 6, makeup_gain_db: 5 }],
  ["Always loud", { threshold_db: -30, ratio: 6, attack_ms: 4, release_ms: 90, knee_db: 6, makeup_gain_db: 9 }],
];

function EvenBody({ dsp, strip }: { dsp: Dsp; strip: number }) {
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
        <Knob label="Starts at" value={c.threshold_db} min={-60} max={0} show={db} onChange={(threshold_db) => set({ threshold_db })} />
        <Knob label="Strength" value={c.ratio} min={1} max={12} step={0.5} show={(v) => v.toFixed(1) + ":1"} onChange={(ratio) => set({ ratio })} />
        <Knob label="Louder after" value={c.makeup_gain_db} min={0} max={24} step={0.5} show={db} onChange={(makeup_gain_db) => set({ makeup_gain_db })} />
        <Knob label="Grabs in" value={c.attack_ms} min={1} max={100} show={ms} onChange={(attack_ms) => set({ attack_ms })} />
        <Knob label="Lets go in" value={c.release_ms} min={20} max={1000} step={10} show={ms} onChange={(release_ms) => set({ release_ms })} />
        <div className="sm-even-now">
          <span>Turning down</span>
          <i className="sm-gr" data-mic={strip + ":even"} />
          <span className="sm-db" data-mic={strip + ":evenDb"} />
        </div>
      </div>
      <div className="sm-presets">
        <small>Presets</small>
        {COMP_PRESETS.map(([name, preset]) => (
          <button key={name} aria-pressed={Object.entries(preset).every(([k, v]) => c[k as keyof Comp] === v)} onClick={() => set(preset)}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}

function GateBody({ dsp, source }: { dsp: Dsp; source: string }) {
  const g = dsp.dsp.noise_gate;
  const set = (patch: Partial<MicDsp["noise_gate"]>) => dsp.edit({ noise_gate: patch });
  return (
    <div className="sm-gate">
      <div className="sm-gate-level" data-meter={source} style={{ "--at": ((g.open_threshold_db + 60) / 60) * 100 + "%" } as CSSProperties}>
        <i />
        <input
          type="range"
          min={-60}
          max={0}
          value={g.open_threshold_db}
          aria-label="Opens at"
          onChange={(e) => set({ open_threshold_db: e.currentTarget.valueAsNumber })}
        />
      </div>
      <p className="sm-hint">Opens at {db(g.open_threshold_db)}. Put the line above the noise of your room and below your voice.</p>
      <div className="sm-knobs">
        <Knob label="Stays open" value={g.hold_ms} min={0} max={800} step={10} show={ms} onChange={(hold_ms) => set({ hold_ms })} />
        <Knob label="Fades out in" value={g.release_ms} min={10} max={1000} step={10} show={ms} onChange={(release_ms) => set({ release_ms })} />
        <Knob label="How quiet" value={g.range_db} min={-80} max={0} show={db} onChange={(range_db) => set({ range_db })} />
      </div>
    </div>
  );
}

function VoiceBody({ dsp }: { dsp: Dsp }) {
  return (
    <div className="sm-gate">
      <div className="sm-knobs">
        <Knob label="Strength" value={Math.round(dsp.voice * 100)} min={0} max={100} show={(v) => v + "%"} onChange={(v) => dsp.setVoice(v / 100)} />
      </div>
      <p className="sm-hint">Turns the mic mono and adds about 20 ms on top of the 30 ms the first plugin or this costs.</p>
    </div>
  );
}

function PluginBody({ effect, strip }: { effect: ChainEffect; strip: number }) {
  const [name, setName] = useState<string | null>(null);
  const save = () => {
    if (name !== null && name.trim() !== effect.name) void send(strip, { op: "rename", effect: effect.id, name });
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
