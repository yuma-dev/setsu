import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, ChevronDown, ChevronRight, Code2, Maximize2, Pause, Play, Plus, SkipBack, Trash2, Undo2, Volume2, VolumeX, X } from "lucide-react";
import type { Frame } from "./types";

// the studio's own motion editor for html frames: the page plays under guest/motion.js, its gsap
// tweens, clips and css animations sit on a timeline, and every drag or field writes back into the
// file (host/motion.cjs). tweens are grouped by the comment that opens their paragraph in the source,
// then by what they move, and each target opens into one lane per property with its keyframes

export interface Site {
  url: string;
  line: number;
  col: number;
}

type Val = string | number | boolean;

interface Target {
  key: number;
  label: string;
  text: string;
}

export interface Tween {
  id: number;
  method: string;
  site: Site | null;
  sel: string | null;
  global: boolean;
  sub: number | null;
  targets: Target[];
  count: number;
  start: number;
  duration: number;
  total: number;
  repeat: number;
  yoyo: boolean;
  vars: Record<string, Val>;
  from: Record<string, Val> | null;
  props: string[];
  values: Record<string, [Val | null, Val | null]>;
}

export interface Clip {
  i: number;
  url: string;
  sub: number | null;
  id: string | null;
  key: number;
  label: string;
  text: string;
  tag: string;
  start: number;
  local: number;
  duration: number;
  track: number;
  mediaStart: number;
  volume: number;
  muted: boolean;
  src: string | null;
  composition: boolean;
}

interface CssAnim {
  i: number;
  name: string;
  target: Target;
  delay: number;
  duration: number;
  iterations: number;
  editable: boolean;
}

interface Info {
  duration: number;
  size: [number, number];
  url: string;
  composition: string | null;
  fps: number;
  subs: { src: string; id: string; start: number; duration: number; traced: boolean }[];
  tweens: Tween[];
  clips: Clip[];
  css: CssAnim[];
}

export interface MotionContext {
  label: string;
  text: string;
}

interface Draft {
  selector: string;
  method: "to" | "fromTo" | "set";
  prop: string;
  from: string;
  to: string;
  start: number;
  duration: number;
  ease: string;
  anchor: Site | null;
}

type Sel = { kind: "tween"; id: number; prop?: string; end?: boolean } | { kind: "clip"; id: string } | { kind: "css"; i: number } | null;
type Drag = { kind: "tween" | "clip" | "css"; id: string; mode: "move" | "start" | "end"; delta: number } | null;

type Row =
  | { kind: "head"; key: string; title: string; full: string; count: number; open: boolean }
  | { kind: "clip"; key: string; clip: Clip }
  | { kind: "audio"; key: string; lane: number; clips: Clip[] }
  | { kind: "target"; key: string; sel: string; text: string; count: number; tweens: Tween[]; props: string[]; open: boolean }
  | { kind: "prop"; key: string; prop: string; sel: string; tweens: Tween[] }
  | { kind: "css"; key: string; anim: CssAnim };

const EASES = ["none", "power1.out", "power1.in", "power1.inOut", "power2.out", "power2.in", "power2.inOut", "power3.out", "power3.in", "power3.inOut", "power4.out", "expo.out", "expo.in", "expo.inOut", "back.out(1.7)", "back.out(2)", "back.in(1.7)", "elastic.out(1, 0.5)", "sine.inOut", "circ.out"];
const PROPS = ["opacity", "x", "y", "scale", "rotation", "xPercent", "yPercent", "scaleX", "scaleY", "width", "height", "backgroundColor", "color", "filter", "clipPath", "volume"];
const NAME_W = 210;
const PAD = 12;
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, "0")}`;
const siteKey = (s: Site | null) => (s ? `${s.url}:${s.line}:${s.col}` : "");
const clipId = (c: Clip) => `${c.url}#${c.i}`;
const show = (v: Val | null | undefined) => (v === null || v === undefined ? "" : typeof v === "number" ? String(Math.round(v * 1000) / 1000) : String(v));
const parseVal = (s: string): string | number => (s.trim() !== "" && Number.isFinite(Number(s)) ? Number(s) : s);
const fileOf = (u: string) => decodeURIComponent(u.replace(/[?#].*$/, "").split(/[\\/]/).pop() || u);

// "intro: words on the beat" names the section intro, else the comment up to its first comma
function sectionName(full: string) {
  const colon = full.indexOf(":");
  if (colon > 0 && colon < 32) return full.slice(0, colon);
  const comma = full.indexOf(",");
  return comma > 0 && comma < 48 ? full.slice(0, comma) : full.slice(0, 48);
}

// whole file peaks per media url, decoded once in the page and kept for the session
const PEAKS = new Map<string, { rate: number; data: Float32Array } | null>();

// overlapping clips get their own lane, the rest share, so 46 short sfx take a few rows
function pack<T extends { start: number; duration: number }>(items: T[]): T[][] {
  const lanes: T[][] = [];
  const ends: number[] = [];
  for (const c of [...items].sort((a, b) => a.start - b.start)) {
    let lane = ends.findIndex((e) => e <= c.start + 1e-3);
    if (lane < 0) {
      lane = ends.push(0) - 1;
      lanes.push([]);
    }
    ends[lane] = c.start + Math.max(c.duration, 0.05);
    lanes[lane].push(c);
  }
  return lanes;
}

export default function Motion({ frame, sound, onClose, onNote, onAsk }: { frame: Frame; sound: boolean; onClose(): void; onNote(t: string): void; onAsk(c: MotionContext | null): void }) {
  const file = frame.file!;
  const [info, setInfo] = useState<Info | null>(null);
  const [loading, setLoading] = useState(true);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sel, setSel] = useState<Sel>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drag, setDrag] = useState<Drag>(null);
  const [rev, setRev] = useState(0);
  const [pps, setPps] = useState(0);
  const [src, setSrc] = useState<{ file: string; line: number; text: string } | null>(null);
  const [sections, setSections] = useState<Record<string, { line: number; title: string }[]>>({});
  const [closed, setClosed] = useState<Set<string>>(() => new Set(["clips", "audio"]));
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [hover, setHover] = useState<number[]>([]);
  const [audible, setAudible] = useState(sound);
  const [volume, setVolume] = useState(() => Number(localStorage.getItem("motion-volume") ?? 0.8));
  const [peaksVer, setPeaksVer] = useState(0);
  const [undoable, setUndoable] = useState(0);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const tlRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 800, h: 450 });
  const keepT = useRef(0);
  const infoRef = useRef<Info | null>(null);
  const probes = useRef(new Map<number, (v: Val | null) => void>());
  infoRef.current = info;

  const send = (msg: Record<string, unknown>) => frameRef.current?.contentWindow?.postMessage({ studioMotion: true, ...msg }, "*");
  const probe = (key: number, prop: string) =>
    new Promise<Val | null>((res) => {
      const id = Math.random();
      probes.current.set(id, res);
      send({ type: "probe", id, key, prop });
      setTimeout(() => probes.current.delete(id) && res(null), 1000);
    });

  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow || !e.data?.studioMotion) return;
      const m = e.data;
      if (m.type === "ready") {
        setInfo(m);
        setLoading(false);
        send({ type: "sound", on: audible, volume });
        if (keepT.current) send({ type: "seek", t: keepT.current });
        const want = [...new Set((m.clips as Clip[]).filter((c) => c.src && (c.tag === "audio" || !c.muted)).map((c) => c.src!))].filter((s) => !PEAKS.has(s));
        for (const s of want) PEAKS.set(s, null);
        if (want.length) send({ type: "peaks", srcs: want });
        const urls = [...new Set((m.tweens as Tween[]).map((tw) => tw.site?.url).filter((u): u is string => Boolean(u)))];
        void Promise.all(urls.map((url) => window.studio.motion("sections", { url }).then((list) => [url, list] as const, () => [url, []] as const))).then((pairs) => setSections(Object.fromEntries(pairs)));
      } else if (m.type === "time") {
        setT(m.t);
        setPlaying(m.playing);
      } else if (m.type === "peaks") {
        if (m.data) PEAKS.set(m.src, { rate: m.rate, data: m.data });
        setPeaksVer((v) => v + 1);
      } else if (m.type === "probe") {
        probes.current.get(m.id)?.(m.value);
        probes.current.delete(m.id);
      } else if (m.type === "note") onNote(m.text);
      else if (m.type === "pick") pick(m.chain as number[]);
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  });

  useEffect(() => setAudible(sound), [sound]);
  useEffect(() => {
    localStorage.setItem("motion-volume", String(volume));
    send({ type: "sound", on: audible, volume });
  }, [audible, volume]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const duration = info?.duration ?? 5;
  const fps = info?.fps || 30;
  const fitPps = () => Math.max(20, ((tlRef.current?.clientWidth ?? 900) - NAME_W - PAD * 2) / Math.max(1, duration));
  useEffect(() => {
    if (info && !pps) setPps(fitPps());
  }, [info]);
  const scale = pps || 100;
  const [cw, ch] = info?.size ?? [frame.w, frame.h];
  const fit = Math.min(stage.w / cw, stage.h / ch) || 0.5;

  const tween = sel?.kind === "tween" ? info?.tweens.find((x) => x.id === sel.id) ?? null : null;
  const clip = sel?.kind === "clip" ? info?.clips.find((x) => clipId(x) === sel.id) ?? null : null;
  const anim = sel?.kind === "css" ? info?.css.find((x) => x.i === sel.i) ?? null : null;
  const shared = tween?.site ? info!.tweens.filter((x) => siteKey(x.site) === siteKey(tween.site)).length : 0;

  useEffect(() => {
    setSrc(null);
    if (!tween?.site) return;
    window.studio.motion("source", { site: tween.site }).then(setSrc, () => setSrc(null));
  }, [tween?.id, rev]);

  // what the stage outlines: the selection, and whatever the mouse is over in the timeline
  const selKeys = tween ? tween.targets.map((x) => x.key) : clip ? [clip.key] : anim ? [anim.target.key] : [];
  useEffect(() => send({ type: "highlight", sel: selKeys, hover, scale: fit }), [selKeys.join(","), hover.join(","), fit, info]);

  const sectionOf = (tw: Tween) => {
    if (!tw.site) return { key: "untraced", full: "made somewhere the studio can't trace to a line" };
    const list = sections[tw.site.url] ?? [];
    let hit: { line: number; title: string } | null = null;
    for (const s of list) if (s.line <= tw.site.line && (!hit || s.line > hit.line)) hit = s;
    const sub = tw.sub !== null ? `${info?.subs[tw.sub]?.id ?? "sub"} / ` : "";
    if (!hit) return { key: `${tw.site.url}:0`, full: `${sub}timeline` };
    return { key: `${tw.site.url}:${hit.line}`, full: sub + hit.title };
  };

  const rows = useMemo(() => {
    const out: Row[] = [];
    if (!info) return out;
    const visual = info.clips.filter((c) => c.tag !== "audio").sort((a, b) => a.track - b.track || a.start - b.start);
    const audio = info.clips.filter((c) => c.tag === "audio");
    if (visual.length) {
      const k = "clips";
      out.push({ kind: "head", key: k, title: "clips", full: "elements with data-start, hidden outside their window", count: visual.length, open: !closed.has(k) });
      if (!closed.has(k)) for (const c of visual) out.push({ kind: "clip", key: `c${clipId(c)}`, clip: c });
    }
    if (audio.length) {
      const k = "audio";
      const lanes = pack(audio);
      out.push({ kind: "head", key: k, title: "audio", full: "audio clips, waveform scaled by data-volume", count: audio.length, open: !closed.has(k) });
      if (!closed.has(k)) lanes.forEach((l, lane) => out.push({ kind: "audio", key: `a${lane}`, lane, clips: l }));
    }
    const secs = new Map<string, { full: string; tweens: Tween[] }>();
    for (const tw of info.tweens) {
      const s = sectionOf(tw);
      if (!secs.has(s.key)) secs.set(s.key, { full: s.full, tweens: [] });
      secs.get(s.key)!.tweens.push(tw);
    }
    const ordered = [...secs.entries()].sort((a, b) => (a[0] === "untraced" ? 1 : b[0] === "untraced" ? -1 : a[1].tweens[0].start - b[1].tweens[0].start));
    for (const [k, s] of ordered) {
      out.push({ kind: "head", key: k, title: sectionName(s.full), full: s.full, count: s.tweens.length, open: !closed.has(k) });
      if (closed.has(k)) continue;
      const groups = new Map<string, Tween[]>();
      for (const tw of s.tweens) {
        const g = tw.sel || tw.targets.map((x) => x.label).join(", ") || "target";
        groups.set(g, [...(groups.get(g) || []), tw]);
      }
      for (const [g, list] of groups) {
        const key = `${k}|${g}`;
        const props = [...new Set(list.flatMap((tw) => tw.props))];
        const first = list[0].targets[0];
        const count = Math.max(...list.map((tw) => tw.count));
        out.push({ kind: "target", key, sel: g, text: first && first.label !== g ? `${first.text || first.label}` : first?.text ?? "", count, tweens: list, props, open: open.has(key) });
        if (open.has(key)) for (const p of props) out.push({ kind: "prop", key: `${key}|${p}`, prop: p, sel: g, tweens: list.filter((tw) => tw.props.includes(p)) });
      }
    }
    if (info.css.length) {
      const k = "css";
      out.push({ kind: "head", key: k, title: "css animations", full: "@keyframes from the page's styles", count: info.css.length, open: !closed.has(k) });
      if (!closed.has(k)) for (const a of info.css) out.push({ kind: "css", key: `s${a.i}`, anim: a });
    }
    return out;
  }, [info, sections, closed, open]);

  const toggle = (set: Set<string>, key: string, update: (s: Set<string>) => void) => {
    const n = new Set(set);
    if (n.has(key)) n.delete(key);
    else n.add(key);
    update(n);
  };

  function pick(chain: number[]) {
    const i = infoRef.current;
    if (!i) return;
    for (const key of chain) {
      const hit = i.tweens.find((tw) => tw.targets.some((x) => x.key === key));
      if (hit) {
        setDraft(null);
        return setSel({ kind: "tween", id: hit.id });
      }
      const c = i.clips.find((x) => x.key === key && x.tag !== "audio");
      if (c) {
        setDraft(null);
        return setSel({ kind: "clip", id: clipId(c) });
      }
    }
  }

  // a picked or selected tween's section and row open, the row scrolls into view
  useEffect(() => {
    if (!tween || !info) return;
    const s = sectionOf(tween);
    const g = tween.sel || tween.targets.map((x) => x.label).join(", ") || "target";
    if (closed.has(s.key)) toggle(closed, s.key, setClosed);
    requestAnimationFrame(() => document.querySelector(`[data-row="${CSS.escape(`${s.key}|${g}`)}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [tween?.id]);

  const reload = () => {
    keepT.current = t;
    setUndoable((u) => u + 1);
    setLoading(true);
    setRev((r) => r + 1);
  };

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      reload();
      return true;
    } catch (e) {
      onNote(errText(e));
      return false;
    }
  };

  const editTween = (tw: Tween, change: Record<string, unknown>) => {
    if (!tw.site) return onNote("this tween was made somewhere the studio can't trace back to a line");
    void run(() => window.studio.motion("tween", { site: tw.site!, change }));
  };
  const editClip = (c: Clip, change: Record<string, number>) => void run(() => window.studio.motion("clip", { url: c.url, clip: { id: c.id, i: c.i }, change }));
  const editCss = (a: CssAnim, change: { delay?: number; duration?: number }) => {
    if (!a.editable) return onNote("only css animations from @keyframes can be written back");
    void run(() => window.studio.motion("css", { url: info!.url, name: a.name, change }));
  };
  const removeTween = async (tw: Tween) => {
    if (!tw.site) return;
    if (await run(() => window.studio.motion("remove", { site: tw.site! }))) setSel(null);
  };

  const anchorFor = (selector: string): Site | null => {
    const traced = (info?.tweens ?? []).filter((x) => x.site && !x.global);
    const same = traced.filter((x) => x.sel === selector);
    const pickFrom = same.length ? same : traced.filter((x) => x.sub === null);
    return (pickFrom.length ? pickFrom : traced).reduce<Site | null>((a, x) => (!a || x.site!.line > a.line ? x.site : a), null);
  };

  const newDraft = async (selector: string, prop = "opacity", key?: number) => {
    const now = key !== undefined ? await probe(key, prop) : null;
    setSel(null);
    setDraft({ selector, method: "to", prop, from: show(now), to: show(now), start: Math.round(t * fps) / fps, duration: 0.4, ease: "power2.out", anchor: anchorFor(selector) });
  };

  const addTween = async (d: Draft) => {
    if (!d.anchor) return onNote("no traced timeline tween in this page to put a new one next to");
    if (!d.selector.trim() || !d.prop.trim()) return onNote("a new tween needs a selector and a property");
    const vars: Record<string, string | number> = { [d.prop]: parseVal(d.to) };
    if (d.method !== "set") {
      vars.duration = d.duration;
      vars.ease = d.ease;
    }
    const ok = await run(() => window.studio.motion("add", { anchor: d.anchor!, selector: d.selector, method: d.method, vars, from: d.method === "fromTo" ? { [d.prop]: parseVal(d.from) } : undefined, position: d.start }));
    if (ok) setDraft(null);
  };

  const undo = async () => {
    if (!undoable) return;
    keepT.current = t;
    await window.studio.motion("undo", { url: file.url }).catch((e) => onNote(errText(e)));
    setUndoable((u) => Math.max(0, u - 1));
    setLoading(true);
    setRev((r) => r + 1);
  };

  const togglePlay = () => send({ type: playing ? "pause" : "play" });
  const seek = (to: number) => send({ type: "seek", t: to });

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, select")) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "Escape") {
        if (draft) setDraft(null);
        else if (sel) setSel(null);
        else onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        void undo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && tween) {
        e.preventDefault();
        void removeTween(tween);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) / fps;
        seek(t + (e.key === "ArrowLeft" ? -step : step));
      } else if (e.key === "Home") seek(0);
      else if (e.key === "End") seek(duration);
    };
    addEventListener("keydown", key, true);
    return () => removeEventListener("keydown", key, true);
  });

  const toTime = (clientX: number) => {
    const el = tlRef.current!;
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(duration, (clientX - r.left + el.scrollLeft - NAME_W - PAD) / scale));
  };

  const scrub = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}
    seek(toTime(e.clientX));
    const move = (ev: PointerEvent) => seek(toTime(ev.clientX));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  // edges snap to the playhead, then to whole frames
  const snap = (edge: number, raw: number) => {
    const at = edge + raw;
    if (Math.abs(at - t) * scale < 6) return t - edge;
    return Math.round(at * fps) / fps - edge;
  };

  const startDrag = (e: React.PointerEvent, kind: "tween" | "clip" | "css", id: string, mode: "move" | "start" | "end", base: { start: number; duration: number }, select: Sel, commit: (delta: number) => void) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    setDraft(null);
    setSel(select);
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}
    const x0 = e.clientX;
    let delta = 0;
    const move = (ev: PointerEvent) => {
      const raw = (ev.clientX - x0) / scale;
      delta = snap(mode === "end" ? base.start + base.duration : base.start, raw);
      if (mode === "start") delta = Math.min(delta, base.duration - 1 / fps);
      if (mode === "end") delta = Math.max(delta, 1 / fps - base.duration);
      setDrag({ kind, id, mode, delta });
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      setDrag(null);
      if (Math.abs(delta) > 1e-4) commit(delta);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  const span = (kind: "tween" | "clip" | "css", id: string, start: number, dur: number) => {
    if (drag && drag.kind === kind && drag.id === id) {
      if (drag.mode === "move") return { start: start + drag.delta, dur };
      if (drag.mode === "end") return { start, dur: Math.max(0, dur + drag.delta) };
      return { start: start + drag.delta, dur: Math.max(0, dur - drag.delta) };
    }
    return { start, dur };
  };
  const x = (time: number) => PAD + time * scale;

  const tweenCommit = (tw: Tween, mode: "move" | "start" | "end") => (d: number) => {
    if (mode === "move") editTween(tw, { start: d });
    else if (mode === "end") editTween(tw, { duration: { from: tw.duration, to: tw.duration + d } });
    else editTween(tw, { start: d, duration: { from: tw.duration, to: tw.duration - d } });
  };
  const clipCommit = (c: Clip, mode: "move" | "start" | "end") => (d: number) => {
    if (mode === "move") editClip(c, { start: c.local + d });
    else if (mode === "end") editClip(c, { duration: c.duration + d });
    // trimming the head of media keeps the same frames under the playhead
    else editClip(c, { start: c.local + d, duration: c.duration - d, ...(c.src ? { mediaStart: c.mediaStart + d } : {}) });
  };
  const cssLength = (a: CssAnim) => a.duration * (Number.isFinite(a.iterations) ? a.iterations : Math.max(1, Math.ceil((duration - a.delay) / Math.max(a.duration, 0.01))));
  const cssCommit = (a: CssAnim, mode: "move" | "start" | "end") => (d: number) => {
    const n = Number.isFinite(a.iterations) && a.iterations > 0 ? a.iterations : 1;
    if (mode === "move") editCss(a, { delay: a.delay + d });
    else if (mode === "end") editCss(a, { duration: Math.max(0.01, a.duration + d / n) });
    else editCss(a, { delay: a.delay + d, duration: Math.max(0.01, a.duration - d / n) });
  };

  const ticks = useMemo(() => {
    const step = [0.1, 0.25, 0.5, 1, 2, 5, 10].find((s) => s * scale >= 60) ?? 10;
    const out: number[] = [];
    for (let v = 0; v <= duration + 1e-6; v += step) out.push(Math.round(v * 1000) / 1000);
    return out;
  }, [scale, duration]);

  const bar = (tw: Tween, label: string) => {
    const id = String(tw.id);
    const s = span("tween", id, tw.start, tw.total);
    const isSel = tween?.id === tw.id;
    const pick: Sel = { kind: "tween", id: tw.id };
    if (tw.method === "set" || tw.duration === 0)
      return <div key={id} className={`mt-key${isSel ? " is-sel" : ""}`} style={{ left: x(s.start) }} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, pick, tweenCommit(tw, "move"))} title={`set ${label} at ${tw.start.toFixed(2)} s`} />;
    return (
      <div key={id} className={`mt-bar is-tween${isSel ? " is-sel" : ""}${tw.site ? "" : " is-loose"}`} style={{ left: x(s.start), width: Math.max(3, s.dur * scale) }} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, pick, tweenCommit(tw, "move"))} title={`${tw.method} ${label}, ${tw.start.toFixed(2)} s for ${tw.duration.toFixed(2)} s${tw.repeat ? `, repeat ${tw.repeat}${tw.yoyo ? " yoyo" : ""}` : ""}${tw.vars.ease ? `, ${tw.vars.ease}` : ""}`}>
        {tw.repeat > 0 && <em className="mt-repeat" style={{ left: tw.duration * scale }} />}
        <span>{label}</span>
        <i className="mt-in" onPointerDown={(e) => startDrag(e, "tween", id, "start", tw, pick, tweenCommit(tw, "start"))} />
        <i className="mt-out" onPointerDown={(e) => startDrag(e, "tween", id, "end", { start: tw.start, duration: tw.duration }, pick, tweenCommit(tw, "end"))} />
      </div>
    );
  };

  const clipBar = (c: Clip, withText: boolean) => {
    const id = clipId(c);
    const s = span("clip", id, c.start, c.duration);
    const pickC: Sel = { kind: "clip", id };
    const w = Math.max(3, s.dur * scale);
    const peaks = c.src ? PEAKS.get(c.src) : null;
    const from = drag?.kind === "clip" && drag.id === id && drag.mode === "start" ? c.mediaStart + drag.delta : c.mediaStart;
    return (
      <div key={id} className={`mt-bar is-${c.composition ? "comp" : c.tag}${clip && clipId(clip) === id ? " is-sel" : ""}`} style={{ left: x(s.start), width: w }} onPointerDown={(e) => startDrag(e, "clip", id, "move", c, pickC, clipCommit(c, "move"))} onPointerEnter={() => setHover([c.key])} onPointerLeave={() => setHover([])} title={`${c.label}${c.text ? ` ${c.text}` : ""}, ${c.start.toFixed(2)} s for ${c.duration.toFixed(2)} s${c.src ? `, volume ${c.volume}` : ""}`}>
        {peaks && <Wave peaks={peaks} from={from} dur={s.dur} width={w} volume={c.volume} ver={peaksVer} />}
        <span>{withText ? `${c.id ?? c.label} ${c.text}` : c.id ?? c.label}</span>
        <i className="mt-in" onPointerDown={(e) => startDrag(e, "clip", id, "start", c, pickC, clipCommit(c, "start"))} />
        <i className="mt-out" onPointerDown={(e) => startDrag(e, "clip", id, "end", c, pickC, clipCommit(c, "end"))} />
      </div>
    );
  };

  // a property lane: each tween is a segment between two keyframes, the start one is the value
  // the property has when the tween begins, the end one what the tween takes it to
  const propLane = (row: Extract<Row, { kind: "prop" }>) =>
    row.tweens.map((tw) => {
      const id = String(tw.id);
      const s = span("tween", id, tw.start, tw.duration);
      const [a, b] = tw.values[row.prop] ?? [null, null];
      const isSel = tween?.id === tw.id;
      const keySel = (end: boolean) => isSel && sel?.kind === "tween" && sel.prop === row.prop && Boolean(sel.end) === end;
      const pickK = (end: boolean): Sel => ({ kind: "tween", id: tw.id, prop: row.prop, end });
      if (tw.method === "set" || tw.duration === 0)
        return <div key={id} className={`mt-diamond is-set${keySel(true) ? " is-sel" : ""}`} style={{ left: x(s.start) }} title={`${row.prop} set to ${show(b)} at ${tw.start.toFixed(2)} s`} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, pickK(true), tweenCommit(tw, "move"))} />;
      const inherited = tw.method === "to";
      return (
        <div key={id} className="mt-seg-wrap">
          <div className={`mt-seg${isSel ? " is-sel" : ""}`} style={{ left: x(s.start), width: Math.max(1, s.dur * scale) }} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, { kind: "tween", id: tw.id, prop: row.prop }, tweenCommit(tw, "move"))} title={`${row.prop} ${show(a)} to ${show(b)}, ${tw.vars.ease ?? "default ease"}`} />
          <div className={`mt-diamond${inherited ? " is-inherited" : ""}${keySel(false) ? " is-sel" : ""}`} style={{ left: x(s.start) }} title={`${row.prop} ${show(a)} at ${tw.start.toFixed(2)} s${inherited ? ", whatever it was before (a to() starts there)" : ""}`} onPointerDown={(e) => startDrag(e, "tween", id, "start", tw, pickK(false), tweenCommit(tw, "start"))} />
          <div className={`mt-diamond${tw.method === "from" ? " is-inherited" : ""}${keySel(true) ? " is-sel" : ""}`} style={{ left: x(s.start + s.dur) }} title={`${row.prop} ${show(b)} at ${(tw.start + tw.duration).toFixed(2)} s`} onPointerDown={(e) => startDrag(e, "tween", id, "end", { start: tw.start, duration: tw.duration }, pickK(true), tweenCommit(tw, "end"))} />
        </div>
      );
    });

  const laneDown = (e: React.PointerEvent) => {
    if (e.target !== e.currentTarget || e.button !== 0) return;
    setSel(null);
    scrub(e);
  };

  const ask = () => {
    const where = `Motion editor: ${file.path} from the ${file.source} folder, playhead at ${t.toFixed(2)} s of ${duration.toFixed(2)} s.`;
    if (tween) {
      const key = sel?.kind === "tween" && sel.prop ? `Selected keyframe: ${sel.prop} at the ${sel.end ? "end" : "start"} of it, value ${show(tween.values[sel.prop]?.[sel.end ? 1 : 0])}.` : "";
      return onAsk({
        label: `${tween.sel ?? tween.targets[0]?.label ?? "tween"} at ${tween.start.toFixed(2)} s`,
        text: [where, `Selected tween: ${tween.method} on ${tween.sel ?? tween.targets.map((x) => x.label).join(", ")}${tween.targets[0]?.text ? ` ("${tween.targets[0].text}")` : ""}, starts ${tween.start.toFixed(3)} s, lasts ${tween.duration.toFixed(3)} s, section "${sectionOf(tween).full}"${shared > 1 ? `, its line makes ${shared} tweens` : ""}.`, key, src ? `It comes from ${src.file}:${src.line}:\n${src.text}` : ""].filter(Boolean).join("\n"),
      });
    }
    if (clip) return onAsk({ label: `${clip.label} clip`, text: `${where}\nSelected clip ${clip.label} (${clip.tag}${clip.text ? `, ${clip.text}` : ""}) in ${clip.url}: data-start ${clip.local}, data-duration ${clip.duration}, track ${clip.track}${clip.src ? `, data-volume ${clip.volume}, data-media-start ${clip.mediaStart}` : ""}.` });
    if (anim) return onAsk({ label: `${anim.name} css`, text: `${where}\nSelected css animation ${anim.name} on ${anim.target.label}, delay ${anim.delay} s, duration ${anim.duration} s, iterations ${anim.iterations}.` });
    onAsk({ label: `${frame.title} at ${clock(t)}`, text: where });
  };

  const counts = info ? [`${info.tweens.length} tweens`, `${info.clips.length} clips`, info.css.length ? `${info.css.length} css` : "", info.subs.length ? `${info.subs.length} nested` : ""].filter(Boolean).join(", ") : "";

  return (
    <div className="motion" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <header className="motion-bar">
        <b>{frame.title}</b>
        <span className="motion-sub">{loading ? (info ? "reloading" : "loading") : counts}</span>
        <div className="motion-transport">
          <button className="icon" onClick={() => seek(0)} title="To the start (home)">
            <SkipBack size={14} />
          </button>
          <button className="icon" onClick={togglePlay} title="Play or pause (space)">
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <span className="mono">
            {clock(t)} / {clock(duration)}
          </span>
          <span className="mono motion-sub">f {Math.round(t * fps)}</span>
        </div>
        <button className="icon" onClick={() => setAudible((a) => !a)} title={audible ? "Mute the editor" : "Play the page's audio here"}>
          {audible ? <Volume2 size={14} /> : <VolumeX size={14} />}
        </button>
        <input type="range" min={0} max={1} step={0.01} value={volume} onChange={(e) => setVolume(Number(e.target.value))} title={`Editor volume ${Math.round(volume * 100)}%, the page's own data-volume and volume tweens play under it`} className="motion-vol" />
        <input type="range" min={10} max={600} value={Math.round(scale)} onChange={(e) => setPps(Number(e.target.value))} title="Timeline zoom (ctrl wheel)" />
        <button className="icon" onClick={() => setPps(fitPps())} title="Fit the timeline">
          <Maximize2 size={14} />
        </button>
        <button className="icon" onClick={() => void newDraft(tween?.sel ?? "", "opacity", tween?.targets[0]?.key)} title="Add an animation at the playhead">
          <Plus size={14} />
        </button>
        <button className="icon" disabled={!undoable} onClick={() => void undo()} title="Undo the last edit (ctrl z)">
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
          <iframe key={rev} ref={frameRef} src={`${file.url}?motion=1&r=${rev}`} title={frame.title} allow="autoplay" style={{ width: cw, height: ch, transform: `translate(-50%, -50%) scale(${fit})` }} />
        </div>
        <aside className="motion-side">
          {draft ? (
            <DraftForm draft={draft} onChange={setDraft} onSubmit={() => void addTween(draft)} onCancel={() => setDraft(null)} />
          ) : tween ? (
            <TweenPanel tw={tween} sel={sel} shared={shared} src={src} section={sectionOf(tween).full} onEdit={(c) => editTween(tween, c)} onRemove={() => void removeTween(tween)} onAdd={() => void newDraft(tween.sel ?? tween.targets[0]?.label ?? "", tween.props[0] ?? "opacity", tween.targets[0]?.key)} />
          ) : clip ? (
            <ClipPanel c={clip} onEdit={(c) => editClip(clip, c)} />
          ) : anim ? (
            <>
              <h4>css animation</h4>
              <p className="mono">{anim.name}</p>
              <p className="hint">
                on {anim.target.label}
                {anim.target.text ? ` (${anim.target.text})` : ""}, {Number.isFinite(anim.iterations) ? `${anim.iterations} times` : "loops"}
              </p>
              <label>
                delay
                <NumberField value={anim.delay} onCommit={(v) => editCss(anim, { delay: v })} />
              </label>
              <label>
                duration
                <NumberField value={anim.duration} onCommit={(v) => editCss(anim, { duration: Math.max(0.01, v) })} />
              </label>
              {!anim.editable && <p className="hint">Made from script with element.animate, change it in the code.</p>}
            </>
          ) : (
            <div className="hint motion-help">
              <p>Click a bar, a keyframe or something on the stage.</p>
              <p>Drag a bar to move it, its edges to trim it. Open a row with its arrow for one lane per property, drag a keyframe to retime it, double click a lane to add an animation at the playhead.</p>
              <p>Every edit is written into the file and ctrl z takes it back. Space plays, arrows step a frame, delete removes the selected tween.</p>
            </div>
          )}
        </aside>
      </div>
      <div className="mt" ref={tlRef} onWheel={(e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        setPps((p) => Math.max(10, Math.min(600, (p || scale) * (e.deltaY < 0 ? 1.15 : 1 / 1.15))));
      }}>
        <div className="mt-inner" style={{ width: NAME_W + PAD * 2 + duration * scale }}>
          <div className="mt-row mt-ruler-row">
            <div className="mt-name mt-corner">{info?.composition ?? fileOf(file.url)}</div>
            <div className="mt-lane mt-ruler" onPointerDown={scrub}>
              {ticks.map((v) => (
                <span key={v} style={{ left: x(v) }}>
                  {v}s
                </span>
              ))}
            </div>
          </div>
          {rows.map((row) => {
            if (row.kind === "head")
              return (
                <div key={row.key} className="mt-row mt-head-row" onClick={() => toggle(closed, row.key, setClosed)} title={row.full}>
                  <div className="mt-name">
                    {row.open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <b>{row.title}</b>
                    <small>{row.count}</small>
                  </div>
                  <div className="mt-lane" />
                </div>
              );
            if (row.kind === "clip")
              return (
                <div key={row.key} className="mt-row" onPointerEnter={() => setHover([row.clip.key])} onPointerLeave={() => setHover([])}>
                  <div className="mt-name" title={`${row.clip.label} ${row.clip.text}`}>
                    <code>{row.clip.label}</code>
                    <small>{row.clip.text || row.clip.tag}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={laneDown}>
                    {clipBar(row.clip, false)}
                  </div>
                </div>
              );
            if (row.kind === "audio")
              return (
                <div key={row.key} className="mt-row is-audio">
                  <div className="mt-name">
                    <small>audio {row.lane + 1}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={laneDown}>
                    {row.clips.map((c) => clipBar(c, true))}
                  </div>
                </div>
              );
            if (row.kind === "target") {
              const keys = [...new Set(row.tweens.flatMap((tw) => tw.targets.map((x) => x.key)))];
              return (
                <div key={row.key} data-row={row.key} className="mt-row" onPointerEnter={() => setHover(keys)} onPointerLeave={() => setHover([])}>
                  <div className="mt-name" title={`${row.sel}${row.text ? ` (${row.text})` : ""}${row.count > 1 ? `, ${row.count} elements` : ""}`} onClick={() => toggle(open, row.key, setOpen)}>
                    {row.props.length ? row.open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : <span className="mt-chev" />}
                    <code>{row.sel}</code>
                    <small>{row.text}{row.count > 1 ? ` x${row.count}` : ""}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={laneDown} onDoubleClick={(e) => e.target === e.currentTarget && void newDraft(row.sel, row.props[0] ?? "opacity", keys[0])}>
                    {row.tweens.map((tw) => bar(tw, tw.props.join(" ")))}
                  </div>
                </div>
              );
            }
            if (row.kind === "prop") {
              const k = row.tweens[0]?.targets[0]?.key;
              return (
                <div key={row.key} className="mt-row is-prop">
                  <div className="mt-name">
                    <span className="mt-chev" />
                    <span className="mt-prop">{row.prop}</span>
                  </div>
                  <div className="mt-lane" onPointerDown={laneDown} onDoubleClick={(e) => e.target === e.currentTarget && void newDraft(row.sel, row.prop, k)} title="Double click to add an animation of this property at the playhead">
                    {propLane(row)}
                  </div>
                </div>
              );
            }
            const a = row.anim;
            const id = String(a.i);
            const s = span("css", id, a.delay, cssLength(a));
            const pickA: Sel = { kind: "css", i: a.i };
            return (
              <div key={row.key} className="mt-row" onPointerEnter={() => setHover([a.target.key])} onPointerLeave={() => setHover([])}>
                <div className="mt-name" title={`${a.target.label} ${a.target.text}`}>
                  <code>{a.target.label}</code>
                  <small>{a.name}</small>
                </div>
                <div className="mt-lane" onPointerDown={laneDown}>
                  <div className={`mt-bar is-css${anim?.i === a.i ? " is-sel" : ""}${a.editable ? "" : " is-loose"}`} style={{ left: x(s.start), width: Math.max(3, s.dur * scale) }} onPointerDown={(e) => startDrag(e, "css", id, "move", { start: a.delay, duration: cssLength(a) }, pickA, cssCommit(a, "move"))} title={`${a.name}, delay ${a.delay} s, ${a.duration} s a run`}>
                    <span>{a.name}</span>
                    <i className="mt-in" onPointerDown={(e) => startDrag(e, "css", id, "start", { start: a.delay, duration: cssLength(a) }, pickA, cssCommit(a, "start"))} />
                    <i className="mt-out" onPointerDown={(e) => startDrag(e, "css", id, "end", { start: a.delay, duration: cssLength(a) }, pickA, cssCommit(a, "end"))} />
                  </div>
                </div>
              </div>
            );
          })}
          <div className="mt-playhead" style={{ left: NAME_W + x(t) }} />
        </div>
      </div>
    </div>
  );
}

function Wave({ peaks, from, dur, width, volume, ver }: { peaks: { rate: number; data: Float32Array }; from: number; dur: number; width: number; volume: number; ver: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const w = Math.max(1, Math.min(4000, Math.round(width)));
    const h = 16;
    c.width = w;
    c.height = h;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, w, h);
    g.fillStyle = "rgba(140, 240, 190, 0.7)";
    const { rate, data } = peaks;
    for (let px = 0; px < w; px++) {
      const a = Math.floor((from + (px / w) * dur) * rate);
      const b = Math.max(a + 1, Math.floor((from + ((px + 1) / w) * dur) * rate));
      let m = 0;
      for (let i = Math.max(0, a); i < b && i < data.length; i++) if (data[i] > m) m = data[i];
      const bh = Math.max(m > 0 ? 1 : 0, Math.min(1, m * volume) * h);
      g.fillRect(px, (h - bh) / 2, 1, bh);
    }
  }, [peaks, from, dur, width, volume, ver]);
  return <canvas ref={ref} className="mt-wave" style={{ width }} />;
}

function TweenPanel({ tw, sel, shared, src, section, onEdit, onRemove, onAdd }: { tw: Tween; sel: Sel; shared: number; src: { file: string; line: number; text: string } | null; section: string; onEdit(c: Record<string, unknown>): void; onRemove(): void; onAdd(): void }) {
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const focus = sel?.kind === "tween" && sel.prop ? { prop: sel.prop, end: Boolean(sel.end) } : null;
  const editable = (end: boolean) => (tw.method === "set" ? end : tw.method === "to" ? end : tw.method === "from" ? !end : true);
  const setKey = (prop: string, end: boolean, value: string | number) => {
    if (tw.method === "fromTo" && !end) return onEdit({ prop: { key: prop, value, old: tw.from?.[prop], from: true } });
    onEdit({ prop: { key: prop, value, old: tw.vars[prop] } });
  };
  const written = (prop: string, end: boolean): Val | null | undefined => (tw.method === "fromTo" && !end ? tw.from?.[prop] : tw.vars[prop]);
  return (
    <>
      <h4>
        {tw.method}
        <span className="motion-sub">{section}</span>
      </h4>
      <p className="mono">{tw.sel ?? tw.targets.map((x) => x.label).join(", ")}</p>
      {!!tw.targets[0]?.text && <p className="hint">{tw.targets.map((x) => x.text).filter(Boolean).slice(0, 3).join(", ")}{tw.count > 3 ? ` and ${tw.count - 3} more` : ""}</p>}
      {shared > 1 && <p className="hint">This line makes {shared} tweens (a loop or a helper), an edit changes all of them.</p>}
      {!tw.site && <p className="hint">Made somewhere the studio can't trace to a line, so it can only be looked at.</p>}
      {focus && (
        <div className="motion-keyframe">
          <b>
            {focus.prop} at {(tw.start + (focus.end ? tw.duration : 0)).toFixed(2)} s
          </b>
          {editable(Boolean(focus.end)) ? (
            <PropField name="value" value={written(focus.prop, Boolean(focus.end)) ?? tw.values[focus.prop]?.[focus.end ? 1 : 0] ?? ""} onCommit={(v) => setKey(focus.prop, Boolean(focus.end), v)} />
          ) : (
            <p className="hint">
              {show(tw.values[focus.prop]?.[focus.end ? 1 : 0])}, {tw.method === "to" ? "whatever it was before, a to() starts there" : "the element's own value, a from() ends there"}
            </p>
          )}
        </div>
      )}
      <label>
        start
        <NumberField value={tw.start} onCommit={(v) => onEdit({ start: v - tw.start })} />
      </label>
      {tw.method !== "set" && (
        <>
          <label>
            duration
            <NumberField value={tw.duration} onCommit={(v) => onEdit({ duration: { from: tw.duration, to: Math.max(0.01, v) } })} />
          </label>
          <label>
            ease
            <select value={String(tw.vars.ease ?? "")} onChange={(e) => onEdit({ ease: e.target.value })}>
              {!EASES.includes(String(tw.vars.ease ?? "")) && <option value={String(tw.vars.ease ?? "")}>{String(tw.vars.ease ?? "default")}</option>}
              {EASES.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            repeat
            <NumberField value={tw.repeat} step={1} onCommit={(v) => onEdit({ repeat: Math.round(v) })} />
          </label>
          {tw.repeat !== 0 && (
            <label>
              yoyo
              <select value={String(tw.yoyo)} onChange={(e) => onEdit({ yoyo: e.target.value === "true" })}>
                <option value="false">no</option>
                <option value="true">yes</option>
              </select>
            </label>
          )}
          {typeof tw.vars.stagger === "number" && (
            <label>
              stagger
              <NumberField value={tw.vars.stagger} onCommit={(v) => onEdit({ stagger: v })} />
            </label>
          )}
        </>
      )}
      <h4>keyframes</h4>
      <div className="motion-props">
        <span />
        <small>{tw.method === "set" ? "" : "start"}</small>
        <small>{tw.method === "set" ? "value" : "end"}</small>
        {tw.props.map((p) => (
          <PropRow key={p} name={p} hot={focus?.prop === p} cells={[false, true].map((end) => (tw.method === "set" && !end ? null : { value: editable(end) ? written(p, end) ?? tw.values[p]?.[end ? 1 : 0] ?? "" : tw.values[p]?.[end ? 1 : 0] ?? "", editable: editable(end), onCommit: (v: string | number) => setKey(p, end, v) }))} />
        ))}
      </div>
      {tw.site && (
        <div className="motion-addprop">
          <input list="motion-props" placeholder="property" value={newKey} onChange={(e) => setNewKey(e.target.value)} />
          <input placeholder={tw.method === "from" ? "from" : "to"} value={newVal} onChange={(e) => setNewVal(e.target.value)} onKeyDown={(e) => e.key === "Enter" && newKey && (onEdit({ prop: { key: newKey, value: parseVal(newVal) } }), setNewKey(""), setNewVal(""))} />
          <button
            className="icon tiny"
            title="Add the property to this tween"
            disabled={!newKey}
            onClick={() => {
              onEdit({ prop: { key: newKey, value: parseVal(newVal) } });
              setNewKey("");
              setNewVal("");
            }}
          >
            <Plus size={11} />
          </button>
          <datalist id="motion-props">
            {PROPS.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </div>
      )}
      <div className="motion-actions">
        <button onClick={onAdd} title="A new tween on the same target at the playhead">
          <Plus size={12} /> new animation
        </button>
        {tw.site && (
          <button className="is-danger" onClick={onRemove} title="Delete the line that makes this tween (delete key)">
            <Trash2 size={12} /> delete
          </button>
        )}
      </div>
      {src && (
        <>
          <h4>
            {fileOf(src.file)}:{src.line}
            <button className="icon tiny" title="Open in the editor" onClick={() => void window.studio.openSource(src.file, src.line)}>
              <Code2 size={11} />
            </button>
          </h4>
          <pre className="motion-src">{src.text}</pre>
        </>
      )}
    </>
  );
}

function ClipPanel({ c, onEdit }: { c: Clip; onEdit(change: Record<string, number>): void }) {
  return (
    <>
      <h4>{c.composition ? "nested composition" : `${c.tag} clip`}</h4>
      <p className="mono">{c.label}</p>
      {c.text && <p className="hint">{c.text}</p>}
      {c.sub !== null && <p className="hint">inside {fileOf(c.url)}, times are relative to it</p>}
      <label>
        start
        <NumberField value={c.local} onCommit={(v) => onEdit({ start: v })} />
      </label>
      <label>
        duration
        <NumberField value={c.duration} onCommit={(v) => onEdit({ duration: v })} />
      </label>
      <label>
        track
        <NumberField value={c.track} step={1} onCommit={(v) => onEdit({ track: v })} />
      </label>
      {c.src && (
        <>
          <label>
            media start
            <NumberField value={c.mediaStart} onCommit={(v) => onEdit({ mediaStart: v })} />
          </label>
          <label>
            volume
            <VolumeField value={c.volume} onCommit={(v) => onEdit({ volume: v })} />
          </label>
          {c.muted && <p className="hint">This element has the muted attribute, it plays silent in the render too.</p>}
        </>
      )}
    </>
  );
}

function DraftForm({ draft, onChange, onSubmit, onCancel }: { draft: Draft; onChange(d: Draft): void; onSubmit(): void; onCancel(): void }) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  return (
    <>
      <h4>new animation</h4>
      <label>
        target
        <input value={draft.selector} placeholder="#id or .class" onChange={(e) => set({ selector: e.target.value })} />
      </label>
      <label>
        kind
        <select value={draft.method} onChange={(e) => set({ method: e.target.value as Draft["method"] })}>
          <option value="to">to (from where it is)</option>
          <option value="fromTo">fromTo</option>
          <option value="set">set (jump)</option>
        </select>
      </label>
      <label>
        property
        <input list="motion-props-new" value={draft.prop} onChange={(e) => set({ prop: e.target.value })} />
      </label>
      <datalist id="motion-props-new">
        {PROPS.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      {draft.method === "fromTo" && (
        <label>
          from
          <input value={draft.from} onChange={(e) => set({ from: e.target.value })} />
        </label>
      )}
      <label>
        {draft.method === "set" ? "value" : "to"}
        <input value={draft.to} onChange={(e) => set({ to: e.target.value })} />
      </label>
      <label>
        start
        <NumberField value={draft.start} onCommit={(v) => set({ start: Math.max(0, v) })} />
      </label>
      {draft.method !== "set" && (
        <>
          <label>
            duration
            <NumberField value={draft.duration} onCommit={(v) => set({ duration: Math.max(0.01, v) })} />
          </label>
          <label>
            ease
            <select value={draft.ease} onChange={(e) => set({ ease: e.target.value })}>
              {EASES.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
        </>
      )}
      <p className="hint">{draft.anchor ? `Goes in after the last tween on the same timeline, near line ${draft.anchor.line}.` : "No traced timeline in this page to put it in."}</p>
      <div className="motion-actions">
        <button onClick={onSubmit} disabled={!draft.anchor}>
          <Plus size={12} /> add
        </button>
        <button onClick={onCancel}>cancel</button>
      </div>
    </>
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

function VolumeField({ value, onCommit }: { value: number; onCommit(v: number): void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <span className="motion-volume">
      <input type="range" min={0} max={1} step={0.01} value={v} onChange={(e) => setV(Number(e.target.value))} onPointerUp={() => Math.abs(v - value) > 1e-3 && onCommit(v)} onKeyUp={() => Math.abs(v - value) > 1e-3 && onCommit(v)} />
      <small>{Math.round(v * 100)}%</small>
    </span>
  );
}

function PropField({ name, value, onCommit }: { name: string; value: Val; onCommit(v: string | number): void }) {
  const [v, setV] = useState(show(value));
  useEffect(() => setV(show(value)), [value]);
  const commit = () => {
    if (v === show(value)) return;
    onCommit(parseVal(v));
  };
  return (
    <label>
      {name}
      <input value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
    </label>
  );
}

function PropRow({ name, hot, cells }: { name: string; hot: boolean; cells: ({ value: Val; editable: boolean; onCommit(v: string | number): void } | null)[] }) {
  return (
    <>
      <span className={hot ? "is-hot" : ""}>{name}</span>
      {cells.map((c, i) => (c ? <Cell key={i} {...c} /> : <span key={i} />))}
    </>
  );
}

function Cell({ value, editable, onCommit }: { value: Val; editable: boolean; onCommit(v: string | number): void }) {
  const [v, setV] = useState(show(value));
  useEffect(() => setV(show(value)), [value]);
  if (!editable) return <input value={show(value)} disabled title="Comes from what was there before, not written in this call" />;
  return <input value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== show(value) && onCommit(parseVal(v))} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}
