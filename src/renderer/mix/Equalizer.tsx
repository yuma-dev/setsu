import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as Press } from "react";
import { Ear, Plus, Power, Redo2, Trash2, Undo2, X } from "lucide-react";
import { call, effectCall, refresh, useMixStore } from "./engine";
import { HIGH, LOW, MAX_BANDS, PRESETS, edge, hz, isCut, parseNumber, qAt, response, toFreq, toX, type Band, type Shape } from "./eq";

const DOTS = ["#5fd4f4", "#b8f04a", "#f0857a", "#818cf8", "#ffc55d", "#5ce0ba", "#ff83bf", "#cd83ed"];
const RANGES = [6, 12, 30];
const TICKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
const WORDS: [number, string][] = [[36, "rumble"], [160, "warmth"], [420, "boxy"], [3300, "presence"], [11500, "air"]];
const SHAPES: [Shape, string, string][] = [
  ["LowCut", "Cut the lows", "M2 13C5 13 5 5 9 5H18"],
  ["LowShelf", "Low shelf", "M2 12H5C9 12 9 6 13 6H18"],
  ["Bell", "Bell", "M2 13C8 13 7 4 10 4S12 13 18 13"],
  ["HighShelf", "High shelf", "M2 6H7C11 6 11 12 15 12H18"],
  ["HighCut", "Cut the highs", "M2 5H11C15 5 15 13 18 13"],
];
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const freqOf = (v: number) => clamp(Number(v.toPrecision(v >= 1000 ? 4 : 3)), LOW, HIGH);
const gainOf = (v: number) => clamp(Math.round(v * 10) / 10, -30, 30);
const qOf = (v: number) => clamp(Number(v.toPrecision(3)), 0.1, 18);
const db = (v: number) => (v > 0 ? "+" : "") + v.toFixed(1) + " dB";
// the engine keeps f32, so numbers come back slightly off
const close = (a: number, b: number) => Math.abs(a - b) <= 0.001 * Math.max(1, Math.abs(a));
const same = (a: Band[], b: Band[]) =>
  a.length === b.length && a.every((x, i) => x.shape === b[i].shape && x.enabled === b[i].enabled && close(x.freq_hz, b[i].freq_hz) && close(x.gain_db, b[i].gain_db) && close(x.q, b[i].q));

interface Point {
  x: number;
  y: number;
}
interface Drag extends Point {
  kind: "band" | "width";
  /** -1 until a pull on the curve has made its band */
  i: number;
  last: Point;
  down: Point;
  side: number;
  fresh: boolean;
  // where the pointer is in dB, not in pixels: the scale can open up under a drag
  gain: number;
  /** widest scale this drag has needed, so it does not flip back and forth */
  scale: number;
}

// drag a dot for frequency and gain, the two small ones beside it (or the wheel) for width. every
// number can be typed as well. pressing on the curve pulls a new band out of it
export default function Equalizer({ which, bands, set }: { which: number | string; bands: Band[]; set(bands: Band[]): void }) {
  const graph = useRef<HTMLDivElement>(null);
  const [{ w, h }, size] = useState({ w: 600, h: 300 });
  const [picked, pick] = useState<number | null>(null);
  const [near, setNear] = useState<number | null>(null);
  const [ghost, setGhost] = useState<Point | null>(null);
  const [range, setRange] = useState(() => Number(localStorage.getItem("mix-eq-range")) || 12);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<Drag | null>(null);
  const now = useRef(bands);
  now.current = bands;
  const history = useHistory(bands, set);

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => size({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(graph.current!);
    return () => ro.disconnect();
  }, []);
  // a preset or an undo can leave fewer bands than the picked one
  const active = picked !== null && picked < bands.length ? picked : null;

  // the scale grows by itself when a band does not fit
  const top = Math.max(0, ...bands.map((b) => (isCut(b) ? 0 : Math.abs(b.gain_db))));
  const scale = Math.max(range, drag.current?.scale ?? 0, RANGES.find((r) => r >= top) ?? 30);
  if (drag.current) drag.current.scale = scale;
  const half = h / 2 - 10;
  const toY = (gain: number) => h / 2 - (gain / scale) * half;
  const toGain = (y: number) => ((h / 2 - y) / half) * scale;
  const dot = (b: Band): Point => ({ x: toX(b.freq_hz) * w, y: toY(isCut(b) ? 0 : b.gain_db) });

  const points = Math.max(80, Math.round(w / 3));
  const freqs = useMemo(() => Array.from({ length: points + 1 }, (_, i) => toFreq(i / points)), [points]);
  const path = (list: Band[]) => response(list, freqs).map((v, i) => `${i ? "L" : "M"}${((i / points) * w).toFixed(1)} ${clamp(toY(v), -40, h + 40).toFixed(1)}`).join("");
  const area = (line: string) => `${line}L${w} ${h / 2}L0 ${h / 2}Z`;
  const total = path(bands);

  const change = (i: number, patch: Partial<Band>) => {
    now.current = now.current.map((b, j) => (j === i ? { ...b, ...patch } : b));
    set(now.current);
  };
  const add = (band: Partial<Band> & { freq_hz: number }) => {
    if (now.current.length >= MAX_BANDS) return -1;
    now.current = [...now.current, { enabled: true, shape: "Bell", gain_db: 0, q: 1, ...band, freq_hz: freqOf(band.freq_hz) }];
    set(now.current);
    pick(now.current.length - 1);
    return now.current.length - 1;
  };
  const remove = (i: number) => {
    history.mark();
    set(now.current.filter((_, j) => j !== i));
    pick(null);
    setNear(null);
  };

  const at = (e: { clientX: number; clientY: number }): Point => {
    const r = graph.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const closest = (p: Point, reach: number) => {
    let best: number | null = null;
    bands.forEach((b, i) => {
      const d = Math.hypot(dot(b).x - p.x, dot(b).y - p.y);
      if (d < reach) [best, reach] = [i, d];
    });
    return best;
  };

  const press = (e: Press, kind: Drag["kind"], i: number, start: Point, side = 0) => {
    if (e.button) return;
    e.stopPropagation();
    graph.current!.setPointerCapture(e.pointerId);
    const here = { x: e.clientX, y: e.clientY };
    drag.current = { ...start, kind, i, last: here, down: here, side, fresh: i < 0 && !!ghost, gain: bands[i]?.gain_db ?? 0, scale };
    if (i >= 0) pick(i);
    setGhost(null);
  };
  const move = (e: Press) => {
    const d = drag.current;
    if (!d) {
      const p = at(e);
      const over = closest(p, 22);
      setNear(over);
      const y = clamp(toY(response(bands, [toFreq(p.x / w)])[0]), 0, h);
      const free = over === null && bands.length < MAX_BANDS && !(e.target as Element).closest("button");
      setGhost(free && Math.abs(p.y - y) < 12 ? { x: p.x, y } : null);
      return;
    }
    const far = { x: e.clientX - d.down.x, y: e.clientY - d.down.y };
    if (!dragging) {
      if (Math.hypot(far.x, far.y) < 3 || (d.i < 0 && !d.fresh)) return;
      // before the new band exists, undo has to take it away again
      history.mark();
      setDragging(true);
      if (d.fresh) {
        const freq = toFreq(d.x / w);
        d.i = add({ freq_hz: freq, shape: freq < 60 ? "LowShelf" : freq > 11000 ? "HighShelf" : "Bell" });
      }
    }
    const b = now.current[d.i];
    if (!b) return;
    const fine = e.shiftKey ? 0.15 : 1;
    const up = (d.last.y - e.clientY) * fine;
    d.x += (e.clientX - d.last.x) * fine;
    d.gain = clamp(d.gain + (up / half) * scale, -31, 31);
    d.last = { x: e.clientX, y: e.clientY };
    if (d.kind === "width") return change(d.i, { q: qOf(qAt(toFreq(d.x / w) / b.freq_hz, d.side)) });
    if (e.ctrlKey) return change(d.i, { q: qOf(b.q * 1.015 ** up) });
    const sideways = !e.altKey || Math.abs(far.x) >= Math.abs(far.y);
    const upwards = !e.altKey || !sideways;
    change(d.i, { ...(sideways ? { freq_hz: freqOf(toFreq(d.x / w)) } : {}), ...(upwards && !isCut(b) ? { gain_db: gainOf(d.gain) } : {}) });
  };
  const release = () => {
    // a plain click on the background lets go of the band
    if (drag.current?.i === -1) pick(null);
    drag.current = null;
    setDragging(false);
  };

  // react's wheel listener is passive, the page would scroll along
  const wheel = useRef<(e: WheelEvent) => void>(() => {});
  wheel.current = (e) => {
    const d = drag.current;
    const i = d ? d.i : closest(at(e), 40);
    if (i === null || i < 0 || !e.deltaY) return;
    e.preventDefault();
    pick(i);
    if (!d) history.mark("width" + i);
    change(i, { q: qOf(now.current[i].q * (e.deltaY > 0 ? 1 / 1.12 : 1.12) ** (e.shiftKey ? 0.25 : 1)) });
  };
  useEffect(() => {
    const el = graph.current!;
    const on = (e: WheelEvent) => wheel.current(e);
    el.addEventListener("wheel", on, { passive: false });
    return () => el.removeEventListener("wheel", on);
  }, []);

  const keys = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "INPUT") return;
    const letter = e.key.toLowerCase();
    if (e.ctrlKey && (letter === "z" || letter === "y")) {
      e.preventDefault();
      if (letter === "y" || e.shiftKey) history.redo();
      else history.undo();
      return;
    }
    const i = Number(target.dataset.band ?? -1);
    const b = bands[i];
    if (!b || e.ctrlKey) return;
    const small = e.shiftKey ? 0.2 : 1;
    const up = { ArrowUp: 1, ArrowDown: -1 }[e.key];
    const right = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (e.key === "Delete" || e.key === "Backspace") remove(i);
    else if (up && !isCut(b)) {
      history.mark("key" + i);
      change(i, { gain_db: gainOf(b.gain_db + up * 0.5 * small) });
    } else if (right) {
      history.mark("key" + i);
      change(i, { freq_hz: freqOf(b.freq_hz * 1.03 ** (right * small)) });
    } else return;
    e.preventDefault();
  };

  const shown = active ?? near;
  const lit = shown !== null ? bands[shown] : undefined;
  const band = active !== null ? bands[active] : undefined;
  const color = (i: number) => ({ "--dot": DOTS[i % DOTS.length] }) as CSSProperties;
  return (
    <div className="sm-equalizer" onKeyDown={keys}>
      <Bar
        which={which}
        bands={bands}
        load={(next) => {
          history.mark();
          pick(null);
          set(next);
        }}
        history={history}
        range={range}
        setRange={(r) => {
          setRange(r);
          localStorage.setItem("mix-eq-range", String(r));
        }}
      />
      <div
        className="sm-eqg"
        ref={graph}
        data-dragging={dragging}
        data-ghost={!!ghost}
        onPointerDown={(e) => press(e, "band", -1, at(e))}
        onPointerMove={move}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={() => {
          setNear(null);
          setGhost(null);
        }}
        onDoubleClick={(e) => {
          if ((e.target as Element).closest("button")) return;
          const p = at(e);
          const freq = toFreq(p.x / w);
          const cut: Shape | null = freq < 35 ? "LowCut" : freq > 16000 ? "HighCut" : null;
          history.mark();
          add({ freq_hz: freq, ...(cut ? { shape: cut, q: 0.707 } : { gain_db: gainOf(toGain(p.y)) }) });
        }}
      >
        <Spectrum which={which} w={w} h={h} />
        <svg width={w} height={h} aria-hidden>
          {TICKS.map((f) => (
            <g key={f}>
              <line className="sm-eqg-line" x1={toX(f) * w} x2={toX(f) * w} y1="0" y2={h} />
              <text x={toX(f) * w} y={h - 6} textAnchor="middle">
                {f >= 1000 ? f / 1000 + "k" : f}
              </text>
            </g>
          ))}
          {[-scale, -scale / 2, 0, scale / 2, scale].map((g) => (
            <g key={g}>
              <line className={g ? "sm-eqg-line" : "sm-eqg-zero"} x1="0" x2={w} y1={toY(g)} y2={toY(g)} />
              <text x={w - 6} y={clamp(toY(g) - 4, 11, h - 18)} textAnchor="end">
                {g > 0 ? "+" + g : g}
              </text>
            </g>
          ))}
          {WORDS.map(([f, word]) => (
            <text key={word} className="sm-eqg-word" x={toX(f) * w} y="15" textAnchor="middle">
              {word}
            </text>
          ))}
          <path className="sm-eqg-fill" d={area(total)} />
          {lit?.enabled ? <path className="sm-eqg-one" style={color(shown!)} d={area(path([lit]))} /> : null}
          <path className="sm-eqg-total" d={total} />
          {ghost ? <circle className="sm-eqg-ghost" cx={ghost.x} cy={ghost.y} r="6" /> : null}
        </svg>
        {bands.map((b, i) => (
          <button
            key={i}
            className="sm-eq-dot"
            data-band={i}
            data-off={!b.enabled}
            aria-label={`Band ${i + 1}, ${hz(b.freq_hz)}, ${isCut(b) ? "cut" : db(b.gain_db)}`}
            aria-pressed={active === i}
            style={{ ...color(i), left: dot(b).x, top: dot(b).y }}
            onFocus={(e) => e.currentTarget.matches(":focus-visible") && pick(i)}
            onPointerDown={(e) => press(e, "band", i, dot(b))}
            onDoubleClick={() => {
              if (isCut(b)) return;
              history.mark();
              change(i, { gain_db: 0 });
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              remove(i);
            }}
          >
            {i + 1}
          </button>
        ))}
        {band && active !== null
          ? sides(band).map((side) => {
              const f = edge(band.q, side) * band.freq_hz;
              const x = clamp(toX(f) * w, 6, w - 6);
              const y = clamp(toY(response([{ ...band, enabled: true }], [f])[0]), 6, h - 6);
              return (
                <button
                  key={side}
                  className="sm-eq-side"
                  tabIndex={-1}
                  title="Drag for width"
                  aria-label="Width"
                  style={{ ...color(active), left: x, top: y }}
                  onPointerDown={(e) => press(e, "width", active, { x, y }, side)}
                />
              );
            })
          : null}
        {dragging && band ? (
          <output className="sm-eq-tip" style={{ left: clamp(dot(band).x, 90, w - 90), top: dot(band).y < 64 ? dot(band).y + 22 : dot(band).y - 48 }}>
            {hz(band.freq_hz)}
            {isCut(band) ? "" : "  " + db(band.gain_db)} <small>Q {band.q.toFixed(2)}</small>
          </output>
        ) : null}
      </div>
      {band && active !== null ? (
        <Inspector
          key={active}
          band={band}
          index={active}
          change={(patch, tag) => {
            history.mark(tag && tag + active);
            change(active, patch);
          }}
          remove={() => remove(active)}
        />
      ) : (
        <p className="sm-hint">Pull on the curve or double-click to add a band. Scroll over a dot for width, right-click takes it out, double-click puts it back to 0 dB. Hold Shift to move slower.</p>
      )}
      <div className="sm-eq-bands">
        {bands.map((b, i) => (
          <button key={i} className="sm-eq-chip" aria-pressed={active === i} data-off={!b.enabled} style={color(i)} onClick={() => pick(active === i ? null : i)}>
            <i>{i + 1}</i> {hz(b.freq_hz)}
          </button>
        ))}
        {bands.length < MAX_BANDS ? (
          <button
            className="sm-eq-chip sm-eq-more"
            onClick={() => {
              history.mark();
              add({ freq_hz: gap(bands) });
            }}
          >
            <Plus /> Band
          </button>
        ) : (
          <small className="sm-hint">{MAX_BANDS} bands is the most.</small>
        )}
      </div>
    </div>
  );
}

const sides = (b: Band) => (b.shape === "Bell" ? [-1, 1] : b.shape === "LowShelf" || b.shape === "LowCut" ? [1] : [-1]);

// the middle of the widest stretch without a band
function gap(bands: Band[]) {
  const xs = [toX(60), ...bands.map((b) => toX(b.freq_hz)), toX(14000)].sort((a, b) => a - b);
  let best = 1;
  for (let i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] > xs[best] - xs[best - 1]) best = i;
  return toFreq((xs[best] + xs[best - 1]) / 2);
}

// a wheel spin or a held key is one step, a drag marks once when it starts
function useHistory(bands: Band[], set: (bands: Band[]) => void) {
  const past = useRef<Band[][]>([]);
  const future = useRef<Band[][]>([]);
  const last = useRef({ tag: "", at: 0 });
  const live = useRef(bands);
  live.current = bands;
  const go = (from: typeof past, to: typeof past) => {
    const next = from.current.pop();
    if (!next) return;
    to.current.push(live.current);
    last.current.tag = "";
    set(next);
  };
  return {
    mark(tag = "") {
      const again = tag && last.current.tag === tag && Date.now() - last.current.at < 800;
      last.current = { tag, at: Date.now() };
      if (again) return;
      past.current = [...past.current.slice(-99), live.current];
      future.current = [];
    },
    undo: () => go(past, future),
    redo: () => go(future, past),
    canUndo: past.current.length > 0,
    canRedo: future.current.length > 0,
  };
}

function Bar({ which, bands, load, history, range, setRange }: { which: number | string; bands: Band[]; load(bands: Band[]): void; history: ReturnType<typeof useHistory>; range: number; setRange(r: number): void }) {
  const own = useMixStore().state?.eqPresets ?? [];
  const [name, setName] = useState<string | null>(null);
  const edit = (body: Record<string, unknown>) => void call({ cmd: "eq_preset", ...body }).then(refresh, () => {});
  return (
    <div className="sm-eq-bar">
      {PRESETS.map(([label, preset]) => (
        <button key={label} className="sm-eq-preset" aria-pressed={same(preset, bands)} onClick={() => load(preset)}>
          {label}
        </button>
      ))}
      {own.map((p) => (
        <span key={p.name} className="sm-eq-own">
          <button className="sm-eq-preset" aria-pressed={same(p.bands, bands)} onClick={() => load(p.bands)}>
            {p.name}
          </button>
          <button className="sm-eq-drop" aria-label={"Delete preset " + p.name} title="Delete preset" onClick={() => edit({ op: "remove", name: p.name })}>
            <X />
          </button>
        </span>
      ))}
      {name === null ? (
        <button className="sm-eq-preset sm-eq-more" onClick={() => setName("")}>
          <Plus /> Save as preset
        </button>
      ) : (
        <input
          className="sm-eq-name"
          autoFocus
          value={name}
          maxLength={40}
          placeholder="Name, then Enter"
          aria-label="Preset name"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => setName(null)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== "Escape") return;
            if (e.key === "Enter" && name.trim()) edit({ op: "save", name: name.trim(), bands });
            setName(null);
          }}
        />
      )}
      <span className="sm-eq-tools">
        <Without which={which} bands={bands} />
        <button className="sm-icon-btn" aria-label="Undo" title="Undo, Ctrl+Z" disabled={!history.canUndo} onClick={history.undo}>
          <Undo2 />
        </button>
        <button className="sm-icon-btn" aria-label="Redo" title="Redo, Ctrl+Y" disabled={!history.canRedo} onClick={history.redo}>
          <Redo2 />
        </button>
        <select className="sm-select sm-eq-range" aria-label="Scale" title="Scale" value={range} onChange={(e) => setRange(Number(e.target.value))}>
          {RANGES.map((r) => (
            <option key={r} value={r}>
              {r} dB
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}

// flat while held. sent as bands that are off rather than an eq that is off, the engine glides
// those instead of clicking. not an undo step
function Without({ which, bands }: { which: number | string; bands: Band[] }) {
  const back = useRef<Band[] | null>(null);
  const [held, setHeld] = useState(false);
  const send = (list: Band[]) => void effectCall(which, { op: "set", dsp: { shape: { bands: list } } }, true).catch(() => {});
  const hold = () => {
    if (back.current) return;
    back.current = bands;
    setHeld(true);
    send(bands.map((b) => ({ ...b, enabled: false })));
  };
  const letGo = () => {
    if (!back.current) return;
    send(back.current);
    back.current = null;
    setHeld(false);
  };
  // the effect can be folded away while held, the curve has to come back
  const end = useRef(letGo);
  end.current = letGo;
  useEffect(() => () => end.current(), []);
  return (
    <button
      className="sm-eq-preset"
      aria-pressed={held}
      title="Hold to hear it without the curve"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        hold();
      }}
      onPointerUp={letGo}
      onPointerCancel={letGo}
      onKeyDown={(e) => {
        if (e.key !== " ") return;
        e.preventDefault();
        hold();
      }}
      onKeyUp={letGo}
      onBlur={letGo}
    >
      <Ear /> Without
    </button>
  );
}

function Inspector({ band, index, change, remove }: { band: Band; index: number; change(patch: Partial<Band>, tag?: string): void; remove(): void }) {
  const cut = isCut(band);
  const power = band.enabled ? "Turn this band off" : "Turn this band on";
  return (
    <div className="sm-eq-edit" style={{ "--dot": DOTS[index % DOTS.length] } as CSSProperties}>
      <div className="sm-seg" role="group" aria-label="Shape">
        {SHAPES.map(([shape, label, d]) => (
          <button
            key={shape}
            aria-pressed={band.shape === shape}
            aria-label={label}
            title={label}
            // a narrow bell turned into a cut would ring at the corner
            onClick={() => change({ shape, ...(shape.endsWith("Cut") === cut ? {} : { q: cut ? 1 : 0.707 }) })}
          >
            <svg viewBox="0 0 20 18">
              <path d={d} />
            </svg>
          </button>
        ))}
      </div>
      <Field label="Freq" name="Frequency" text={hz(band.freq_hz)} set={(v) => change({ freq_hz: freqOf(v) }, "f")} turn={(n) => change({ freq_hz: freqOf(band.freq_hz * 1.02 ** n) }, "f")} />
      <Field label="Gain" name="Gain" off={cut} text={cut ? "-" : db(band.gain_db)} set={(v) => change({ gain_db: gainOf(v) }, "g")} turn={(n) => change({ gain_db: gainOf(band.gain_db + n * 0.2) }, "g")} />
      <Field label="Q" name={band.shape === "Bell" ? "Width (Q)" : "Slope (Q)"} text={band.q.toFixed(2)} set={(v) => change({ q: qOf(v) }, "q")} turn={(n) => change({ q: qOf(band.q * 1.04 ** n) }, "q")} />
      <button className="sm-icon-btn sm-eq-power" aria-pressed={band.enabled} aria-label={power} title={power} onClick={() => change({ enabled: !band.enabled })}>
        <Power />
      </button>
      <button className="sm-icon-btn sm-eq-trash" aria-label="Remove band" title="Remove band" onClick={remove}>
        <Trash2 />
      </button>
    </div>
  );
}

// type a number, scroll on it, use the arrow keys or drag its name up and down
function Field({ label, name, text, off, set, turn }: { label: string; name: string; text: string; off?: boolean; set(v: number): void; turn(steps: number): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const last = useRef(0);
  const live = useRef(turn);
  live.current = turn;
  useEffect(() => {
    const el = input.current!;
    const wheel = (e: WheelEvent) => {
      if (el.disabled || !e.deltaY) return;
      e.preventDefault();
      setDraft(null);
      live.current((e.deltaY < 0 ? 2 : -2) * (e.shiftKey ? 0.25 : 1));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const commit = () => {
    const v = draft === null || draft === text ? null : parseNumber(draft);
    if (v !== null) set(v);
    setDraft(null);
  };
  return (
    <div className="sm-eq-field" data-off={off}>
      <span
        title={name + ", drag up or down"}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          last.current = e.clientY;
        }}
        onPointerMove={(e) => {
          const steps = Math.trunc((last.current - e.clientY) / (e.shiftKey ? 12 : 3));
          if (off || !steps || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          last.current = e.clientY;
          turn(steps);
        }}
      >
        {label}
      </span>
      <input
        ref={input}
        aria-label={name}
        disabled={off}
        spellCheck={false}
        value={draft ?? text}
        // the click that focused it still puts its caret down after this
        onFocus={() => requestAnimationFrame(() => input.current?.select())}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            e.currentTarget.select();
            return;
          }
          if (e.key === "Escape") return setDraft(null);
          const up = { ArrowUp: 1, ArrowDown: -1 }[e.key];
          if (!up) return;
          e.preventDefault();
          setDraft(null);
          turn(up * (e.shiftKey ? 0.5 : 2));
        }}
      />
    </div>
  );
}

const FLOOR = -84;
const CEIL = -12;
// what leaves the mic, after every effect. rises at once, falls slowly, tilted 3 dB per octave
// since a voice drops about that much and would sit in the left corner otherwise
function Spectrum({ which, w, h }: { which: number | string; w: number; h: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const dims = useRef({ w, h });
  dims.current = { w, h };
  useEffect(() => {
    let stop = false;
    let timer = 0;
    let held: number[] = [];
    const color = getComputedStyle(canvas.current!).color;
    const draw = (values: number[]) => {
      const el = canvas.current;
      const ctx = el?.getContext("2d");
      if (!el || !ctx) return;
      const { w, h } = dims.current;
      const ratio = window.devicePixelRatio || 1;
      const [width, height] = [Math.round(w * ratio), Math.round(h * ratio)];
      if (el.width !== width) el.width = width;
      if (el.height !== height) el.height = height;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const n = values.length - 1;
      held = values.map((v, i) => Math.max(v + 3 * Math.log2(toFreq(i / n) / 1000), (held[i] ?? FLOOR) - 1.6));
      ctx.beginPath();
      ctx.moveTo(0, h);
      held.forEach((v, i) => ctx.lineTo((i / n) * w, h - clamp((v - FLOOR) / (CEIL - FLOOR), 0, 1) * h));
      ctx.lineTo(w, h);
      ctx.fillStyle = color;
      ctx.fill();
    };
    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const reply = await call({ cmd: "meters", reader: "setsu-eq", spectrum: which }, true);
          // an engine before eval.15 sends none
          if (stop || !Array.isArray(reply.spectrum)) return;
          draw(reply.spectrum);
        } catch {
          /* away for a moment */
        }
      }
      if (!stop) timer = window.setTimeout(tick, 33);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [which]);
  return <canvas ref={canvas} className="sm-eqg-live" aria-hidden />;
}
