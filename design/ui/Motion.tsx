import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Code2, Pause, Play, Undo2, X } from "lucide-react";
import type { Frame } from "./types";

// the studio's own motion editor for html frames: the page plays under guest/motion.js, its gsap
// tweens, clips and css animations sit on a timeline, and dragging a bar rewrites the call that made
// it (host/motion.cjs). works on anything built from gsap, hyperframes compositions included

export interface Site {
  url: string;
  line: number;
  col: number;
}

export interface Tween {
  id: number;
  method: string;
  site: Site | null;
  sel: string | null;
  targets: string[];
  count: number;
  start: number;
  duration: number;
  total: number;
  repeat: number;
  yoyo: boolean;
  vars: Record<string, string | number | boolean>;
  from: Record<string, string | number | boolean> | null;
}

export interface Clip {
  i: number;
  id: string | null;
  label: string;
  tag: string;
  start: number;
  duration: number;
  track: number;
}

interface Info {
  duration: number;
  size: [number, number];
  composition: string | null;
  tweens: Tween[];
  clips: Clip[];
  css: { i: number; name: string; target: string; start: number; duration: number }[];
}

export interface MotionContext {
  label: string;
  text: string;
}

const EASES = ["none", "power1.out", "power1.inOut", "power2.out", "power2.in", "power2.inOut", "power3.out", "power3.in", "power3.inOut", "power4.out", "expo.out", "expo.in", "expo.inOut", "back.out(1.7)", "back.out(2)", "back.in(1.7)", "elastic.out(1, 0.5)", "sine.inOut", "circ.out"];
const SKIP_VARS = new Set(["duration", "ease", "delay", "stagger", "repeat", "yoyo", "repeatDelay", "transformOrigin"]);
const LANE = 22;
const FPS = 30;
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, "0")}`;
const siteKey = (s: Site | null) => (s ? `${s.url}:${s.line}:${s.col}` : "");

type Sel = { kind: "tween"; id: number } | { kind: "clip"; i: number } | null;
type Drag = { kind: "tween" | "clip"; key: number; mode: "move" | "end"; x0: number; delta: number } | null;

// clips that overlap get their own lane, the rest share, so 60 short sfx take a few rows
function pack<T extends { start: number; duration: number }>(items: T[]): (T & { lane: number })[] {
  const ends: number[] = [];
  return [...items]
    .sort((a, b) => a.start - b.start)
    .map((c) => {
      let lane = ends.findIndex((e) => e <= c.start + 1e-3);
      if (lane < 0) lane = ends.push(0) - 1;
      ends[lane] = c.start + Math.max(c.duration, 0.05);
      return { ...c, lane };
    });
}

export default function Motion({ frame, sound, onClose, onNote, onAsk }: { frame: Frame; sound: boolean; onClose(): void; onNote(t: string): void; onAsk(c: MotionContext | null): void }) {
  const file = frame.file!;
  const [info, setInfo] = useState<Info | null>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sel, setSel] = useState<Sel>(null);
  const [drag, setDrag] = useState<Drag>(null);
  const [rev, setRev] = useState(0);
  const [pps, setPps] = useState(0);
  const [src, setSrc] = useState<{ file: string; line: number; text: string } | null>(null);
  const [undoable, setUndoable] = useState<string[]>([]);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const laneRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 800, h: 450 });
  const keepT = useRef(0);

  const send = (msg: Record<string, unknown>) => frameRef.current?.contentWindow?.postMessage({ studioMotion: true, ...msg }, "*");

  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow || !e.data?.studioMotion) return;
      const m = e.data;
      if (m.type === "ready") {
        setInfo(m);
        send({ type: "sound", on: sound });
        if (keepT.current) send({ type: "seek", t: keepT.current });
      } else if (m.type === "time") {
        setT(m.t);
        setPlaying(m.playing);
      } else if (m.type === "pick" && info) {
        for (const label of m.chain as string[]) {
          const hit = info.tweens.find((tw) => tw.targets.includes(label));
          if (hit) return setSel({ kind: "tween", id: hit.id });
          const c = info.clips.find((x) => x.label === label);
          if (c) return setSel({ kind: "clip", i: c.i });
        }
      }
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  }, [info, sound]);

  useEffect(() => send({ type: "sound", on: sound }), [sound]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // fit the whole thing into the lane width until the user zooms
  const duration = info?.duration ?? 5;
  const fitPps = () => Math.max(20, ((laneRef.current?.clientWidth ?? 800) - 24) / Math.max(1, duration));
  useEffect(() => {
    if (info && !pps) setPps(fitPps());
  }, [info]);
  const scale = pps || 100;

  const tween = sel?.kind === "tween" ? info?.tweens.find((x) => x.id === sel.id) ?? null : null;
  const clip = sel?.kind === "clip" ? info?.clips.find((x) => x.i === sel.i) ?? null : null;
  const shared = tween?.site ? info!.tweens.filter((x) => siteKey(x.site) === siteKey(tween.site)).length : 0;

  useEffect(() => {
    setSrc(null);
    if (!tween?.site) return;
    window.studio.motion("source", { site: tween.site }).then(setSrc, () => setSrc(null));
  }, [tween?.id, rev]);

  // tweens grouped by what they move, first appearance first
  const rows = useMemo(() => {
    const m = new Map<string, Tween[]>();
    for (const tw of info?.tweens ?? []) {
      const k = tw.sel || tw.targets.join(", ") || "target";
      m.set(k, [...(m.get(k) || []), tw]);
    }
    return [...m.entries()];
  }, [info]);
  const clipLanes = useMemo(() => pack(info?.clips ?? []), [info]);
  const laneCount = clipLanes.reduce((n, c) => Math.max(n, c.lane + 1), 0);

  const reload = (url: string) => {
    keepT.current = t;
    setUndoable((u) => [...u, url]);
    setRev((r) => r + 1);
  };

  const editTween = async (tw: Tween, change: Record<string, unknown>) => {
    if (!tw.site) return onNote("this tween was made somewhere the studio can't trace back to a line");
    try {
      await window.studio.motion("tween", { site: tw.site, change });
      reload(tw.site.url);
    } catch (e) {
      onNote(errText(e));
    }
  };

  const editClip = async (c: Clip, change: Record<string, number>) => {
    try {
      await window.studio.motion("clip", { url: file.url, clip: { id: c.id, i: c.i }, change });
      reload(file.url);
    } catch (e) {
      onNote(errText(e));
    }
  };

  const undo = async () => {
    const url = undoable[undoable.length - 1];
    if (!url) return;
    keepT.current = t;
    await window.studio.motion("undo", { url }).catch((e) => onNote(errText(e)));
    setUndoable((u) => u.slice(0, -1));
    setRev((r) => r + 1);
  };

  const togglePlay = () => send({ type: playing ? "pause" : "play" });

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, select")) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "Escape") onClose();
      else if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        void undo();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) / FPS;
        send({ type: "seek", t: t + (e.key === "ArrowLeft" ? -step : step) });
      }
    };
    addEventListener("keydown", key, true);
    return () => removeEventListener("keydown", key, true);
  });

  const toTime = (clientX: number) => {
    const r = laneRef.current!.getBoundingClientRect();
    return Math.max(0, Math.min(duration, (clientX - r.left + laneRef.current!.scrollLeft - 12) / scale));
  };

  const scrub = (e: React.PointerEvent) => {
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}
    send({ type: "seek", t: toTime(e.clientX) });
    const move = (ev: PointerEvent) => send({ type: "seek", t: toTime(ev.clientX) });
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  // bars snap to the playhead and to whole frames
  const snap = (start: number, delta: number) => {
    const at = start + delta;
    if (Math.abs(at - t) * scale < 6) return t - start;
    return Math.round(at * FPS) / FPS - start;
  };

  const startDrag = (e: React.PointerEvent, kind: "tween" | "clip", key: number, mode: "move" | "end", base: { start: number; duration: number }) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    setSel(kind === "tween" ? { kind, id: key } : { kind, i: key });
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}
    const x0 = e.clientX;
    let delta = 0;
    setDrag({ kind, key, mode, x0, delta: 0 });
    const move = (ev: PointerEvent) => {
      const raw = (ev.clientX - x0) / scale;
      delta = mode === "move" ? snap(base.start, raw) : snap(base.start + base.duration, raw);
      setDrag({ kind, key, mode, x0, delta });
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      setDrag(null);
      if (Math.abs(delta) < 1e-3) return;
      if (kind === "tween") {
        const tw = info!.tweens.find((x) => x.id === key)!;
        void editTween(tw, mode === "move" ? { start: delta } : { duration: { from: tw.duration, to: Math.max(0.01, tw.duration + delta) } });
      } else {
        const c = info!.clips.find((x) => x.i === key)!;
        void editClip(c, mode === "move" ? { start: c.start + delta } : { duration: Math.max(0.01, c.duration + delta) });
      }
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  const barStyle = (kind: "tween" | "clip", key: number, start: number, dur: number) => {
    let s = start;
    let d = dur;
    if (drag && drag.kind === kind && drag.key === key) {
      if (drag.mode === "move") s += drag.delta;
      else d = Math.max(0.01, d + drag.delta);
    }
    return { left: 12 + s * scale, width: Math.max(3, d * scale) };
  };

  const ticks = useMemo(() => {
    const step = [0.1, 0.25, 0.5, 1, 2, 5, 10].find((s) => s * scale >= 60) ?? 10;
    const out: number[] = [];
    for (let x = 0; x <= duration + 1e-6; x += step) out.push(Math.round(x * 1000) / 1000);
    return out;
  }, [scale, duration]);

  const [cw, ch] = info?.size ?? [frame.w, frame.h];
  const fit = Math.min(stage.w / cw, stage.h / ch) || 0.5;

  const ask = () => {
    if (!tween && !clip) return onAsk({ label: `${frame.title} at ${clock(t)}`, text: `Motion editor: ${file.path} from the ${file.source} folder, playhead at ${t.toFixed(2)} s of ${duration.toFixed(2)} s.` });
    if (tween)
      return onAsk({
        label: `${tween.targets[0] ?? "tween"} at ${tween.start.toFixed(2)} s`,
        text: [`Motion editor: ${file.path} from the ${file.source} folder, playhead at ${t.toFixed(2)} s.`, `Selected tween: ${tween.method} on ${tween.sel ?? tween.targets.join(", ")}, starts ${tween.start.toFixed(3)} s, lasts ${tween.duration.toFixed(3)} s${shared > 1 ? `, its line makes ${shared} tweens` : ""}.`, src ? `It comes from ${src.file}:${src.line}:\n${src.text}` : ""].filter(Boolean).join("\n"),
      });
    onAsk({ label: `${clip!.label} clip`, text: `Motion editor: ${file.path}. Selected clip ${clip!.label} (${clip!.tag}), data-start ${clip!.start}, data-duration ${clip!.duration}, track ${clip!.track}.` });
  };

  return (
    <div className="motion" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <header className="motion-bar">
        <b>{frame.title}</b>
        <span className="motion-sub">{info ? `${info.tweens.length} tweens, ${info.clips.length} clips${info.css.length ? `, ${info.css.length} css` : ""}` : "loading"}</span>
        <div className="motion-transport">
          <button className="icon" onClick={togglePlay} title="Play or pause (space)">
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <span className="mono">
            {clock(t)} / {clock(duration)}
          </span>
        </div>
        <input type="range" min={10} max={600} value={Math.round(scale)} onChange={(e) => setPps(Number(e.target.value))} title="Timeline zoom" />
        <button className="icon" disabled={!undoable.length} onClick={() => void undo()} title="Undo the last edit (ctrl z)">
          <Undo2 size={14} />
        </button>
        <button className="icon" onClick={ask} title="Point the agent tab at this">
          <Bot size={14} />
        </button>
        <button className="icon" onClick={onClose} title="Close (esc)">
          <X size={14} />
        </button>
      </header>
      <div className="motion-main">
        <div className="motion-stage" ref={stageRef}>
          <iframe key={rev} ref={frameRef} src={`${file.url}?motion=1&r=${rev}`} title={frame.title} style={{ width: cw, height: ch, transform: `translate(-50%, -50%) scale(${fit})` }} />
        </div>
        <aside className="motion-side">
          {tween ? (
            <>
              <h4>{tween.method}</h4>
              <p className="mono">{tween.sel ?? tween.targets.join(", ")}</p>
              {shared > 1 && <p className="hint">This line makes {shared} tweens (a loop or a helper), an edit moves all of them.</p>}
              <label>
                start
                <NumberField value={tween.start} onCommit={(v) => editTween(tween, { start: v - tween.start })} />
              </label>
              {tween.method !== "set" && (
                <label>
                  duration
                  <NumberField value={tween.duration} onCommit={(v) => editTween(tween, { duration: { from: tween.duration, to: Math.max(0.01, v) } })} />
                </label>
              )}
              {tween.method !== "set" && (
                <label>
                  ease
                  <select value={String(tween.vars.ease ?? "")} onChange={(e) => editTween(tween, { ease: e.target.value })}>
                    {!EASES.includes(String(tween.vars.ease ?? "")) && <option value={String(tween.vars.ease ?? "")}>{String(tween.vars.ease ?? "default")}</option>}
                    {EASES.map((x) => (
                      <option key={x}>{x}</option>
                    ))}
                  </select>
                </label>
              )}
              {tween.from && <h4>from</h4>}
              {tween.from &&
                Object.entries(tween.from)
                  .filter(([k]) => !SKIP_VARS.has(k))
                  .map(([k, v]) => <PropField key={`f${k}`} name={k} value={v} onCommit={(nv) => editTween(tween, { prop: { key: k, value: nv, old: v, from: true } })} />)}
              <h4>{tween.method === "from" ? "from" : "to"}</h4>
              {Object.entries(tween.vars)
                .filter(([k]) => !SKIP_VARS.has(k))
                .map(([k, v]) => (
                  <PropField key={k} name={k} value={v} onCommit={(nv) => editTween(tween, { prop: { key: k, value: nv, old: v } })} />
                ))}
              {src && (
                <>
                  <h4>
                    source
                    <button className="icon tiny" title="Open in the editor" onClick={() => void window.studio.openSource(src.file, src.line)}>
                      <Code2 size={11} />
                    </button>
                  </h4>
                  <pre className="motion-src">{src.text}</pre>
                </>
              )}
            </>
          ) : clip ? (
            <>
              <h4>{clip.tag} clip</h4>
              <p className="mono">{clip.label}</p>
              <label>
                start
                <NumberField value={clip.start} onCommit={(v) => editClip(clip, { start: v })} />
              </label>
              <label>
                duration
                <NumberField value={clip.duration} onCommit={(v) => editClip(clip, { duration: v })} />
              </label>
              <label>
                track
                <NumberField value={clip.track} step={1} onCommit={(v) => editClip(clip, { track: v })} />
              </label>
            </>
          ) : (
            <p className="hint">Click a bar or something on the stage. Drag a bar to move it, its right edge to change the length. Edits go into the file, ctrl z takes them back. Space plays, arrows step a frame.</p>
          )}
        </aside>
      </div>
      <div className="motion-timeline">
        <div className="motion-names">
          <div className="motion-ruler-name" />
          {laneCount > 0 && <div className="motion-group">clips</div>}
          {Array.from({ length: laneCount }, (_, i) => (
            <div key={`cl${i}`} className="motion-name" />
          ))}
          {rows.length > 0 && <div className="motion-group">tweens</div>}
          {rows.map(([name]) => (
            <div key={name} className="motion-name" title={name}>
              {name}
            </div>
          ))}
          {!!info?.css.length && <div className="motion-group">css</div>}
          {info?.css.map((a) => (
            <div key={`css${a.i}`} className="motion-name">
              {a.target}
            </div>
          ))}
        </div>
        <div
          className="motion-lanes"
          ref={laneRef}
          onWheel={(e) => {
            if (!e.ctrlKey) return;
            e.preventDefault();
            setPps((p) => Math.max(10, Math.min(600, (p || scale) * (e.deltaY < 0 ? 1.15 : 1 / 1.15))));
          }}
        >
          <div className="motion-inner" style={{ width: 24 + duration * scale }}>
            <div className="motion-ruler" onPointerDown={scrub}>
              {ticks.map((x) => (
                <span key={x} style={{ left: 12 + x * scale }}>
                  {x}
                </span>
              ))}
            </div>
            {laneCount > 0 && <div className="motion-group" />}
            {Array.from({ length: laneCount }, (_, lane) => (
              <div key={`l${lane}`} className="motion-row">
                {clipLanes
                  .filter((c) => c.lane === lane)
                  .map((c) => (
                    <div key={c.i} className={`motion-clip is-${c.tag}${clip?.i === c.i ? " is-sel" : ""}`} style={barStyle("clip", c.i, c.start, c.duration)} onPointerDown={(e) => startDrag(e, "clip", c.i, "move", c)} title={`${c.label} ${c.start.toFixed(2)} s, ${c.duration.toFixed(2)} s`}>
                      <span>{c.id ?? c.label}</span>
                      <i onPointerDown={(e) => startDrag(e, "clip", c.i, "end", c)} />
                    </div>
                  ))}
              </div>
            ))}
            {rows.length > 0 && <div className="motion-group" />}
            {rows.map(([name, list]) => (
              <div key={name} className="motion-row">
                {list.map((tw) =>
                  tw.method === "set" || tw.duration === 0 ? (
                    <div key={tw.id} className={`motion-key${tween?.id === tw.id ? " is-sel" : ""}`} style={{ left: barStyle("tween", tw.id, tw.start, 0).left }} onPointerDown={(e) => startDrag(e, "tween", tw.id, "move", tw)} title={`set at ${tw.start.toFixed(2)} s`} />
                  ) : (
                    <div key={tw.id} className={`motion-tween${tween?.id === tw.id ? " is-sel" : ""}${tw.site ? "" : " is-loose"}`} style={barStyle("tween", tw.id, tw.start, tw.total)} onPointerDown={(e) => startDrag(e, "tween", tw.id, "move", tw)} title={`${tw.method} ${tw.start.toFixed(2)} s, ${tw.duration.toFixed(2)} s${tw.repeat ? `, repeat ${tw.repeat}` : ""}`}>
                      <span>{Object.keys(tw.vars).filter((k) => !SKIP_VARS.has(k)).join(" ")}</span>
                      <i onPointerDown={(e) => startDrag(e, "tween", tw.id, "end", tw)} />
                    </div>
                  ),
                )}
              </div>
            ))}
            {!!info?.css.length && <div className="motion-group" />}
            {info?.css.map((a) => (
              <div key={`css${a.i}`} className="motion-row">
                <div className="motion-tween is-css" style={{ left: 12 + a.start * scale, width: Math.max(3, a.duration * scale) }} title={`${a.name}, css animations are read only here`}>
                  <span>{a.name}</span>
                </div>
              </div>
            ))}
            <div className="motion-head" style={{ left: 12 + t * scale }} />
          </div>
        </div>
      </div>
    </div>
  );
}

function NumberField({ value, step = 0.01, onCommit }: { value: number; step?: number; onCommit(v: number): void }) {
  const [v, setV] = useState(String(Math.round(value * 1000) / 1000));
  useEffect(() => setV(String(Math.round(value * 1000) / 1000)), [value]);
  const commit = () => {
    const n = parseFloat(v);
    if (Number.isFinite(n) && Math.abs(n - value) > 1e-4) onCommit(n);
  };
  return <input type="number" step={step} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}

function PropField({ name, value, onCommit }: { name: string; value: string | number | boolean; onCommit(v: string | number): void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    if (v === String(value)) return;
    const n = Number(v);
    onCommit(typeof value === "number" && Number.isFinite(n) ? n : v);
  };
  return (
    <label>
      {name}
      <input value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
    </label>
  );
}
