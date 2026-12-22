import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, Box, ChevronDown, ChevronRight, Code2, Copy, Film, Globe, HardDrive, Image, Layers, Magnet, Music, Pause, Play, Plus, Repeat, Search, SkipBack, SkipForward, Sparkles, Square, StepBack, StepForward, Trash2, Type, Undo2, Volume2, VolumeX, X } from "lucide-react";
import type { Frame, OnlineSound, SoundCredit, SoundKind, SoundResults, SoundSetting, SoundStatus } from "./types";

// the studio's own motion editor for html frames. the page plays under guest/motion.js, its gsap
// tweens, clips and css animations sit on a timeline, and every drag or field writes back into the
// file (host/motion.cjs). built like a video editor: pick anything on the stage or in the timeline,
// the side panel says what it is and what can be done with it, edits on the stage become keyframes
// at the playhead

export interface Site {
  url: string;
  line: number;
  col: number;
}

type Val = string | number | boolean;
type Vars = Record<string, Val>;

interface Target {
  key: number;
  label: string;
  name: string;
  text: string;
  kind: string;
  selector: string;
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

export interface LanePoint {
  t: number;
  v: number;
  curve: number;
}

// same math as guest/motion.js and the render
function laneAt(pts: LanePoint[], at: number) {
  if (at <= pts[0].t) return pts[0].v;
  const last = pts[pts.length - 1];
  if (at >= last.t) return last.v;
  let i = 0;
  while (pts[i + 1].t <= at) i++;
  const a = pts[i];
  const b = pts[i + 1];
  const x = b.t - a.t <= 0 ? 1 : (at - a.t) / (b.t - a.t);
  return a.v + (b.v - a.v) * (a.curve ? Math.pow(x, Math.pow(2, 2 * a.curve)) : x);
}

export interface Clip {
  i: number;
  url: string;
  sub: number | null;
  id: string | null;
  key: number;
  label: string;
  name: string;
  kind: string;
  text: string;
  tag: string;
  start: number;
  local: number;
  duration: number;
  track: number;
  mediaStart: number;
  volume: number;
  // data-automation volume lane, seconds from data-start, values times volume
  lane: LanePoint[] | null;
  rate: number;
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

interface Sound {
  id: string;
  path: string;
  url: string;
  size: number;
  library: boolean;
}

interface Draft {
  selector: string;
  name: string;
  method: "to" | "fromTo" | "set";
  prop: string;
  from: string;
  to: string;
  start: number;
  duration: number;
  ease: string;
}

type Sel = { kind: "element"; el: Target } | { kind: "tween"; id: number; prop?: string; end?: boolean } | { kind: "clip"; id: string } | { kind: "css"; i: number } | null;
type Side = { kind: "inspect" } | { kind: "agent" } | { kind: "sounds"; replace: Clip | null } | { kind: "draft"; draft: Draft };
type DragMode = "move" | "start" | "end" | "slip" | "stretch";
type Drag = { kind: "tween" | "clip" | "css"; id: string; mode: DragMode; delta: number } | null;

type Row =
  | { kind: "head"; key: string; title: string; full: string; count: number; open: boolean; tone: string }
  | { kind: "clip"; key: string; clip: Clip }
  | { kind: "audio"; key: string; lane: number; clips: Clip[] }
  | { kind: "target"; key: string; el: Target; sel: string; count: number; tweens: Tween[]; props: string[]; open: boolean }
  | { kind: "prop"; key: string; prop: string; sel: string; tweens: Tween[] }
  | { kind: "css"; key: string; anim: CssAnim };

// names people use, with the gsap ease behind each
const EASES: [string, string][] = [
  ["none", "Linear"],
  ["power1.out", "Gentle out"],
  ["power2.out", "Ease out"],
  ["power2.in", "Ease in"],
  ["power2.inOut", "Ease in and out"],
  ["power3.out", "Strong out"],
  ["power3.in", "Strong in"],
  ["power3.inOut", "Strong in and out"],
  ["expo.out", "Snap out"],
  ["expo.inOut", "Snap in and out"],
  ["back.out(1.7)", "Overshoot"],
  ["back.out(2.4)", "Big overshoot"],
  ["back.in(1.7)", "Wind up"],
  ["elastic.out(1, 0.5)", "Elastic"],
  ["bounce.out", "Bounce"],
  ["sine.inOut", "Soft wave"],
];
const PROP_NAMES: Record<string, string> = { x: "Position X", y: "Position Y", xPercent: "Offset X %", yPercent: "Offset Y %", scale: "Size", scaleX: "Width scale", scaleY: "Height scale", rotation: "Rotation", opacity: "Opacity", autoAlpha: "Visibility", volume: "Volume", backgroundColor: "Fill color", color: "Text color", filter: "Filter", clipPath: "Clip path", width: "Width", height: "Height", skewX: "Skew X", skewY: "Skew Y", borderRadius: "Corner radius" };
const PROPS = ["opacity", "x", "y", "scale", "rotation", "xPercent", "yPercent", "scaleX", "scaleY", "width", "height", "backgroundColor", "color", "filter", "clipPath", "volume"];
const LIVE_PROPS = ["x", "y", "scale", "rotation", "opacity"];
const NAME_W = 230;
const PAD = 16;
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, "0")}`;
const siteKey = (s: Site | null) => (s ? `${s.url}:${s.line}:${s.col}` : "");
const clipId = (c: Clip) => `${c.url}#${c.i}`;
const show = (v: Val | null | undefined) => (v === null || v === undefined ? "" : typeof v === "number" ? String(Math.round(v * 1000) / 1000) : String(v));
const parseVal = (s: string): string | number => (s.trim() !== "" && Number.isFinite(Number(s)) ? Number(s) : s);
const fileOf = (u: string) => decodeURIComponent(u.replace(/[?#].*$/, "").split(/[\\/]/).pop() || u);
const propName = (p: string) => PROP_NAMES[p] ?? p;
const easeName = (e: Val | undefined) => EASES.find(([k]) => k === e)?.[1] ?? (e ? String(e) : "Default (ease out)");
const secs = (v: number) => `${(Math.round(v * 100) / 100).toFixed(2)} s`;
const kb = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1000)} kB`);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

// "intro: words on the beat" names the section intro, else the comment up to its first comma
function sectionName(full: string) {
  const colon = full.indexOf(":");
  if (colon > 0 && colon < 32) return full.slice(0, colon);
  const comma = full.indexOf(",");
  return comma > 0 && comma < 48 ? full.slice(0, comma) : full.slice(0, 48);
}

// what a tween does, in words: fade in, pop out, move up. read off the values at its two ends
function what(tw: Tween): { text: string; tone: string } {
  const has = (p: string) => tw.props.includes(p);
  const n = (p: string, i: 0 | 1) => Number(tw.values[p]?.[i]);
  const d = (p: string) => {
    if (!has(p)) return 0;
    const v = n(p, 1) - n(p, 0);
    return Number.isFinite(v) ? v : 0;
  };
  if (tw.method === "set" || tw.duration === 0) {
    if (has("opacity") || has("autoAlpha")) return n(has("opacity") ? "opacity" : "autoAlpha", 1) > 0 ? { text: "show", tone: "in" } : { text: "hide", tone: "out" };
    return { text: `jump ${tw.props.map(propName).join(", ").toLowerCase()}`, tone: "set" };
  }
  if (tw.repeat && tw.yoyo) return { text: has("rotation") ? "wiggle" : has("scale") ? "pulse" : "shake", tone: "loop" };
  if (has("volume")) return d("volume") < 0 ? { text: "sound down", tone: "out" } : { text: "sound up", tone: "in" };
  const op = d("opacity") || d("autoAlpha");
  const sc = d("scale");
  const moving = ["x", "y", "xPercent", "yPercent"].some(has);
  if (op > 0.3) return { text: sc > 0.05 ? "pop in" : moving ? "slide in" : "fade in", tone: "in" };
  if (op < -0.3) return { text: sc < -0.05 ? "pop out" : moving ? "slide out" : "fade out", tone: "out" };
  if (moving && Math.abs(sc) > 0.05) return { text: "move and zoom", tone: "move" };
  if (moving) {
    const dx = d("x") + d("xPercent");
    const dy = d("y") + d("yPercent");
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up";
    return { text: `move ${dir}`, tone: "move" };
  }
  if (sc) return { text: sc > 0 ? "grow" : "shrink", tone: "move" };
  if (has("rotation")) return { text: "rotate", tone: "move" };
  return { text: tw.props.map(propName).join(", ").toLowerCase() || tw.method, tone: "other" };
}

// the eases drawn as curves, close enough to gsap's to tell them apart
function easeFn(name: string): (x: number) => number {
  const m = /^(\w+)(?:\.(in|out|inOut))?(?:\(([^)]*)\))?$/.exec(name.trim());
  if (!m || m[1] === "none" || m[1] === "linear") return (x) => x;
  const [, kind, dir = "out", arg] = m;
  const a = arg ? arg.split(",").map(Number) : [];
  let base: (x: number) => number;
  if (kind.startsWith("power") || kind === "quad" || kind === "cubic" || kind === "quart") {
    const p = kind === "quad" ? 2 : kind === "cubic" ? 3 : kind === "quart" ? 4 : Number(kind.slice(5) || 1) + 1;
    base = (x) => Math.pow(x, p);
  } else if (kind === "expo") base = (x) => (x === 0 ? 0 : Math.pow(2, 10 * (x - 1)));
  else if (kind === "sine") base = (x) => 1 - Math.cos((x * Math.PI) / 2);
  else if (kind === "circ") base = (x) => 1 - Math.sqrt(1 - x * x);
  else if (kind === "back") {
    const s = a[0] ?? 1.70158;
    base = (x) => x * x * ((s + 1) * x - s);
  } else if (kind === "elastic") base = (x) => (x === 0 || x === 1 ? x : -Math.pow(2, 10 * (x - 1)) * Math.sin(((x - 1.075) * (2 * Math.PI)) / 0.3));
  else if (kind === "bounce") {
    const out = (x: number) => (x < 1 / 2.75 ? 7.5625 * x * x : x < 2 / 2.75 ? 7.5625 * (x -= 1.5 / 2.75) * x + 0.75 : x < 2.5 / 2.75 ? 7.5625 * (x -= 2.25 / 2.75) * x + 0.9375 : 7.5625 * (x -= 2.625 / 2.75) * x + 0.984375);
    base = (x) => 1 - out(1 - x);
  } else base = (x) => x;
  if (dir === "in") return base;
  if (dir === "out") return (x) => 1 - base(1 - x);
  return (x) => (x < 0.5 ? base(x * 2) / 2 : 1 - base((1 - x) * 2) / 2);
}

function Curve({ ease, w = 40, h = 26 }: { ease: string; w?: number; h?: number }) {
  const f = easeFn(ease);
  const pts = Array.from({ length: 33 }, (_, i) => {
    const x = i / 32;
    return `${(x * (w - 4) + 2).toFixed(1)},${(h - 5 - f(x) * (h - 10)).toFixed(1)}`;
  }).join(" ");
  return (
    <svg width={w} height={h} className="mx-curve">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function KindIcon({ kind, size = 13 }: { kind: string; size?: number }) {
  if (kind === "text") return <Type size={size} />;
  if (kind === "image") return <Image size={size} />;
  if (kind === "video") return <Film size={size} />;
  if (kind === "audio") return <Music size={size} />;
  if (kind === "group" || kind === "composition") return <Layers size={size} />;
  if (kind === "shape") return <Square size={size} />;
  return <Box size={size} />;
}

// whole file peaks per media url, decoded once in the page and kept for the session
const PEAKS = new Map<string, { rate: number; data: Float32Array; length: number } | null>();
type Levels = { rate: number; data: Float32Array; length: number };

// the same 10 ms levels for a sound that is not in the page yet, studio://sound is fetchable here
const LEVELS = new Map<string, Promise<Levels | null>>();
function levelsOf(url: string) {
  let p = LEVELS.get(url);
  if (!p) {
    p = (async () => {
      try {
        const audio = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await (await fetch(url)).arrayBuffer());
        const rate = 100;
        const step = Math.max(1, Math.floor(audio.sampleRate / rate));
        const data = new Float32Array(Math.ceil(audio.length / step));
        for (let ch = 0; ch < audio.numberOfChannels; ch++) {
          const s = audio.getChannelData(ch);
          for (let i = 0; i < data.length; i++) {
            let m = data[i];
            for (let j = i * step, end = Math.min(s.length, (i + 1) * step); j < end; j += 4) m = Math.max(m, Math.abs(s[j]));
            data[i] = m;
          }
        }
        return { rate, data, length: audio.duration };
      } catch {
        return null;
      }
    })();
    LEVELS.set(url, p);
  }
  return p;
}

// seconds into the file where the hit is: the biggest jump in level inside the window. a whoosh has
// no jump worth the name, its loudest point stands in
function hitOf(lv: Levels, from = 0, to = lv.length) {
  const a = Math.max(0, Math.floor(from * lv.rate));
  const b = Math.min(lv.data.length, Math.ceil(to * lv.rate));
  let peak = 0;
  let peakAt = a;
  for (let i = a; i < b; i++)
    if (lv.data[i] > peak) {
      peak = lv.data[i];
      peakAt = i;
    }
  if (peak < 0.003) return null;
  let jump = 0;
  let jumpAt = a;
  for (let i = a; i < b; i++) {
    let before = 0;
    for (let j = Math.max(0, i - 3); j < i; j++) before = Math.max(before, lv.data[j]);
    if (lv.data[i] - before > jump) {
      jump = lv.data[i] - before;
      jumpAt = i;
    }
  }
  return (jump >= peak * 0.35 ? jumpAt : peakAt) / lv.rate;
}
// alignment is for one-shots, a music bed has no single hit
const ONE_SHOT = 15;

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

export default function Motion({ frame, sound, onSound, onClose, onNote, agent }: { frame: Frame; sound: SoundSetting; onSound(next: Partial<SoundSetting>): void; onClose(): void; onNote(t: string): void; agent?: (c: MotionContext | null, clear: () => void) => React.ReactNode }) {
  const file = frame.file!;
  const renders = file.renders ?? [];
  const [info, setInfo] = useState<Info | null>(null);
  const [loading, setLoading] = useState(true);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [sel, setSel] = useState<Sel>(null);
  const [side, setSide] = useState<Side>({ kind: "inspect" });
  const [drag, setDrag] = useState<Drag>(null);
  const [status, setStatus] = useState("");
  const [rev, setRev] = useState(0);
  const [pps, setPps] = useState(0);
  const [snapOn, setSnapOn] = useState(true);
  const [src, setSrc] = useState<{ file: string; line: number; text: string } | null>(null);
  const [sections, setSections] = useState<Record<string, { line: number; title: string }[]>>({});
  const [closed, setClosed] = useState<Set<string>>(() => new Set(["css"]));
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [hover, setHover] = useState<number[]>([]);
  // the studio's one sound setting, the switch and slider here change it for everything
  const { on: audible, volume } = sound;
  const [vol, setVol] = useState(volume);
  useEffect(() => setVol(volume), [volume]);
  const [peaksVer, setPeaksVer] = useState(0);
  const [undoStack, setUndoStack] = useState<number[]>([]);
  const [render, setRender] = useState<string>("");
  const [view, setView] = useState({ left: 0, width: 1 });
  const frameRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const tlRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [stage, setStage] = useState({ w: 800, h: 450 });
  const keepT = useRef(0);
  const infoRef = useRef<Info | null>(null);
  const tRef = useRef(0);
  const probes = useRef(new Map<number, (v: unknown) => void>());
  const ownWrite = useRef(0);
  const selectClip = useRef<string | null>(null);
  // the x on the context chip drops it until something else is selected
  const [ctxOff, setCtxOff] = useState<string | null>(null);
  infoRef.current = info;
  tRef.current = t;

  const send = (msg: Record<string, unknown>) => frameRef.current?.contentWindow?.postMessage({ studioMotion: true, ...msg }, "*");
  const probe = <T,>(key: number, props: string[] | string) =>
    new Promise<T | null>((res) => {
      const id = Math.random();
      probes.current.set(id, res as (v: unknown) => void);
      send({ type: "probe", id, key, ...(Array.isArray(props) ? { props } : { prop: props }) });
      setTimeout(() => probes.current.delete(id) && res(null), 1000);
    });

  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow || !e.data?.studioMotion) return;
      const m = e.data;
      if (m.type === "ready") {
        setInfo(m);
        // keys are handed out again on every load, the selected element is found by its selector
        const before = infoRef.current;
        const added = selectClip.current && (m.clips as Clip[]).find((c) => c.id === selectClip.current);
        selectClip.current = null;
        setSel((cur) => {
          if (added) return { kind: "clip", id: clipId(added) };
          // tweens are numbered in the order the page makes them and clips by position, so an added
          // line shifts them. find the same one again by what it is
          if (cur?.kind === "tween" && before) {
            const old = before.tweens.find((x) => x.id === cur.id);
            if (!old) return null;
            const same = (m.tweens as Tween[]).filter((x) => x.sel === old.sel && x.method === old.method && x.site?.url === old.site?.url && x.props.join() === old.props.join());
            const hit = same.sort((a, b) => Math.abs(a.start - old.start) - Math.abs(b.start - old.start))[0];
            return hit ? { ...cur, id: hit.id } : null;
          }
          if (cur?.kind === "clip" && before) {
            const old = before.clips.find((x) => clipId(x) === cur.id);
            const hit = old && (m.clips as Clip[]).find((x) => x.url === old.url && (old.id ? x.id === old.id : x.i === old.i));
            return hit ? { kind: "clip", id: clipId(hit) } : null;
          }
          if (cur?.kind !== "element") return cur;
          const all = [...(m.tweens as Tween[]).flatMap((tw) => tw.targets), ...(m.clips as Clip[]).map((c) => ({ key: c.key, selector: c.id ? `#${c.id}` : "", name: c.name, label: c.label, text: c.text, kind: c.kind }))];
          const hit = all.find((x) => x.selector === cur.el.selector);
          return hit ? { kind: "element", el: hit } : null;
        });
        setLoading(false);
        send({ type: "sound", on: audible, volume });
        send({ type: "loop", on: loop });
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
        if (m.data) PEAKS.set(m.src, { rate: m.rate, data: m.data, length: m.length });
        setPeaksVer((v) => v + 1);
      } else if (m.type === "probe") {
        probes.current.get(m.id)?.(m.value);
        probes.current.delete(m.id);
      } else if (m.type === "note") onNote(m.text);
      else if (m.type === "pick") pick(m.chain as Target[], Boolean(m.drag));
      else if (m.type === "dragging") setStatus(`Moving to x ${m.x}, y ${m.y}. let go to set a keyframe at ${secs(tRef.current)}`);
      else if (m.type === "moved") {
        setStatus("");
        const el = findTarget(m.key) ?? { key: m.key, selector: m.selector, name: m.selector, label: m.selector, text: "", kind: "group" };
        void setKeys(el, { x: m.x, y: m.y }, { x: m.from?.x ?? 0, y: m.from?.y ?? 0 });
      }
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  });

  useEffect(() => send({ type: "sound", on: audible, volume: vol }), [audible, vol]);
  useEffect(() => send({ type: "loop", on: loop }), [loop]);

  // an agent or another editor changed the file: show it, keep the playhead. our own writes reload
  // already and bump the mtime too
  const mtime = frame.file?.mtime;
  const firstMtime = useRef(mtime);
  useEffect(() => {
    if (mtime === firstMtime.current) return;
    firstMtime.current = mtime;
    if (Date.now() - ownWrite.current < 2500) return;
    keepT.current = tRef.current;
    setLoading(true);
    setRev((r) => r + 1);
    onNote("the file changed on disk, reloaded");
  }, [mtime]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const duration = info?.duration ?? 5;
  const fps = info?.fps || 30;
  const laneWidth = () => Math.max(200, (tlRef.current?.clientWidth ?? 900) - NAME_W - PAD * 2);
  const fitPps = () => Math.max(10, laneWidth() / Math.max(1, duration));
  useEffect(() => {
    if (info && !pps) setPps(fitPps());
  }, [info]);
  const scale = pps || 100;
  const [cw, ch] = info?.size ?? [frame.w, frame.h];
  const split = Boolean(render);
  const fit = Math.min((split ? stage.w / 2 - 18 : stage.w - 24) / cw, (stage.h - 24) / ch) || 0.5;

  const tween = sel?.kind === "tween" ? info?.tweens.find((x) => x.id === sel.id) ?? null : null;
  const clip = sel?.kind === "clip" ? info?.clips.find((x) => clipId(x) === sel.id) ?? null : null;
  const anim = sel?.kind === "css" ? info?.css.find((x) => x.i === sel.i) ?? null : null;
  const element = sel?.kind === "element" ? sel.el : null;
  const shared = tween?.site ? info!.tweens.filter((x) => siteKey(x.site) === siteKey(tween.site)).length : 0;

  function findTarget(key: number): Target | null {
    for (const tw of infoRef.current?.tweens ?? []) for (const x of tw.targets) if (x.key === key) return x;
    return null;
  }
  const tweensOf = (key: number) => (info?.tweens ?? []).filter((tw) => tw.targets.some((x) => x.key === key));

  useEffect(() => {
    setSrc(null);
    if (!tween?.site) return;
    window.studio.motion("source", { site: tween.site }).then(setSrc, () => setSrc(null));
  }, [tween?.id, rev]);

  // the stage outlines the selection, and whatever the mouse is over in the timeline
  const selKeys = tween ? tween.targets.map((x) => x.key) : clip ? [clip.key] : anim ? [anim.target.key] : element ? [element.key] : [];
  useEffect(() => send({ type: "highlight", sel: selKeys, hover, scale: fit }), [selKeys.join(","), hover.join(","), fit, info]);

  // the render plays in step with the page next to it
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (playing) {
      if (Math.abs(v.currentTime - t) > 0.2) v.currentTime = t;
      if (v.paused) void v.play().catch(() => {});
    } else {
      if (!v.paused) v.pause();
      if (Math.abs(v.currentTime - t) > 0.02) v.currentTime = t;
    }
  }, [t, playing, render]);

  const sectionOf = (tw: Tween) => {
    if (!tw.site) return { key: "untraced", full: "made somewhere the studio can't trace to a line" };
    const list = sections[tw.site.url] ?? [];
    let hit: { line: number; title: string } | null = null;
    for (const s of list) if (s.line <= tw.site.line && (!hit || s.line > hit.line)) hit = s;
    const sub = tw.sub !== null ? `${info?.subs[tw.sub]?.id ?? "sub"} / ` : "";
    if (!hit) return { key: `${tw.site.url}:0`, full: `${sub}animation` };
    return { key: `${tw.site.url}:${hit.line}`, full: sub + hit.title };
  };
  const groupOf = (tw: Tween) => tw.sel || tw.targets.map((x) => x.label).join(", ") || "target";

  const rows = useMemo(() => {
    const out: Row[] = [];
    if (!info) return out;
    const bySection = new Map<string, { full: string; tweens: Tween[] }>();
    for (const tw of info.tweens) {
      const s = sectionOf(tw);
      if (!bySection.has(s.key)) bySection.set(s.key, { full: s.full, tweens: [] });
      bySection.get(s.key)!.tweens.push(tw);
    }
    const ordered = [...bySection.entries()].sort((a, b) => (a[0] === "untraced" ? 1 : b[0] === "untraced" ? -1 : a[1].tweens[0].start - b[1].tweens[0].start));
    for (const [k, s] of ordered) {
      out.push({ kind: "head", key: k, title: sectionName(s.full), full: s.full, count: s.tweens.length, open: !closed.has(k), tone: "anim" });
      if (closed.has(k)) continue;
      const groups = new Map<string, Tween[]>();
      for (const tw of s.tweens) groups.set(groupOf(tw), [...(groups.get(groupOf(tw)) || []), tw]);
      for (const [g, list] of groups) {
        const key = `${k}|${g}`;
        const props = [...new Set(list.flatMap((tw) => tw.props))];
        const first = list[0].targets[0] ?? { key: -1, label: g, name: g, text: "", kind: "group", selector: g };
        const count = Math.max(...list.map((tw) => tw.count));
        out.push({ kind: "target", key, el: first, sel: g, count, tweens: list, props, open: open.has(key) });
        if (open.has(key)) for (const p of props) out.push({ kind: "prop", key: `${key}|${p}`, prop: p, sel: g, tweens: list.filter((tw) => tw.props.includes(p)) });
      }
    }
    const visual = info.clips.filter((c) => c.tag !== "audio").sort((a, b) => a.track - b.track || a.start - b.start);
    const audio = info.clips.filter((c) => c.tag === "audio");
    if (visual.length) {
      const k = "clips";
      out.push({ kind: "head", key: k, title: "scenes and layers", full: "elements with data-start: each is only visible inside its bar", count: visual.length, open: !closed.has(k), tone: "clip" });
      if (!closed.has(k)) for (const c of visual) out.push({ kind: "clip", key: `c${clipId(c)}`, clip: c });
    }
    if (audio.length) {
      const k = "audio";
      out.push({ kind: "head", key: k, title: "sound", full: "drag to move, edges to trim, alt drag to slip, shift on the right edge to stretch", count: audio.length, open: !closed.has(k), tone: "audio" });
      if (!closed.has(k)) pack(audio).forEach((l, lane) => out.push({ kind: "audio", key: `a${lane}`, lane, clips: l }));
    }
    if (info.css.length) {
      const k = "css";
      out.push({ kind: "head", key: k, title: "css animations", full: "@keyframes from the page's styles", count: info.css.length, open: !closed.has(k), tone: "css" });
      if (!closed.has(k)) for (const a of info.css) out.push({ kind: "css", key: `s${a.i}`, anim: a });
    }
    return out;
  }, [info, sections, closed, open]);

  const toggle = (set: Set<string>, key: string, update: (s: Set<string>) => void, force?: boolean) => {
    const n = new Set(set);
    const on = force ?? !n.has(key);
    if (on) n.add(key);
    else n.delete(key);
    update(n);
  };

  // a click on the stage takes the first animated element from the pointer up, else a layer, else
  // what is under it. the runtime already picked the same one for a drag
  function pick(chain: Target[], dragged: boolean) {
    const i = infoRef.current;
    if (!i || !chain.length) return;
    const el = dragged ? chain[0] : chain.find((x) => i.tweens.some((tw) => tw.targets.some((y) => y.key === x.key))) ?? chain.find((x) => i.clips.some((c) => c.key === x.key && c.tag !== "audio")) ?? chain[0];
    setSide((s) => (s.kind === "agent" ? s : { kind: "inspect" }));
    setSel({ kind: "element", el });
  }

  const reveal = (key: string) => requestAnimationFrame(() => document.querySelector(`[data-row="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest" }));
  useEffect(() => {
    if (!info) return;
    const tw = tween ?? (element ? tweensOf(element.key)[0] : null);
    if (!tw) return;
    const s = sectionOf(tw);
    if (closed.has(s.key)) toggle(closed, s.key, setClosed, false);
    reveal(`${s.key}|${groupOf(tw)}`);
  }, [tween?.id, element?.key]);

  // every user action is one undo step, however many writes it took
  type Write = (op: string, args: unknown) => Promise<unknown>;
  const act = async (fn: (write: Write) => Promise<unknown>) => {
    let n = 0;
    const write: Write = async (op, args) => {
      const out = await (window.studio.motion as unknown as Write)(op, args);
      n++;
      ownWrite.current = Date.now();
      return out;
    };
    let ok = true;
    try {
      await fn(write);
    } catch (e) {
      ok = false;
      onNote(errText(e));
    }
    if (n) {
      setUndoStack((u) => [...u, n]);
      keepT.current = tRef.current;
      setLoading(true);
      setRev((r) => r + 1);
    }
    return ok;
  };

  const editTween = (tw: Tween, change: Record<string, unknown>) => {
    if (!tw.site) return onNote("this animation was made somewhere the studio can't trace back to a line");
    void act((w) => w("tween", { site: tw.site!, change }));
  };
  const editClip = (c: Clip, change: Record<string, number | string>) => void act((w) => w("clip", { url: c.url, clip: { id: c.id, i: c.i }, change }));
  // volume tweens on one clip. they show as their own animation row, and the render ignores them
  // inside a nested composition, so a fade belongs in the clip's lane
  const volumeTweens = (c: Clip) => (infoRef.current?.tweens ?? []).filter((tw) => tw.site && tw.count === 1 && tw.props.length === 1 && tw.props[0] === "volume" && tw.targets[0]?.key === c.key);
  // bottom up, a removed line would move the sites below it
  const dropVolumeTweens = async (w: Write, c: Clip) => {
    for (const tw of volumeTweens(c).sort((a, b) => b.site!.line - a.site!.line || b.site!.col - a.site!.col)) await w("remove", { site: tw.site! });
  };
  const clearFade = (c: Clip) =>
    void act(async (w) => {
      await dropVolumeTweens(w, c);
      if (c.lane) await w("clip", { url: c.url, clip: { id: c.id, i: c.i }, change: { automation: "" } });
    });
  const editCss = (a: CssAnim, change: { delay?: number; duration?: number }) => {
    if (!a.editable) return onNote("only css animations from @keyframes can be written back");
    void act((w) => w("css", { url: info!.url, name: a.name, change }));
  };
  const removeTween = async (tw: Tween) => {
    if (!tw.site) return;
    if (await act((w) => w("remove", { site: tw.site! }))) setSel(null);
  };
  const removeClip = async (c: Clip) => {
    if (await act((w) => w("removeClip", { url: c.url, clip: { id: c.id, i: c.i } }))) setSel(null);
  };

  const anchorFor = (selector: string): Site | null => {
    const traced = (infoRef.current?.tweens ?? []).filter((x) => x.site && !x.global && !x.site.url.includes("?inline="));
    const same = traced.filter((x) => x.sel === selector);
    const list = same.length ? same : traced.filter((x) => x.sub === null);
    return (list.length ? list : traced).reduce<Site | null>((a, x) => (!a || x.site!.line > a.line ? x.site : a), null);
  };
  const noTimeline = "this page has no traced gsap timeline to add to. ask the agent to set one up (one paused timeline in window.__timelines)";

  // a keyframe at the playhead for each prop: an existing keyframe there changes, else a new tween
  // runs from the last keyframe before it (at most 0.6 s) and lands on the value at the playhead
  const setKeys = async (el: Target, values: Record<string, number | string>, before: Record<string, number | string>) => {
    const i = infoRef.current;
    if (!i) return;
    const at = tRef.current;
    const frameS = 1 / fps;
    const list = i.tweens.filter((tw) => tw.site && tw.targets.some((x) => x.key === el.key));
    const fresh: Vars = {};
    let lead = 0.6;
    await act(async (w) => {
      for (const [p, v] of Object.entries(values)) {
        const withP = list.filter((tw) => tw.props.includes(p));
        const endHit = withP.find((tw) => Math.abs(tw.start + tw.duration - at) <= frameS && tw.method !== "from");
        if (endHit) {
          const old = endHit.vars[p];
          await w("tween", { site: endHit.site!, change: { prop: { key: p, value: v, old: typeof old === "number" ? old : undefined } } });
          continue;
        }
        const startHit = withP.find((tw) => Math.abs(tw.start - at) <= frameS && (tw.method === "fromTo" || tw.method === "from"));
        if (startHit) {
          const old = startHit.method === "fromTo" ? startHit.from?.[p] : startHit.vars[p];
          await w("tween", { site: startHit.site!, change: { prop: { key: p, value: v, old: typeof old === "number" ? old : undefined, from: startHit.method === "fromTo" } } });
          continue;
        }
        const prevEnd = withP.map((tw) => tw.start + tw.duration).filter((e) => e <= at + 1e-6).reduce((m, e) => Math.max(m, e), -1);
        if (prevEnd >= 0) lead = Math.min(lead, at - prevEnd);
        fresh[p] = v;
      }
      if (!Object.keys(fresh).length) return;
      const anchor = anchorFor(el.selector);
      if (!anchor) throw new Error(noTimeline);
      if (lead < frameS || at < frameS) await w("add", { anchor, selector: el.selector, method: "set", vars: fresh, position: r3(at) });
      else {
        const d = r3(Math.min(lead, at));
        const from = Object.fromEntries(Object.keys(fresh).map((k) => [k, before[k] ?? 0]));
        await w("add", { anchor, selector: el.selector, method: "fromTo", from, vars: { ...fresh, duration: d, ease: "power2.inOut" }, position: r3(at - d) });
      }
    });
  };

  const addAnimation = async (selector: string, method: "to" | "fromTo" | "set", vars: Vars, from: Vars | undefined, position: number) => {
    const anchor = anchorFor(selector);
    if (!anchor) return onNote(noTimeline);
    await act((w) => w("add", { anchor, selector, method, vars, from, position: Math.max(0, r3(position)) }));
  };

  // ready made moves at the playhead, starting from where the element is now
  const preset = async (el: Target, name: string) => {
    const now = (await probe<Record<string, number>>(el.key, LIVE_PROPS)) ?? {};
    const x = Number(now.x) || 0;
    const y = Number(now.y) || 0;
    const s = Number(now.scale) || 1;
    const o = Number(now.opacity);
    const op = Number.isFinite(o) && o > 0 ? o : 1;
    const at = tRef.current;
    const add = (method: "to" | "fromTo" | "set", vars: Vars, from?: Vars) => addAnimation(el.selector, method, vars, from, at);
    const P: Record<string, () => Promise<void>> = {
      "fade in": () => add("fromTo", { opacity: op, duration: 0.4, ease: "power2.out" }, { opacity: 0 }),
      "fade out": () => add("to", { opacity: 0, duration: 0.4, ease: "power2.in" }),
      "pop in": () => add("fromTo", { scale: s, opacity: op, duration: 0.35, ease: "back.out(2)" }, { scale: r3(s * 0.6), opacity: 0 }),
      "pop out": () => add("to", { scale: r3(s * 0.6), opacity: 0, duration: 0.25, ease: "power2.in" }),
      "slide in from left": () => add("fromTo", { x, opacity: op, duration: 0.5, ease: "power3.out" }, { x: x - 120, opacity: 0 }),
      "slide in from right": () => add("fromTo", { x, opacity: op, duration: 0.5, ease: "power3.out" }, { x: x + 120, opacity: 0 }),
      "slide in from below": () => add("fromTo", { y, opacity: op, duration: 0.5, ease: "power3.out" }, { y: y + 80, opacity: 0 }),
      "slide in from above": () => add("fromTo", { y, opacity: op, duration: 0.5, ease: "power3.out" }, { y: y - 80, opacity: 0 }),
      "slide out up": () => add("to", { y: y - 60, opacity: 0, duration: 0.35, ease: "power2.in" }),
      "slide out down": () => add("to", { y: y + 60, opacity: 0, duration: 0.35, ease: "power2.in" }),
      pulse: () => add("to", { scale: r3(s * 1.08), duration: 0.2, yoyo: true, repeat: 1, ease: "sine.inOut" }),
      wiggle: () => add("to", { rotation: 3, duration: 0.06, yoyo: true, repeat: 5, ease: "sine.inOut" }),
      hide: () => add("set", { opacity: 0 }),
      show: () => add("set", { opacity: 1 }),
    };
    await P[name]?.();
  };

  const undo = async () => {
    const n = undoStack[undoStack.length - 1];
    if (!n) return;
    keepT.current = tRef.current;
    for (let k = 0; k < n; k++) await window.studio.motion("undo", { url: file.url }).catch((e) => onNote(errText(e)));
    ownWrite.current = Date.now();
    setUndoStack((u) => u.slice(0, -1));
    setLoading(true);
    setRev((r) => r + 1);
  };

  const togglePlay = () => send({ type: playing ? "pause" : "play" });
  const seek = (to: number) => send({ type: "seek", t: Math.max(0, Math.min(duration, to)) });

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, select, .mx-agent, [contenteditable]")) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "Escape") {
        if (side.kind !== "inspect" && side.kind !== "agent") setSide({ kind: "inspect" });
        else if (sel) setSel(null);
        else onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        void undo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && (tween || clip)) {
        e.preventDefault();
        if (tween) void removeTween(tween);
        else if (clip && clip.src) void removeClip(clip);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) / fps;
        seek(t + (e.key === "ArrowLeft" ? -step : step));
      } else if (e.key === "Home") seek(0);
      else if (e.key === "End") seek(duration);
      else if (e.key === "l" || e.key === "L") setLoop((v) => !v);
    };
    addEventListener("keydown", key, true);
    return () => removeEventListener("keydown", key, true);
  });

  // timeline navigation: wheel scrolls rows, shift wheel (or a sideways trackpad) scrolls time,
  // ctrl or alt wheel zooms around the pointer, dragging empty space or the middle button pans
  const onScroll = () => {
    const el = tlRef.current;
    if (!el) return;
    setView({ left: el.scrollLeft, width: el.clientWidth - NAME_W });
  };
  useEffect(onScroll, [scale, info]);
  const zoomAt = (factor: number, clientX?: number) => {
    const el = tlRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const px = clientX !== undefined ? clientX - r.left - NAME_W : (el.clientWidth - NAME_W) / 2;
    const timeAt = (el.scrollLeft + px - PAD) / scale;
    const next = Math.max(10, Math.min(1200, scale * factor));
    setPps(next);
    requestAnimationFrame(() => {
      el.scrollLeft = timeAt * next + PAD - px;
      onScroll();
    });
  };
  useEffect(() => {
    const el = tlRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.altKey) {
        e.preventDefault();
        zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX);
      } else if (e.shiftKey && !e.deltaX) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      } else if ((e.target as HTMLElement).closest?.(".mt-ruler-row")) {
        e.preventDefault();
        el.scrollLeft += e.deltaY + e.deltaX;
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });

  // the playhead stays in view while playing
  useEffect(() => {
    const el = tlRef.current;
    if (!el || !playing) return;
    const px = PAD + t * scale;
    const w = el.clientWidth - NAME_W;
    if (px < el.scrollLeft || px > el.scrollLeft + w - 40) el.scrollLeft = Math.max(0, px - w * 0.2);
  }, [t, playing]);

  const toTime = (clientX: number) => {
    const el = tlRef.current!;
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(duration, (clientX - r.left + el.scrollLeft - NAME_W - PAD) / scale));
  };

  const follow = (e: React.PointerEvent, move: (ev: PointerEvent) => void, up?: (ev: PointerEvent) => void) => {
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}
    const done = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", done);
      el.removeEventListener("pointercancel", done);
      up?.(ev);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", done);
    el.addEventListener("pointercancel", done);
  };

  const scrub = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    seek(toTime(e.clientX));
    follow(e, (ev) => seek(toTime(ev.clientX)));
  };

  // empty space: a click deselects and moves the playhead there, a drag pans
  const pan = (e: React.PointerEvent) => {
    const el = tlRef.current!;
    if (!(e.button === 1 || (e.button === 0 && e.target === e.currentTarget))) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const y0 = e.clientY;
    const l0 = el.scrollLeft;
    const t0 = el.scrollTop;
    let moved = false;
    follow(
      e,
      (ev) => {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 3) moved = true;
        if (!moved) return;
        el.scrollLeft = l0 - (ev.clientX - x0);
        el.scrollTop = t0 - (ev.clientY - y0);
        onScroll();
      },
      (ev) => {
        if (!moved && e.button === 0) {
          setSel(null);
          seek(toTime(ev.clientX));
        }
      },
    );
  };

  // edges snap to the playhead, to 0, then to whole frames
  const snap = (edge: number, raw: number) => {
    const at = edge + raw;
    if (!snapOn) return raw;
    if (Math.abs(at - t) * scale < 8) return t - edge;
    if (Math.abs(at) * scale < 8) return -edge;
    return Math.round(at * fps) / fps - edge;
  };

  const startDrag = (e: React.PointerEvent, kind: "tween" | "clip" | "css", id: string, mode: DragMode, base: { start: number; duration: number }, select: Sel, commit: (delta: number, mode: DragMode) => void, limit?: { min?: number; max?: number }, describeDrag?: (d: number, mode: DragMode) => string) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    setSide((s) => (s.kind === "agent" ? s : { kind: "inspect" }));
    setSel(select);
    const x0 = e.clientX;
    let delta = 0;
    follow(
      e,
      (ev) => {
        const raw = (ev.clientX - x0) / scale;
        delta = mode === "slip" ? raw : snap(mode === "end" || mode === "stretch" ? base.start + base.duration : base.start, raw);
        if (mode === "start") delta = Math.min(delta, base.duration - 1 / fps);
        if (mode === "end" || mode === "stretch") delta = Math.max(delta, 1 / fps - base.duration);
        if (limit?.min !== undefined) delta = Math.max(delta, limit.min);
        if (limit?.max !== undefined) delta = Math.min(delta, limit.max);
        setDrag({ kind, id, mode, delta });
        setStatus(describeDrag ? describeDrag(delta, mode) : "");
      },
      () => {
        setDrag(null);
        setStatus("");
        if (Math.abs(delta) > 1e-4) commit(delta, mode);
      },
    );
  };

  const span = (kind: "tween" | "clip" | "css", id: string, start: number, dur: number) => {
    if (drag && drag.kind === kind && drag.id === id) {
      if (drag.mode === "move") return { start: start + drag.delta, dur };
      if (drag.mode === "end" || drag.mode === "stretch") return { start, dur: Math.max(0, dur + drag.delta) };
      if (drag.mode === "start") return { start: start + drag.delta, dur: Math.max(0, dur - drag.delta) };
    }
    return { start, dur };
  };
  const x = (time: number) => PAD + time * scale;

  const tweenCommit = (tw: Tween) => (d: number, mode: DragMode) => {
    if (mode === "move") editTween(tw, { start: d });
    else if (mode === "end") editTween(tw, { duration: { from: tw.duration, to: tw.duration + d } });
    else editTween(tw, { start: d, duration: { from: tw.duration, to: tw.duration - d } });
  };
  const mediaLength = (c: Clip) => (c.src ? PEAKS.get(c.src)?.length ?? null : null);
  const stretchRate = (c: Clip, dur: number) => r3(Math.max(0.1, Math.min(5, (c.rate * c.duration) / Math.max(0.01, dur))));
  const clipCommit = (c: Clip) => (d: number, mode: DragMode) => {
    if (mode === "move") editClip(c, { start: r3(c.local + d) });
    else if (mode === "end") editClip(c, { duration: r3(c.duration + d) });
    else if (mode === "slip") editClip(c, { mediaStart: r3(Math.max(0, c.mediaStart - d * c.rate)) });
    else if (mode === "stretch") editClip(c, { duration: r3(c.duration + d), rate: stretchRate(c, c.duration + d) });
    // trimming the head of media keeps the same sound under the playhead
    else editClip(c, { start: r3(c.local + d), duration: r3(c.duration - d), ...(c.src ? { mediaStart: r3(Math.max(0, c.mediaStart + d * c.rate)) } : {}) });
  };
  const clipLimits = (c: Clip, mode: DragMode) => {
    const len = mediaLength(c);
    if (!len || !c.src) return undefined;
    if (mode === "end") return { max: (len - c.mediaStart) / c.rate - c.duration };
    if (mode === "start") return { min: -c.mediaStart / c.rate };
    return undefined;
  };
  const clipDragText = (c: Clip) => (d: number, mode: DragMode) => {
    if (mode === "slip") return `Slip: the sound starts ${secs(Math.max(0, c.mediaStart - d * c.rate))} into the file`;
    if (mode === "stretch") return `Stretch to ${secs(c.duration + d)}, speed ${stretchRate(c, c.duration + d).toFixed(2)}x`;
    if (mode === "end") return `Length ${secs(c.duration + d)}`;
    if (mode === "start") return `Starts at ${secs(c.start + d)}, length ${secs(c.duration - d)}`;
    return `Starts at ${secs(c.start + d)}`;
  };
  const cssLength = (a: CssAnim) => a.duration * (Number.isFinite(a.iterations) ? a.iterations : Math.max(1, Math.ceil((duration - a.delay) / Math.max(a.duration, 0.01))));
  const cssCommit = (a: CssAnim) => (d: number, mode: DragMode) => {
    const n = Number.isFinite(a.iterations) && a.iterations > 0 ? a.iterations : 1;
    if (mode === "move") editCss(a, { delay: a.delay + d });
    else if (mode === "end") editCss(a, { duration: Math.max(0.01, a.duration + d / n) });
    else editCss(a, { delay: a.delay + d, duration: Math.max(0.01, a.duration - d / n) });
  };

  const ticks = useMemo(() => {
    const step = [1 / fps, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30].find((s) => s * scale >= 70) ?? 30;
    const out: number[] = [];
    for (let v = 0; v <= duration + 1e-6; v += step) out.push(r3(v));
    return { step, list: out };
  }, [scale, duration, fps]);

  // tweens that overlap, or whose name would run into the next one, get their own sub-lane, so a
  // row never stacks bars on top of each other
  const LANE = 26;
  const lanesOf = (list: Tween[]) => {
    const lane = new Map<number, number>();
    const ends: number[] = [];
    for (const tw of [...list].sort((a, b) => a.start - b.start)) {
      const label = (what(tw).text.length * 6.5 + 26) / scale;
      const end = tw.start + Math.max(tw.duration ? tw.total : 0, label);
      let i = ends.findIndex((e) => e <= tw.start + 1e-4);
      if (i < 0) i = ends.push(0) - 1;
      ends[i] = end;
      lane.set(tw.id, i);
    }
    return { lane, count: Math.max(1, ends.length) };
  };

  const tweenBar = (tw: Tween, lane = 0) => {
    const id = String(tw.id);
    const s = span("tween", id, tw.start, tw.total);
    const isSel = tween?.id === tw.id;
    const selT: Sel = { kind: "tween", id: tw.id };
    const w = what(tw);
    const dd = (d: number, mode: DragMode) => (mode === "move" ? `${w.text}: starts at ${secs(tw.start + d)}` : mode === "end" ? `${w.text}: ${secs(tw.duration + d)} long` : `${w.text}: starts at ${secs(tw.start + d)}, ${secs(tw.duration - d)} long`);
    if (tw.method === "set" || tw.duration === 0)
      return (
        <div key={id} className={`mt-key tone-${w.tone}${isSel ? " is-sel" : ""}`} style={{ left: x(s.start), top: 6 + lane * LANE }} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, selT, tweenCommit(tw), undefined, dd)} title={`${w.text} at ${secs(tw.start)}`}>
          <span>{w.text}</span>
        </div>
      );
    return (
      <div key={id} className={`mt-bar tone-${w.tone}${isSel ? " is-sel" : ""}${tw.site ? "" : " is-loose"}${s.dur * scale < w.text.length * 6.5 + 16 ? " is-narrow" : ""}`} style={{ left: x(s.start), width: Math.max(4, s.dur * scale), top: 4 + lane * LANE }} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, selT, tweenCommit(tw), undefined, dd)} title={`${w.text}, ${secs(tw.start)} to ${secs(tw.start + tw.duration)}, ${easeName(tw.vars.ease)}${tw.repeat ? `, repeats ${tw.repeat}x` : ""}. drag to move, edges to change the timing`}>
        {tw.repeat > 0 && <em className="mt-repeat" style={{ left: tw.duration * scale }} />}
        <span>{w.text}</span>
        <i className="mt-in" onPointerDown={(e) => startDrag(e, "tween", id, "start", tw, selT, tweenCommit(tw), undefined, dd)} />
        <i className="mt-out" onPointerDown={(e) => startDrag(e, "tween", id, "end", { start: tw.start, duration: tw.duration }, selT, tweenCommit(tw), undefined, dd)} />
      </div>
    );
  };

  const clipBar = (c: Clip) => {
    const id = clipId(c);
    const s = span("clip", id, c.start, c.duration);
    const selC: Sel = { kind: "clip", id };
    const w = Math.max(4, s.dur * scale);
    const peaks = c.src ? PEAKS.get(c.src) : null;
    const mine = drag?.kind === "clip" && drag.id === id ? drag : null;
    const slip = mine?.mode === "slip" ? mine.delta : 0;
    const head = mine?.mode === "start" ? mine.delta : 0;
    const rate = mine?.mode === "stretch" ? stretchRate(c, c.duration + mine.delta) : c.rate;
    const from = Math.max(0, c.mediaStart + (head - slip) * c.rate);
    const go = (mode: DragMode) => (e: React.PointerEvent) => {
      const m: DragMode = mode === "move" && e.altKey && c.src ? "slip" : mode === "end" && e.shiftKey && c.src ? "stretch" : mode;
      startDrag(e, "clip", id, m, c, selC, clipCommit(c), clipLimits(c, m), clipDragText(c));
    };
    return (
      <div key={id} className={`mt-bar is-${c.composition ? "comp" : c.tag}${clip && clipId(clip) === id ? " is-sel" : ""}`} style={{ left: x(s.start), width: w }} onPointerDown={go("move")} onPointerEnter={() => setHover([c.key])} onPointerLeave={() => setHover([])} title={`${c.name}: ${secs(c.start)} to ${secs(c.start + c.duration)}${c.src ? `, volume ${Math.round(c.volume * 100)}%${c.lane ? " with a fade" : ""}${c.rate !== 1 ? `, ${c.rate}x` : ""}. alt drag slips, shift on the right edge stretches` : ""}`}>
        {peaks && <Wave peaks={peaks} from={from} dur={s.dur * rate} width={w} volume={c.volume} lane={c.lane} t0={head} span={s.dur} ver={peaksVer} />}
        <span>
          {c.name}
          {rate !== 1 ? ` ${rate}x` : ""}
        </span>
        <i className="mt-in" onPointerDown={go("start")} />
        <i className="mt-out" onPointerDown={go("end")} />
      </div>
    );
  };

  // one lane per property: each tween is a segment between two keyframes, the first is the value
  // when it begins, the second what it takes it to. hollow ones come from before, not from the code
  const propLane = (row: Extract<Row, { kind: "prop" }>) =>
    row.tweens.map((tw) => {
      const id = String(tw.id);
      const s = span("tween", id, tw.start, tw.duration);
      const [a, b] = tw.values[row.prop] ?? [null, null];
      const isSel = tween?.id === tw.id;
      const keySel = (end: boolean) => isSel && sel?.kind === "tween" && sel.prop === row.prop && Boolean(sel.end) === end;
      const pickK = (end: boolean): Sel => ({ kind: "tween", id: tw.id, prop: row.prop, end });
      if (tw.method === "set" || tw.duration === 0)
        return <div key={id} className={`mt-diamond is-set${keySel(true) ? " is-sel" : ""}`} style={{ left: x(s.start) }} title={`${propName(row.prop)} jumps to ${show(b)} at ${secs(tw.start)}`} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, pickK(true), tweenCommit(tw))} />;
      const inherited = tw.method === "to";
      return (
        <div key={id} className="mt-seg-wrap">
          <div className={`mt-seg${isSel ? " is-sel" : ""}`} style={{ left: x(s.start), width: Math.max(1, s.dur * scale) }} onPointerDown={(e) => startDrag(e, "tween", id, "move", tw, { kind: "tween", id: tw.id, prop: row.prop }, tweenCommit(tw))} title={`${propName(row.prop)} ${show(a)} to ${show(b)}, ${easeName(tw.vars.ease)}`} />
          <div className={`mt-diamond${inherited ? " is-inherited" : ""}${keySel(false) ? " is-sel" : ""}`} style={{ left: x(s.start) }} title={`${propName(row.prop)} ${show(a)} at ${secs(tw.start)}${inherited ? ", carried over from before" : ""}`} onPointerDown={(e) => startDrag(e, "tween", id, "start", tw, pickK(false), tweenCommit(tw))} />
          <div className={`mt-diamond${tw.method === "from" ? " is-inherited" : ""}${keySel(true) ? " is-sel" : ""}`} style={{ left: x(s.start + s.dur) }} title={`${propName(row.prop)} ${show(b)} at ${secs(tw.start + tw.duration)}`} onPointerDown={(e) => startDrag(e, "tween", id, "end", { start: tw.start, duration: tw.duration }, pickK(true), tweenCommit(tw))} />
        </div>
      );
    });

  const where = `Motion editor: ${file.path} from the ${file.source} folder, playhead at ${t.toFixed(2)} s of ${duration.toFixed(2)} s. Read design/motion-authoring.md before changing the composition.`;
  const context: MotionContext = (() => {
    if (tween) {
      const w = what(tween);
      const key = sel?.kind === "tween" && sel.prop ? `Selected keyframe: ${propName(sel.prop)} at the ${sel.end ? "end" : "start"}, value ${show(tween.values[sel.prop]?.[sel.end ? 1 : 0])}.` : "";
      return { label: `${w.text} of ${tween.targets[0]?.name ?? tween.sel}`, text: [where, `Selected animation: "${w.text}" (${tween.method}) on ${tween.targets[0]?.name ?? ""} ${tween.sel ?? ""}, ${tween.start.toFixed(3)} s to ${(tween.start + tween.duration).toFixed(3)} s, in section "${sectionOf(tween).full}"${shared > 1 ? `, its line makes ${shared} tweens` : ""}.`, key, src ? `It comes from ${src.file}:${src.line}:\n${src.text}` : ""].filter(Boolean).join("\n") };
    }
    if (clip) return { label: clip.name, text: `${where}\nSelected clip ${clip.name} (${clip.tag} ${clip.label}) in ${clip.url}: data-start ${clip.local}, data-duration ${clip.duration}, track ${clip.track}${clip.src ? `, src ${clip.src}, data-volume ${clip.volume}, data-media-start ${clip.mediaStart}, rate ${clip.rate}` : ""}.` };
    if (anim) return { label: `${anim.name} css`, text: `${where}\nSelected css animation ${anim.name} on ${anim.target.selector}, delay ${anim.delay} s, duration ${anim.duration} s, iterations ${anim.iterations}.` };
    if (element) return { label: element.name, text: `${where}\nSelected element: ${element.name} (${element.kind}), selector ${element.selector}${element.text ? `, shows "${element.text}"` : ""}. It has ${tweensOf(element.key).length} animations.` };
    return { label: frame.title, text: where };
  })();

  const counts = info ? [`${info.tweens.length} animations`, `${info.clips.filter((c) => c.tag === "audio").length} sounds`, `${info.clips.filter((c) => c.tag !== "audio").length} layers`, info.subs.length ? `${info.subs.length} nested` : ""].filter(Boolean).join(", ") : "";
  const total = NAME_W + PAD * 2 + duration * scale;

  // a replacement keeps its hit where the old one hit, a new sound puts its hit on the playhead
  const pickSound = async (s: Sound, length: number | null, replace: Clip | null, title?: string) => {
    const fresh = await levelsOf(s.url);
    const len = fresh?.length ?? length;
    const newHit = fresh && fresh.length <= ONE_SHOT ? hitOf(fresh) : null;
    let note = "";
    const ok = await act(async (w) => {
      const { src: rel } = (await w("useSound", { url: replace?.url ?? file.url, id: s.id })) as { src: string };
      const name = (title ?? fileOf(s.path).replace(/\.[a-z0-9]+$/i, "")).slice(0, 48);
      if (replace) {
        const rate = replace.rate;
        // the old sound's fade was shaped for the old sound
        const change: Record<string, number | string> = { src: rel, mediaStart: 0, name, ...(replace.lane ? { automation: "" } : {}) };
        await dropVolumeTweens(w, replace);
        const old = replace.src ? PEAKS.get(replace.src) : null;
        const oldHit = old && old.length <= ONE_SHOT && newHit !== null ? hitOf(old, replace.mediaStart, replace.mediaStart + replace.duration * rate) : null;
        if (oldHit !== null && newHit !== null && len) {
          const at = replace.local + (oldHit - replace.mediaStart) / rate;
          let start = at - newHit / rate;
          let from = 0;
          if (start < 0) {
            from = -start * rate;
            start = 0;
          }
          const newTail = (len - newHit) / rate;
          // a cut tail stays cut, a full one gets the new sound's whole tail
          const trimmed = replace.mediaStart + replace.duration * rate < old!.length - 0.05;
          const tail = trimmed ? Math.min(newTail, Math.max(0.05, replace.local + replace.duration - at)) : newTail;
          let dur = at - start + tail;
          if (replace.sub === null) dur = Math.min(dur, duration - start);
          Object.assign(change, { start: r3(start), mediaStart: r3(from), duration: r3(Math.max(0.05, dur)) });
          note = `hit lined up at ${secs(replace.start - replace.local + at)}`;
        } else if (len && len / rate < replace.duration) change.duration = r3(len / rate);
        await w("clip", { url: replace.url, clip: { id: replace.id, i: replace.i }, change });
      } else {
        const all = infoRef.current?.clips ?? [];
        const track = Math.max(19, ...all.map((c) => c.track)) + 1;
        const head = tRef.current;
        let at = head;
        let from = 0;
        if (newHit !== null) {
          at = head - newHit;
          if (at < 0) {
            from = -at;
            at = 0;
          }
          note = `hit on the playhead at ${secs(head)}`;
        }
        const dur = Math.max(0.05, Math.min((len ?? 1) - from, duration - at));
        const out = (await w("addClip", { url: file.url, attrs: { src: rel, "data-name": name, "data-start": r3(at), "data-duration": r3(dur), "data-track-index": track, "data-volume": 0.7, ...(from ? { "data-media-start": r3(from) } : {}) } })) as { id: string };
        selectClip.current = out.id;
      }
    });
    if (ok) {
      setSide({ kind: "inspect" });
      if (note) onNote(note);
    }
  };

  const submitDraft = async (d: Draft) => {
    if (!d.selector.trim() || !d.prop.trim()) return onNote("a new animation needs a target and a property");
    const vars: Vars = { [d.prop]: parseVal(d.to) };
    if (d.method !== "set") {
      vars.duration = d.duration;
      vars.ease = d.ease;
    }
    await addAnimation(d.selector, d.method, vars, d.method === "fromTo" ? { [d.prop]: parseVal(d.from) } : undefined, d.start);
    setSide({ kind: "inspect" });
  };

  const panel = () => {
    if (side.kind === "sounds") return <SoundBrowser url={file.url} sound={sound} replace={side.replace} onCancel={() => setSide({ kind: "inspect" })} onPick={(s, len, title) => void pickSound(s, len, side.replace, title)} />;
    if (side.kind === "draft") return <DraftForm draft={side.draft} onChange={(d) => setSide({ kind: "draft", draft: d })} onCancel={() => setSide({ kind: "inspect" })} onSubmit={() => void submitDraft(side.draft)} />;
    if (tween) return <TweenPanel tw={tween} sel={sel} shared={shared} src={src} section={sectionOf(tween).full} onEdit={(c) => editTween(tween, c)} onRemove={() => void removeTween(tween)} onElement={() => tween.targets[0] && setSel({ kind: "element", el: tween.targets[0] })} onSeek={seek} />;
    if (clip)
      return (
        <ClipPanel
          c={clip}
          length={mediaLength(clip)}
          onEdit={(change) => editClip(clip, change)}
          onRemove={() => void removeClip(clip)}
          onReplace={() => setSide({ kind: "sounds", replace: clip })}
          fadeTweens={volumeTweens(clip).length}
          onClearFade={() => clearFade(clip)}
          onSeek={seek}
          onPlay={() => {
            seek(clip.start);
            setTimeout(() => send({ type: "play" }), 60);
          }}
        />
      );
    if (anim) return <CssPanel a={anim} onEdit={(change) => editCss(anim, change)} />;
    if (element)
      return (
        <ElementPanel
          el={element}
          t={t}
          rev={rev}
          tweens={tweensOf(element.key)}
          probe={(k, p) => probe<Record<string, Val>>(k, p)}
          onKeys={(v, before) => void setKeys(element, v, before)}
          onPreset={(p) => void preset(element, p)}
          onCustom={(value) => setSide({ kind: "draft", draft: { selector: element.selector, name: element.name, method: "to", prop: "opacity", from: show(value), to: show(value), start: Math.round(t * fps) / fps, duration: 0.4, ease: "power2.out" } })}
          onTween={(tw) => setSel({ kind: "tween", id: tw.id })}
        />
      );
    return (
      <div className="mx-help">
        <h3>Nothing selected</h3>
        <p>Click anything on the stage. This panel shows what it is, its values at the playhead and its animations, with ready made moves to add.</p>
        <p>Drag something on the stage to move it. Where you let go becomes a keyframe at the playhead. Shift keeps it on one axis.</p>
        <p>In the timeline, drag a bar to move it and its edges to change its timing. The arrow on a row opens one lane per property with its keyframes.</p>
        <p>Sounds: alt drag slips the sound inside its clip, shift on the right edge stretches it (changes its speed). Select one to replace it.</p>
        <p className="mx-keys">space play, arrows step a frame, L loop, ctrl z undo, delete removes. wheel over the ruler or shift wheel scrolls time, ctrl wheel zooms, drag empty space to pan</p>
      </div>
    );
  };

  return (
    <div className="motion" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <header className="mx-bar">
        <button className="mx-back" onClick={onClose} title="Back to the canvas (esc)">
          <ArrowLeft size={14} /> Canvas
        </button>
        <div className="mx-title">
          <b>{frame.title}</b>
          <small>{loading ? (info ? "reloading" : "loading") : counts}</small>
        </div>
        <div className="mx-transport">
          <button className="icon" onClick={() => seek(0)} title="To the start (home)">
            <SkipBack size={15} />
          </button>
          <button className="icon" onClick={() => seek(t - 1 / fps)} title="One frame back (left arrow, shift for 10)">
            <StepBack size={15} />
          </button>
          <button className="mx-play" onClick={togglePlay} title="Play or pause (space)">
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button className="icon" onClick={() => seek(t + 1 / fps)} title="One frame on (right arrow, shift for 10)">
            <StepForward size={15} />
          </button>
          <button className="icon" onClick={() => seek(duration)} title="To the end (end)">
            <SkipForward size={15} />
          </button>
          <span className="mx-time">
            {clock(t)}
            <small> / {clock(duration)}</small>
          </span>
          <span className="mx-frame">frame {Math.round(t * fps)}</span>
          <button className={`icon${loop ? " is-on" : ""}`} onClick={() => setLoop((v) => !v)} title="Loop (L)">
            <Repeat size={14} />
          </button>
        </div>
        <div className="mx-right">
          {renders.length > 0 && (
            <div className="mx-seg" title="Show a rendered video next to the page, in step with it">
              <span>Render</span>
              <button className={!render ? "on" : ""} onClick={() => setRender("")}>
                off
              </button>
              {renders.map((r) => (
                <button key={r.url} className={render === r.url ? "on" : ""} onClick={() => setRender(r.url)} title={r.path}>
                  {r.title}
                </button>
              ))}
            </div>
          )}
          <button className={`icon${audible ? " is-on" : ""}`} onClick={() => onSound({ on: !audible })} title={audible ? "Mute the studio" : "Sound on for the studio"}>
            {audible ? <Volume2 size={15} /> : <VolumeX size={15} />}
          </button>
          <input type="range" min={0} max={1} step={0.01} value={vol} disabled={!audible} onChange={(e) => setVol(Number(e.target.value))} onPointerUp={(e) => onSound({ volume: Number((e.target as HTMLInputElement).value) })} onKeyUp={(e) => onSound({ volume: Number((e.target as HTMLInputElement).value) })} title={`Studio volume ${Math.round(vol * 100)}%`} className="mx-vol" />
          <button className="icon" disabled={!undoStack.length} onClick={() => void undo()} title="Undo the last edit (ctrl z)">
            <Undo2 size={15} />
          </button>
          <button className="icon" onClick={onClose} title="Close (esc)">
            <X size={15} />
          </button>
        </div>
      </header>
      <div className="mx-main">
        <div className="mx-stage" ref={stageRef}>
          <div className="mx-screens">
            <div className="mx-screen" style={{ width: cw * fit, height: ch * fit }}>
              <iframe key={rev} ref={frameRef} src={`${file.url}?motion=1&r=${rev}`} title={frame.title} allow="autoplay" style={{ width: cw, height: ch, transform: `scale(${fit})` }} />
              {split && <span className="mx-screen-tag">page, editable</span>}
            </div>
            {split && (
              <div className="mx-screen" style={{ width: cw * fit, height: ch * fit }}>
                <video ref={videoRef} src={render} muted preload="auto" />
                <span className="mx-screen-tag">render, {renders.find((r) => r.url === render)?.title}</span>
              </div>
            )}
          </div>
          {status && <div className="mx-status">{status}</div>}
        </div>
        <aside className="mx-side">
          <div className="mx-tabs">
            <button className={side.kind !== "agent" ? "on" : ""} onClick={() => setSide({ kind: "inspect" })}>
              Selection
            </button>
            {agent && (
              <button className={side.kind === "agent" ? "on" : ""} onClick={() => setSide({ kind: "agent" })}>
                <Bot size={13} /> Agent
              </button>
            )}
          </div>
          <div className={`mx-side-body${side.kind === "agent" ? " is-agent" : ""}`}>{side.kind === "agent" && agent ? <div className="mx-agent">{agent(ctxOff === context.label ? null : context, () => setCtxOff(context.label))}</div> : panel()}</div>
        </aside>
      </div>
      <div className="mx-tools">
        <button onClick={() => element && setSide({ kind: "inspect" })} title="Select something on the stage, then pick a move for it" disabled={!element}>
          <Plus size={13} /> Animate{element ? ` ${element.name}` : ""}
        </button>
        <button onClick={() => setSide({ kind: "sounds", replace: null })} title="Add a sound at the playhead">
          <Music size={13} /> Add sound
        </button>
        <span className="mx-sep" />
        <button className={snapOn ? "is-on" : ""} onClick={() => setSnapOn((v) => !v)} title="Snap to the playhead and to frames">
          <Magnet size={13} /> Snap
        </button>
        <span className="mx-tools-status">{status || (tween ? `${what(tween).text} of ${tween.targets[0]?.name ?? tween.sel}` : clip ? clip.name : element ? element.name : "")}</span>
        <div className="mx-zoom">
          <button className="icon" onClick={() => zoomAt(1 / 1.4)} title="Zoom out (ctrl wheel)">
            -
          </button>
          <input type="range" min={10} max={1200} value={Math.round(scale)} onChange={(e) => setPps(Number(e.target.value))} title="Timeline zoom" />
          <button className="icon" onClick={() => zoomAt(1.4)} title="Zoom in (ctrl wheel)">
            +
          </button>
          <button onClick={() => setPps(fitPps())} title="Show the whole timeline">
            Fit
          </button>
        </div>
      </div>
      <div className="mt" ref={tlRef} onScroll={onScroll} onPointerDown={(e) => e.button === 1 && pan(e)}>
        <div className="mt-inner" style={{ width: total }}>
          <div className="mt-row mt-ruler-row">
            <div className="mt-name mt-corner">{info?.composition ?? fileOf(file.url)}</div>
            <div className="mt-lane mt-ruler" onPointerDown={scrub} title="Drag to scrub, wheel here scrolls time">
              {ticks.list.map((v) => (
                <span key={v} style={{ left: x(v) }}>
                  {ticks.step < 0.1 ? `f${Math.round(v * fps)}` : `${v}s`}
                </span>
              ))}
            </div>
          </div>
          {rows.map((row) => {
            if (row.kind === "head")
              return (
                <div key={row.key} className={`mt-row mt-head-row tone-${row.tone}`} title={row.full}>
                  <div className="mt-name">
                    <button className="mt-fold" onClick={() => toggle(closed, row.key, setClosed)} title={row.open ? "Fold" : "Unfold"}>
                      {row.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    <b>{row.title}</b>
                    <small>{row.count}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={pan}>
                    <span className="mt-head-full">{row.full !== row.title ? row.full : ""}</span>
                  </div>
                </div>
              );
            if (row.kind === "clip")
              return (
                <div key={row.key} className="mt-row" onPointerEnter={() => setHover([row.clip.key])} onPointerLeave={() => setHover([])}>
                  <div className={`mt-name${clip && clipId(clip) === clipId(row.clip) ? " is-sel" : ""}`} onClick={() => setSel({ kind: "clip", id: clipId(row.clip) })} title={`${row.clip.name}, ${row.clip.label}`}>
                    <span className="mt-icon">
                      <KindIcon kind={row.clip.composition ? "composition" : row.clip.kind} />
                    </span>
                    <span className="mt-label">{row.clip.name}</span>
                    <small>{row.clip.label}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={pan}>
                    {clipBar(row.clip)}
                  </div>
                </div>
              );
            if (row.kind === "audio")
              return (
                <div key={row.key} className="mt-row is-audio">
                  <div className="mt-name">
                    <span className="mt-icon">
                      <Music size={13} />
                    </span>
                    <span className="mt-label">sound {row.lane + 1}</span>
                    <small>{row.clips.length}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={pan}>
                    {row.clips.map((c) => clipBar(c))}
                  </div>
                </div>
              );
            if (row.kind === "target") {
              const packed = lanesOf(row.tweens);
              const keys = [...new Set(row.tweens.flatMap((tw) => tw.targets.map((y) => y.key)))];
              const isSel = element && keys.includes(element.key);
              return (
                <div key={row.key} data-row={row.key} className="mt-row" style={packed.count > 1 ? { height: 30 + (packed.count - 1) * LANE } : undefined} onPointerEnter={() => setHover(keys)} onPointerLeave={() => setHover([])}>
                  <div className={`mt-name${isSel ? " is-sel" : ""}`} title={`${row.el.name}, ${row.sel}${row.count > 1 ? `, ${row.count} elements` : ""}. click to select, the arrow shows its keyframes`} onClick={() => setSel({ kind: "element", el: row.el })}>
                    {row.props.length ? (
                      <button className="mt-fold" onClick={(e) => (e.stopPropagation(), toggle(open, row.key, setOpen))} title={row.open ? "Hide keyframes" : "Show keyframes"}>
                        {row.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                    ) : (
                      <span className="mt-fold" />
                    )}
                    <span className="mt-icon">
                      <KindIcon kind={row.el.kind} />
                    </span>
                    <span className="mt-label">
                      {row.el.name}
                      {row.count > 1 ? ` +${row.count - 1}` : ""}
                    </span>
                    <small>{row.sel}</small>
                  </div>
                  <div className="mt-lane" onPointerDown={pan}>
                    {row.tweens.map((tw) => tweenBar(tw, packed.lane.get(tw.id)))}
                  </div>
                </div>
              );
            }
            if (row.kind === "prop")
              return (
                <div key={row.key} className="mt-row is-prop">
                  <div className="mt-name">
                    <span className="mt-fold" />
                    <span className="mt-prop">{propName(row.prop)}</span>
                  </div>
                  <div className="mt-lane" onPointerDown={pan}>
                    {propLane(row)}
                  </div>
                </div>
              );
            const a = row.anim;
            const id = String(a.i);
            const s = span("css", id, a.delay, cssLength(a));
            const selA: Sel = { kind: "css", i: a.i };
            const base = { start: a.delay, duration: cssLength(a) };
            return (
              <div key={row.key} className="mt-row" onPointerEnter={() => setHover([a.target.key])} onPointerLeave={() => setHover([])}>
                <div className="mt-name" onClick={() => setSel(selA)} title={`${a.target.name}, ${a.target.selector}`}>
                  <span className="mt-icon">
                    <KindIcon kind={a.target.kind} />
                  </span>
                  <span className="mt-label">{a.target.name}</span>
                  <small>{a.name}</small>
                </div>
                <div className="mt-lane" onPointerDown={pan}>
                  <div className={`mt-bar tone-css${anim?.i === a.i ? " is-sel" : ""}${a.editable ? "" : " is-loose"}`} style={{ left: x(s.start), width: Math.max(4, s.dur * scale) }} onPointerDown={(e) => startDrag(e, "css", id, "move", base, selA, cssCommit(a))} title={`${a.name}, delay ${a.delay} s, ${a.duration} s a run`}>
                    <span>{a.name}</span>
                    <i className="mt-in" onPointerDown={(e) => startDrag(e, "css", id, "start", base, selA, cssCommit(a))} />
                    <i className="mt-out" onPointerDown={(e) => startDrag(e, "css", id, "end", base, selA, cssCommit(a))} />
                  </div>
                </div>
              </div>
            );
          })}
          <div className="mt-playhead" style={{ left: NAME_W + x(t) }}>
            <b />
          </div>
        </div>
      </div>
      <Overview
        duration={duration}
        t={t}
        scale={scale}
        view={view}
        tweens={info?.tweens ?? []}
        onScroll={(left) => {
          if (tlRef.current) tlRef.current.scrollLeft = left;
          onScroll();
        }}
        onZoom={(next, left) => {
          setPps(next);
          requestAnimationFrame(() => {
            if (tlRef.current) tlRef.current.scrollLeft = left;
            onScroll();
          });
        }}
        onSeek={seek}
      />
    </div>
  );
}

// the whole length in one strip: the box is what the timeline shows, drag it to scroll, its edges to zoom
function Overview({ duration, t, scale, view, tweens, onScroll, onZoom, onSeek }: { duration: number; t: number; scale: number; view: { left: number; width: number }; tweens: Tween[]; onScroll(left: number): void; onZoom(pps: number, left: number): void; onSeek(t: number): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const W = () => ref.current?.clientWidth ?? 600;
  const k = (px: number) => (px / W()) * duration;
  const winStart = Math.max(0, (view.left - PAD) / scale);
  const winLen = Math.min(duration, view.width / scale);
  const down = (mode: "move" | "l" | "r") => (e: React.PointerEvent) => {
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}
    const x0 = e.clientX;
    const s0 = winStart;
    const l0 = winLen;
    const move = (ev: PointerEvent) => {
      const d = k(ev.clientX - x0);
      if (mode === "move") onScroll(Math.max(0, (s0 + d) * scale + PAD));
      else {
        const start = mode === "l" ? Math.min(s0 + l0 - 0.1, Math.max(0, s0 + d)) : s0;
        const len = mode === "l" ? s0 + l0 - start : Math.max(0.1, Math.min(duration - s0, l0 + d));
        const next = Math.max(10, Math.min(1200, view.width / len));
        onZoom(next, start * next + PAD);
      }
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  return (
    <div
      className="mx-overview"
      ref={ref}
      onPointerDown={(e) => {
        const r = ref.current!.getBoundingClientRect();
        const at = k(e.clientX - r.left);
        onSeek(at);
        onScroll(Math.max(0, (at - winLen / 2) * scale + PAD));
      }}
      title="The whole timeline. drag the box to scroll, its edges to zoom"
    >
      {tweens.map((tw) => (
        <i key={tw.id} style={{ left: `${(tw.start / duration) * 100}%`, width: `${Math.max(0.2, (tw.duration / duration) * 100)}%` }} />
      ))}
      <div className="mx-window" style={{ left: `${(winStart / duration) * 100}%`, width: `${Math.min(100, (winLen / duration) * 100)}%` }} onPointerDown={down("move")}>
        <b className="l" onPointerDown={down("l")} />
        <b className="r" onPointerDown={down("r")} />
      </div>
      <em style={{ left: `${(t / duration) * 100}%` }} />
    </div>
  );
}

// the lane scales the bars and gets drawn as a line, so a fade is visible on the clip itself
function Wave({ peaks, from, dur, width, volume, lane, t0, span, ver }: { peaks: { rate: number; data: Float32Array }; from: number; dur: number; width: number; volume: number; lane: LanePoint[] | null; t0: number; span: number; ver: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const w = Math.max(1, Math.min(4000, Math.round(width)));
    const h = 20;
    c.width = w;
    c.height = h;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, w, h);
    g.fillStyle = "rgba(150, 245, 200, 0.75)";
    const { rate, data } = peaks;
    for (let px = 0; px < w; px++) {
      const a = Math.floor((from + (px / w) * dur) * rate);
      const b = Math.max(a + 1, Math.floor((from + ((px + 1) / w) * dur) * rate));
      let m = 0;
      for (let i = Math.max(0, a); i < b && i < data.length; i++) if (data[i] > m) m = data[i];
      const gain = lane ? volume * laneAt(lane, t0 + (px / w) * span) : volume;
      const bh = Math.max(m > 0 ? 1 : 0, Math.min(1, m * gain) * h);
      g.fillRect(px, (h - bh) / 2, 1, bh);
    }
    if (!lane) return;
    g.strokeStyle = "rgba(255, 190, 70, 0.95)";
    g.lineWidth = 1;
    g.beginPath();
    for (let px = 0; px <= w; px += 2) {
      const y = 1 + (1 - Math.min(1, volume * laneAt(lane, t0 + (px / w) * span))) * (h - 2);
      if (px) g.lineTo(px, y);
      else g.moveTo(px, y);
    }
    g.stroke();
  }, [peaks, from, dur, width, volume, lane, t0, span, ver]);
  return <canvas ref={ref} className="mt-wave" style={{ width }} />;
}

function EasePicker({ value, onPick }: { value: string; onPick(e: string): void }) {
  const [openList, setOpenList] = useState(false);
  return (
    <div className="mx-ease">
      <button className="mx-ease-now" onClick={() => setOpenList((v) => !v)} title="Change how it speeds up and slows down">
        <Curve ease={value || "power1.out"} />
        <span>{easeName(value)}</span>
        <ChevronDown size={12} />
      </button>
      {openList && (
        <div className="mx-ease-grid">
          {EASES.map(([k, name]) => (
            <button
              key={k}
              className={k === value ? "on" : ""}
              onClick={() => {
                setOpenList(false);
                if (k !== value) onPick(k);
              }}
              title={k}
            >
              <Curve ease={k} w={52} h={30} />
              <span>{name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Head({ kind, title, sub }: { kind: string; title: string; sub?: string }) {
  return (
    <div className="mx-head">
      <span className={`mx-head-icon kind-${kind}`}>
        <KindIcon kind={kind} size={16} />
      </span>
      <div>
        <b>{title}</b>
        {sub && <small>{sub}</small>}
      </div>
    </div>
  );
}

const PRESETS = ["fade in", "fade out", "pop in", "pop out", "slide in from left", "slide in from right", "slide in from below", "slide in from above", "slide out up", "slide out down", "pulse", "wiggle", "show", "hide"];

function ElementPanel({ el, t, rev, tweens, probe, onKeys, onPreset, onCustom, onTween }: { el: Target; t: number; rev: number; tweens: Tween[]; probe(key: number, props: string[]): Promise<Record<string, Val> | null>; onKeys(v: Record<string, number | string>, before: Record<string, number | string>): void; onPreset(p: string): void; onCustom(value: Val | null): void; onTween(tw: Tween): void }) {
  const [now, setNow] = useState<Record<string, Val> | null>(null);
  useEffect(() => {
    let live = true;
    const id = setTimeout(() => void probe(el.key, LIVE_PROPS).then((v) => live && setNow(v)), 60);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [el.key, Math.round(t * 100), rev]);
  const before = Object.fromEntries(LIVE_PROPS.map((p) => [p, Number(now?.[p]) || 0]));
  return (
    <>
      <Head kind={el.kind} title={el.name} sub={`${el.kind}, ${el.selector}`} />
      {el.text && el.text !== el.name && <p className="mx-dim">"{el.text}"</p>}
      <h4>
        At {secs(t)}
        <small>a change here becomes a keyframe at the playhead</small>
      </h4>
      <div className="mx-values">
        {LIVE_PROPS.map((p) => (
          <label key={p}>
            <span>{propName(p)}</span>
            <ValueField value={now?.[p] ?? ""} onCommit={(v) => onKeys({ [p]: v }, before)} />
          </label>
        ))}
      </div>
      <h4>Add a move at {secs(t)}</h4>
      <div className="mx-presets">
        {PRESETS.map((p) => (
          <button key={p} onClick={() => onPreset(p)}>
            {p}
          </button>
        ))}
        <button className="is-wide" onClick={() => onCustom(now?.opacity ?? null)}>
          <Plus size={12} /> custom animation
        </button>
      </div>
      <h4>Animations ({tweens.length})</h4>
      {tweens.length ? (
        <div className="mx-list">
          {tweens.map((tw) => (
            <button key={tw.id} onClick={() => onTween(tw)} className={`tone-${what(tw).tone}`}>
              <b>{what(tw).text}</b>
              <small>
                {secs(tw.start)}
                {tw.duration ? ` to ${secs(tw.start + tw.duration)}` : ""}
              </small>
            </button>
          ))}
        </div>
      ) : (
        <p className="mx-dim">Not animated yet. Pick a move above, or drag it on the stage.</p>
      )}
    </>
  );
}

function TweenPanel({ tw, sel, shared, src, section, onEdit, onRemove, onElement, onSeek }: { tw: Tween; sel: Sel; shared: number; src: { file: string; line: number; text: string } | null; section: string; onEdit(c: Record<string, unknown>): void; onRemove(): void; onElement(): void; onSeek(t: number): void }) {
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const focus = sel?.kind === "tween" && sel.prop ? { prop: sel.prop, end: Boolean(sel.end) } : null;
  const editable = (end: boolean) => (tw.method === "set" || tw.method === "to" ? end : tw.method === "from" ? !end : true);
  const setKey = (prop: string, end: boolean, value: string | number) => {
    if (tw.method === "fromTo" && !end) return onEdit({ prop: { key: prop, value, old: tw.from?.[prop], from: true } });
    onEdit({ prop: { key: prop, value, old: tw.vars[prop] } });
  };
  const written = (prop: string, end: boolean): Val | null | undefined => (tw.method === "fromTo" && !end ? tw.from?.[prop] : tw.vars[prop]);
  const w = what(tw);
  const el = tw.targets[0];
  return (
    <>
      <Head kind={el?.kind ?? "group"} title={`${w.text[0].toUpperCase()}${w.text.slice(1)}`} sub={`${el?.name ?? tw.sel}${tw.count > 1 ? ` and ${tw.count - 1} more` : ""}, in "${sectionName(section)}"`} />
      <button className="mx-link" onClick={onElement}>
        select {el?.name ?? "the element"}
      </button>
      {shared > 1 && <p className="mx-note">This line of code makes {shared} animations (a loop or a helper). A change here changes all of them.</p>}
      {!tw.site && <p className="mx-note">Made somewhere the studio can't trace to a line, so it can only be looked at.</p>}
      {focus && (
        <div className="mx-keyframe">
          <b>
            {propName(focus.prop)} at {secs(tw.start + (focus.end ? tw.duration : 0))}
          </b>
          {editable(focus.end) ? (
            <ValueField value={written(focus.prop, focus.end) ?? tw.values[focus.prop]?.[focus.end ? 1 : 0] ?? ""} onCommit={(v) => setKey(focus.prop, focus.end, v)} />
          ) : (
            <p className="mx-dim">
              {show(tw.values[focus.prop]?.[focus.end ? 1 : 0])}, {tw.method === "to" ? "carried over from before (this animation starts from wherever it is)" : "the element's own value"}
            </p>
          )}
        </div>
      )}
      <h4>Timing</h4>
      <div className="mx-timing">
        <label>
          <span>starts</span>
          <NumberField value={tw.start} onCommit={(v) => onEdit({ start: v - tw.start })} />
        </label>
        {tw.method !== "set" && (
          <>
            <label>
              <span>length</span>
              <NumberField value={tw.duration} onCommit={(v) => onEdit({ duration: { from: tw.duration, to: Math.max(0.01, v) } })} />
            </label>
            <label>
              <span>ends</span>
              <NumberField value={tw.start + tw.duration} onCommit={(v) => onEdit({ duration: { from: tw.duration, to: Math.max(0.01, v - tw.start) } })} />
            </label>
          </>
        )}
      </div>
      <div className="mx-jump">
        <button onClick={() => onSeek(tw.start)}>go to start</button>
        {tw.duration > 0 && <button onClick={() => onSeek(tw.start + tw.duration)}>go to end</button>}
      </div>
      {tw.method !== "set" && (
        <>
          <h4>Feel</h4>
          <EasePicker value={String(tw.vars.ease ?? "")} onPick={(e) => onEdit({ ease: e })} />
          <div className="mx-timing">
            <label>
              <span>repeats</span>
              <NumberField value={tw.repeat} step={1} onCommit={(v) => onEdit({ repeat: Math.round(v) })} />
            </label>
            {tw.repeat !== 0 && (
              <label className="mx-check">
                <input type="checkbox" checked={tw.yoyo} onChange={(e) => onEdit({ yoyo: e.target.checked })} />
                <span>back and forth</span>
              </label>
            )}
            {typeof tw.vars.stagger === "number" && (
              <label>
                <span>one after another</span>
                <NumberField value={tw.vars.stagger} onCommit={(v) => onEdit({ stagger: v })} />
              </label>
            )}
          </div>
        </>
      )}
      <h4>Keyframes</h4>
      <div className="mx-props">
        <span />
        <small>{tw.method === "set" ? "" : `at ${secs(tw.start)}`}</small>
        <small>{tw.method === "set" ? "value" : `at ${secs(tw.start + tw.duration)}`}</small>
        {tw.props.map((p) => (
          <PropRow key={p} name={propName(p)} hot={focus?.prop === p} cells={[false, true].map((end) => (tw.method === "set" && !end ? null : { value: editable(end) ? written(p, end) ?? tw.values[p]?.[end ? 1 : 0] ?? "" : tw.values[p]?.[end ? 1 : 0] ?? "", editable: editable(end), onCommit: (v: string | number) => setKey(p, end, v) }))} />
        ))}
      </div>
      {tw.site && (
        <div className="mx-addprop">
          <input list="motion-props" placeholder="add a property" value={newKey} onChange={(e) => setNewKey(e.target.value)} />
          <input placeholder={tw.method === "from" ? "from" : "to"} value={newVal} onChange={(e) => setNewVal(e.target.value)} />
          <button
            className="icon"
            title="Add it to this animation"
            disabled={!newKey}
            onClick={() => {
              onEdit({ prop: { key: newKey, value: parseVal(newVal) } });
              setNewKey("");
              setNewVal("");
            }}
          >
            <Plus size={12} />
          </button>
          <datalist id="motion-props">
            {PROPS.map((p) => (
              <option key={p} value={p}>
                {propName(p)}
              </option>
            ))}
          </datalist>
        </div>
      )}
      {tw.site && (
        <div className="mx-actions">
          <button className="is-danger" onClick={onRemove} title="Delete the line that makes it (delete key)">
            <Trash2 size={12} /> delete animation
          </button>
        </div>
      )}
      {src && (
        <details className="mx-code">
          <summary>
            <Code2 size={12} /> code, {fileOf(src.file)} line {src.line}
          </summary>
          <pre>{src.text}</pre>
          <button className="mx-link" onClick={() => void window.studio.openSource(src.file, src.line)}>
            open in the code editor
          </button>
        </details>
      )}
    </>
  );
}

function ClipPanel({ c, length, onEdit, onRemove, onReplace, fadeTweens, onClearFade, onSeek, onPlay }: { c: Clip; length: number | null; onEdit(change: Record<string, number | string>): void; onRemove(): void; onReplace(): void; fadeTweens: number; onClearFade(): void; onSeek(t: number): void; onPlay(): void }) {
  const media = Boolean(c.src);
  const kindName = c.composition ? "nested composition" : c.tag === "audio" ? "sound" : c.tag === "video" ? "video" : "layer";
  const [credit, setCredit] = useState<SoundCredit | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setCredit(null);
    setCopied(false);
    if (c.src) void window.studio.motion("credit", { url: c.url, src: c.src }).then(setCredit, () => {});
  }, [c.url, c.src]);
  const creditText = credit ? `"${credit.title}" by ${credit.author}, ${credit.license}, ${credit.url}` : "";
  return (
    <>
      <Head kind={c.composition ? "composition" : c.kind} title={c.name} sub={`${kindName}, ${c.label}`} />
      {c.sub !== null && <p className="mx-dim">inside {fileOf(c.url)}, times are relative to it</p>}
      {media && (
        <>
          <p className="mx-dim">
            {fileOf(c.src!)}
            {length ? `, ${secs(length)} long` : ""}
          </p>
          {credit && (
            <div className="mx-credit">
              <span>
                {credit.license === "CC0" ? "CC0, nothing to credit" : `${credit.license}, credit ${credit.author}`}
                {` from ${SOURCE_NAME[credit.source as OnlineSound["source"]] ?? credit.source}`}
              </span>
              {credit.license !== "CC0" && (
                <button
                  className="icon"
                  title={copied ? "Copied" : `Copy the credit line: ${creditText}`}
                  onClick={() => {
                    void navigator.clipboard.writeText(creditText);
                    setCopied(true);
                  }}
                >
                  <Copy size={12} />
                </button>
              )}
            </div>
          )}
          <div className="mx-actions">
            <button onClick={onPlay}>
              <Play size={12} /> play from here
            </button>
            {c.tag === "audio" && (
              <button className="is-primary" onClick={onReplace}>
                <Search size={12} /> replace sound
              </button>
            )}
          </div>
          <h4>Sound</h4>
          <label className="mx-slider">
            <span>volume</span>
            <VolumeField value={c.volume} onCommit={(v) => onEdit({ volume: v })} />
          </label>
          {(c.lane || fadeTweens > 0) && (
            <div className="mx-fade">
              {c.lane && <Envelope lane={c.lane} length={c.duration} volume={c.volume} />}
              <p className="mx-dim">
                {c.lane ? "The volume follows this fade, on top of the slider. " : ""}
                {fadeTweens > 0 ? `${fadeTweens === 1 ? "A volume animation" : `${fadeTweens} volume animations`} in the code change it too, the render ignores ${fadeTweens === 1 ? "it" : "them"} in a nested composition. ` : ""}
              </p>
              <button onClick={onClearFade} title="Plays at the slider volume from start to end">
                <Trash2 size={12} /> remove fade
              </button>
            </div>
          )}
          <div className="mx-timing">
            <label>
              <span>speed</span>
              <NumberField
                value={c.rate}
                step={0.05}
                onCommit={(v) => {
                  const rate = Math.max(0.1, Math.min(5, v));
                  onEdit({ rate, duration: r3((c.duration * c.rate) / rate) });
                }}
              />
            </label>
            <label>
              <span>starts at in file</span>
              <NumberField value={c.mediaStart} onCommit={(v) => onEdit({ mediaStart: Math.max(0, v) })} />
            </label>
          </div>
          {c.muted && <p className="mx-note">This element has the muted attribute, it plays silent in the render too.</p>}
        </>
      )}
      <h4>{media ? "On the timeline" : "Visible"}</h4>
      <div className="mx-timing">
        <label>
          <span>from</span>
          <NumberField value={c.local} onCommit={(v) => onEdit({ start: v })} />
        </label>
        <label>
          <span>length</span>
          <NumberField value={c.duration} onCommit={(v) => onEdit({ duration: v })} />
        </label>
        <label>
          <span>until</span>
          <NumberField value={c.local + c.duration} onCommit={(v) => onEdit({ duration: Math.max(0.01, v - c.local) })} />
        </label>
        <label>
          <span>layer</span>
          <NumberField value={c.track} step={1} onCommit={(v) => onEdit({ track: v })} />
        </label>
      </div>
      <div className="mx-jump">
        <button onClick={() => onSeek(c.start)}>go to start</button>
        <button onClick={() => onSeek(c.start + c.duration)}>go to end</button>
      </div>
      <label className="mx-name">
        <span>name</span>
        <TextField value={c.name} onCommit={(v) => onEdit({ name: v })} />
      </label>
      {media && (
        <div className="mx-actions">
          <button className="is-danger" onClick={onRemove}>
            <Trash2 size={12} /> remove {c.tag === "audio" ? "sound" : "video"}
          </button>
        </div>
      )}
    </>
  );
}

function CssPanel({ a, onEdit }: { a: CssAnim; onEdit(c: { delay?: number; duration?: number }): void }) {
  return (
    <>
      <Head kind={a.target.kind} title={a.name} sub={`css animation on ${a.target.name}`} />
      <p className="mx-dim">{Number.isFinite(a.iterations) ? `plays ${a.iterations} time${a.iterations === 1 ? "" : "s"}` : "loops forever"}</p>
      <div className="mx-timing">
        <label>
          <span>starts</span>
          <NumberField value={a.delay} onCommit={(v) => onEdit({ delay: v })} />
        </label>
        <label>
          <span>one run</span>
          <NumberField value={a.duration} onCommit={(v) => onEdit({ duration: Math.max(0.01, v) })} />
        </label>
      </div>
      {!a.editable && <p className="mx-note">Made from script with element.animate, change it in the code.</p>}
    </>
  );
}

// where a sound comes from: online (freesound, openverse, kenney packs, ranked together in the host) or
// the composition's folder and the sound folders next to it. use copies it into the page's assets
type Pick = (s: Sound, length: number | null, title?: string) => void;
function SoundBrowser({ url, sound, replace, onPick, onCancel }: { url: string; sound: SoundSetting; replace: Clip | null; onPick: Pick; onCancel(): void }) {
  const [tab, setTab] = useState<"online" | "disk">(() => (localStorage.getItem("motion-sound-tab") === "disk" ? "disk" : "online"));
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  useEffect(() => () => audio.current?.pause(), []);
  const play = (id: string, src: string, toggle = true) => {
    audio.current?.pause();
    if (toggle && playingId === id) return setPlayingId(null);
    const a = new Audio(src);
    // previews follow the studio's sound setting like everything else
    a.volume = sound.volume;
    a.muted = !sound.on;
    a.onended = () => setPlayingId((p) => (p === id ? null : p));
    void a.play().catch(() => setPlayingId(null));
    audio.current = a;
    setPlayingId(id);
  };
  const stop = () => {
    audio.current?.pause();
    setPlayingId(null);
  };
  const go = (t: "online" | "disk") => {
    stop();
    setTab(t);
    localStorage.setItem("motion-sound-tab", t);
  };
  return (
    <>
      <Head kind="audio" title={replace ? `Replace ${replace.name}` : "Add a sound"} sub={replace ? "keeps its volume, drops its fade, the new hit lands where the old one did" : "its hit lands on the playhead"} />
      <div className="mx-choice mx-sound-tabs">
        <button className={tab === "online" ? "on" : ""} onClick={() => go("online")}>
          <Globe size={12} /> Online
        </button>
        <button className={tab === "disk" ? "on" : ""} onClick={() => go("disk")}>
          <HardDrive size={12} /> On disk
        </button>
      </div>
      {tab === "online" ? <OnlineSounds replace={replace} playingId={playingId} play={play} stop={stop} onPick={onPick} /> : <DiskSounds url={url} playingId={playingId} play={play} stop={stop} onPick={onPick} />}
      <div className="mx-actions">
        <button onClick={onCancel}>cancel</button>
      </div>
    </>
  );
}

type Player = { playingId: string | null; play(id: string, src: string, toggle?: boolean): void; stop(): void; onPick: Pick };

const SUGGEST: Record<SoundKind, string[]> = {
  sfx: ["whoosh", "impact", "click", "pop", "riser", "ding", "glitch", "swipe", "typing", "cash register", "camera shutter", "success", "error", "bass drop", "record scratch"],
  music: ["upbeat", "chill lofi", "hip hop beat", "electronic", "epic cinematic", "funky", "piano", "synthwave", "trap", "happy ukulele"],
};
const SOURCE_NAME: Record<OnlineSound["source"], string> = { freesound: "Freesound", kenney: "Kenney", jamendo: "Jamendo", wikimedia: "Wikimedia" };
const count = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
// a clip called whoosh-03 or impact_heavy_2 searches for what it is
const guessQuery = (name: string) =>
  name
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z]+/)
    .filter((w) => w.length > 2 && !/^(sfx|fx|snd|sound|audio|track|clip|the|and)$/i.test(w))
    .slice(0, 3)
    .join(" ")
    .toLowerCase();

function OnlineSounds({ replace, playingId, play, stop, onPick }: { replace: Clip | null } & Player) {
  const [kind, setKind] = useState<SoundKind>(() => (replace && (replace.duration > ONE_SHOT || /music|song|track|bed|loop/i.test(`${replace.name} ${replace.src}`)) ? "music" : "sfx"));
  const [q, setQ] = useState(() => (replace ? guessQuery(replace.name) || guessQuery(fileOf(replace.src || "")) : ""));
  const [license, setLicense] = useState<"by" | "cc0">(() => (localStorage.getItem("motion-sound-license") === "cc0" ? "cc0" : "by"));
  const [only, setOnly] = useState<OnlineSound["source"] | "all">("all");
  const [res, setRes] = useState<SoundResults | null>(null);
  const [like, setLike] = useState<OnlineSound | null>(null);
  const [loading, setLoading] = useState(false);
  const [focus, setFocus] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<SoundStatus | null>(null);
  const seq = useRef(0);
  const rows = useRef(new Map<number, HTMLDivElement>());

  useEffect(() => {
    void window.studio.motion("soundStatus").then(setStatus, () => {});
  }, []);
  // kenney packs come down in the background on the first search, show them arriving
  useEffect(() => {
    if (!status?.kenney.busy) return;
    const id = setInterval(() => void window.studio.motion("soundStatus").then(setStatus, () => {}), 2000);
    return () => clearInterval(id);
  }, [status?.kenney.busy]);

  useEffect(() => {
    if (like) return;
    const mine = ++seq.current;
    if (!q.trim()) {
      setRes(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const id = setTimeout(() => {
      void window.studio.motion("soundSearch", { q, kind, license }).then(
        (r) => {
          if (seq.current !== mine) return;
          setRes(r);
          setFocus(0);
          setLoading(false);
          setError("");
          void window.studio.motion("soundStatus").then(setStatus, () => {});
        },
        (e: Error) => {
          if (seq.current !== mine) return;
          setLoading(false);
          setError(e.message);
        },
      );
    }, 300);
    return () => clearTimeout(id);
  }, [q, kind, license, like]);

  const similar = (s: OnlineSound) => {
    const mine = ++seq.current;
    stop();
    setLike(s);
    setLoading(true);
    void window.studio.motion("soundSimilar", { id: s.id, license }).then(
      (r) => {
        if (seq.current !== mine) return;
        setRes(r);
        setFocus(0);
        setLoading(false);
      },
      (e: Error) => {
        setLoading(false);
        setError(e.message);
      },
    );
  };

  const list = (res?.results ?? []).filter((r) => only === "all" || r.source === only);
  const sources = [...new Set((res?.results ?? []).map((r) => r.source))];

  const use = async (s: OnlineSound) => {
    if (busy) return;
    stop();
    setBusy(s.id);
    setError("");
    try {
      const got = await window.studio.motion("soundFetch", { id: s.id, kind });
      onPick({ id: got.id, path: got.path, url: got.url, size: got.size, library: true }, got.duration, s.title);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const move = (to: number) => {
    const i = Math.max(0, Math.min(list.length - 1, to));
    setFocus(i);
    rows.current.get(i)?.scrollIntoView({ block: "nearest" });
    // browsing with the arrows auditions, like a sample browser
    if (list[i]) play(list[i].id, list[i].preview, false);
  };
  const keys = (e: React.KeyboardEvent) => {
    const typing = (e.target as HTMLElement).tagName === "INPUT";
    if (e.key === "ArrowDown") move(focus + 1);
    else if (e.key === "ArrowUp") move(focus - 1);
    else if (e.key === "Enter" && list[focus]) void use(list[focus]);
    else if (e.key === " " && !typing && list[focus]) play(list[focus].id, list[focus].preview);
    else return;
    e.preventDefault();
  };
  const signIn = async () => {
    try {
      setStatus(await window.studio.motion("soundLogin"));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="mx-online" onKeyDown={keys}>
      <div className="mx-choice">
        <button className={kind === "sfx" ? "on" : ""} onClick={() => setKind("sfx")}>
          Sound effects
        </button>
        <button className={kind === "music" ? "on" : ""} onClick={() => setKind("music")}>
          Music
        </button>
        <span className="mx-grow" />
        <button
          className={license === "cc0" ? "on" : ""}
          title={license === "cc0" ? "Only CC0, nothing to credit. Click to also show CC BY sounds" : "CC0 and CC BY, the BY ones need a credit in the post. Click for CC0 only"}
          onClick={() => {
            const next = license === "cc0" ? "by" : "cc0";
            setLicense(next);
            localStorage.setItem("motion-sound-license", next);
          }}
        >
          {license === "cc0" ? "no credit needed" : "credit ok"}
        </button>
      </div>
      {like ? (
        <div className="mx-like">
          <Sparkles size={12} /> <span>sounds like {like.title}</span>
          <button className="icon" title="Back to the search" onClick={() => setLike(null)}>
            <X size={12} />
          </button>
        </div>
      ) : (
        <div className="mx-search">
          <Search size={13} />
          <input autoFocus placeholder={kind === "music" ? "search music, like chill lofi" : "search sounds, like whoosh or impact"} value={q} onChange={(e) => setQ(e.target.value)} />
          {loading && <span className="mx-spin" />}
        </div>
      )}
      {!q.trim() && !like && (
        <div className="mx-suggest">
          {SUGGEST[kind].map((w) => (
            <button key={w} onClick={() => setQ(w)}>
              {w}
            </button>
          ))}
        </div>
      )}
      {sources.length > 1 && (
        <div className="mx-suggest mx-sources">
          {(["all", ...sources] as const).map((s) => (
            <button key={s} className={only === s ? "on" : ""} onClick={() => setOnly(s)}>
              {s === "all" ? `all ${res!.results.length}` : `${SOURCE_NAME[s]} ${res!.results.filter((r) => r.source === s).length}`}
            </button>
          ))}
        </div>
      )}
      {error && <p className="mx-note">{error}</p>}
      {res && Object.entries(res.errors).map(([k, v]) => <p key={k} className="mx-dim">{`${k} did not answer: ${v}`}</p>)}
      {res && !list.length && !loading && <p className="mx-dim">Nothing found. Try another word, or switch to {kind === "sfx" ? "music" : "sound effects"}.</p>}
      <div className="mx-results">
        {list.map((s, i) => (
          <div
            key={s.id}
            ref={(el) => {
              if (el) rows.current.set(i, el);
              else rows.current.delete(i);
            }}
            className={`mx-hit${playingId === s.id ? " is-playing" : ""}${focus === i ? " is-focus" : ""}`}
            onClick={() => setFocus(i)}
            onDoubleClick={() => void use(s)}
          >
            <button className="icon" onClick={() => play(s.id, s.preview)} title={playingId === s.id ? "Stop" : "Listen"}>
              {playingId === s.id ? <Pause size={12} /> : <Play size={12} />}
            </button>
            <div className="mx-hit-main">
              <span className="mx-hit-title" title={`${s.title}\n${s.tags.slice(0, 12).join(", ")}`}>
                {s.title}
              </span>
              <span className="mx-hit-meta" title={`${SOURCE_NAME[s.source]}, by ${s.author}`}>
                {s.wave && <img src={s.wave} alt="" loading="lazy" />}
                {s.duration != null && <b>{s.duration < 10 ? s.duration.toFixed(1) : Math.round(s.duration)} s</b>}
                <em className={s.license === "cc0" ? "is-cc0" : ""} title={s.license === "cc0" ? "nothing to credit" : "needs a credit in the post"}>
                  {s.license === "cc0" ? "CC0" : "CC BY"}
                </em>
                {s.downloads != null && <span title={`${s.downloads} downloads${s.ratings ? `, rated ${s.rating?.toFixed(1)} by ${s.ratings}` : ""}`}>{count(s.downloads)}</span>}
                {s.source !== "freesound" && <span>{SOURCE_NAME[s.source]}</span>}
                {s.used && <span className="is-used">used before</span>}
              </span>
            </div>
            {s.fsid && (
              <button className="icon" title="Find sounds like this one" onClick={() => similar(s)}>
                <Sparkles size={12} />
              </button>
            )}
            <button className="mx-use" disabled={Boolean(busy)} onClick={() => void use(s)}>
              {busy === s.id ? "getting" : "use"}
            </button>
          </div>
        ))}
      </div>
      {status && (
        <div className="mx-sound-foot">
          {status.kenney.busy && <p className="mx-dim">getting the Kenney packs, {status.kenney.have} of {status.kenney.total}</p>}
          {status.freesound.key &&
            (status.freesound.signedIn ? (
              <p className="mx-dim">
                Freesound picks come as the original file.{" "}
                <button className="mx-link" onClick={() => void window.studio.motion("soundLogout").then(setStatus)}>
                  sign out
                </button>
              </p>
            ) : (
              <p className="mx-dim">
                Freesound picks come as a 128k mp3 preview.{" "}
                <button className="mx-link" onClick={() => void signIn()}>
                  sign in for the original files
                </button>
              </p>
            ))}
          <p className="mx-dim">Up and down to listen, enter to use. Credits go to assets/credits.json next to the page.</p>
        </div>
      )}
    </div>
  );
}

function DiskSounds({ url, playingId, play, stop, onPick }: { url: string } & Player) {
  const [list, setList] = useState<Sound[] | null>(null);
  const [q, setQ] = useState("");
  const lengths = useRef(new Map<string, number>());
  useEffect(() => {
    void window.studio.motion("sounds", { url }).then(setList, () => setList([]));
  }, [url]);
  const listen = (s: Sound) => {
    play(s.id, s.url);
    const a = new Audio();
    a.preload = "metadata";
    a.onloadedmetadata = () => lengths.current.set(s.id, a.duration);
    a.src = s.url;
  };
  const use = (s: Sound) => {
    stop();
    onPick(s, lengths.current.get(s.id) ?? null);
  };
  const shown = (list ?? []).filter((s) => !q || s.path.toLowerCase().includes(q.toLowerCase()));
  const groups = new Map<string, Sound[]>();
  for (const s of shown) {
    const dir = s.path.split("/").slice(0, -1).join("/") || ".";
    const g = `${s.library ? "library" : "this project"}, ${dir}`;
    groups.set(g, [...(groups.get(g) || []), s]);
  }
  return (
    <>
      <div className="mx-search">
        <Search size={13} />
        <input autoFocus placeholder="search files" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {!list && <p className="mx-dim">looking for sounds</p>}
      {list && !list.length && <p className="mx-dim">No sound files in this folder or in an audio, sfx, sounds or music folder next to it.</p>}
      {[...groups.entries()].map(([g, items]) => (
        <div key={g} className="mx-sounds">
          <h4>{g}</h4>
          {items.map((s) => (
            <div key={s.id} className={`mx-sound${playingId === s.id ? " is-playing" : ""}`}>
              <button className="icon" onClick={() => listen(s)} title={playingId === s.id ? "Stop" : "Listen"}>
                {playingId === s.id ? <Pause size={12} /> : <Play size={12} />}
              </button>
              <span title={s.path}>{fileOf(s.path)}</span>
              <small>{kb(s.size)}</small>
              <button className="mx-use" onClick={() => use(s)}>
                use
              </button>
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

function DraftForm({ draft, onChange, onSubmit, onCancel }: { draft: Draft; onChange(d: Draft): void; onSubmit(): void; onCancel(): void }) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  return (
    <>
      <Head kind="group" title="Custom animation" sub={draft.name} />
      <div className="mx-form">
        <label>
          <span>element</span>
          <input value={draft.selector} onChange={(e) => set({ selector: e.target.value })} />
        </label>
        <div className="mx-choice">
          {(
            [
              ["to", "animate to"],
              ["fromTo", "from and to"],
              ["set", "jump to"],
            ] as const
          ).map(([m, label]) => (
            <button key={m} className={draft.method === m ? "on" : ""} onClick={() => set({ method: m })}>
              {label}
            </button>
          ))}
        </div>
        <label>
          <span>property</span>
          <input list="motion-props-draft" value={draft.prop} onChange={(e) => set({ prop: e.target.value })} />
          <datalist id="motion-props-draft">
            {PROPS.map((p) => (
              <option key={p} value={p}>
                {propName(p)}
              </option>
            ))}
          </datalist>
        </label>
        {draft.method === "fromTo" && (
          <label>
            <span>from</span>
            <input value={draft.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
        )}
        <label>
          <span>{draft.method === "set" ? "value" : "to"}</span>
          <input value={draft.to} onChange={(e) => set({ to: e.target.value })} />
        </label>
        <label>
          <span>starts</span>
          <NumberField value={draft.start} onCommit={(v) => set({ start: Math.max(0, v) })} />
        </label>
        {draft.method !== "set" && (
          <label>
            <span>length</span>
            <NumberField value={draft.duration} onCommit={(v) => set({ duration: Math.max(0.01, v) })} />
          </label>
        )}
      </div>
      {draft.method !== "set" && <EasePicker value={draft.ease} onPick={(e) => set({ ease: e })} />}
      <div className="mx-actions">
        <button className="is-primary" onClick={onSubmit}>
          <Plus size={12} /> add
        </button>
        <button onClick={onCancel}>cancel</button>
      </div>
    </>
  );
}

function NumberField({ value, step = 0.01, onCommit }: { value: number; step?: number; onCommit(v: number): void }) {
  const [v, setV] = useState(String(r3(value)));
  useEffect(() => setV(String(r3(value))), [value]);
  const commit = () => {
    const n = parseFloat(v.replace(",", "."));
    if (Number.isFinite(n) && Math.abs(n - value) > 1e-4) onCommit(n);
    else setV(String(r3(value)));
  };
  // a text field, so the decimal point stays a point whatever the system locale
  return (
    <input
      inputMode="decimal"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const n = (parseFloat(v.replace(",", ".")) || 0) + (e.key === "ArrowUp" ? step : -step) * (e.shiftKey ? 10 : 1);
          setV(String(r3(n)));
        }
      }}
    />
  );
}

function ValueField({ value, onCommit }: { value: Val; onCommit(v: string | number): void }) {
  const [v, setV] = useState(show(value));
  useEffect(() => setV(show(value)), [value]);
  return <input value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== show(value) && onCommit(parseVal(v.replace(/^(-?\d+),(\d+)$/, "$1.$2")))} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}

function TextField({ value, onCommit }: { value: string; onCommit(v: string): void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return <input value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v.trim() && v !== value && onCommit(v.trim())} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}

function Envelope({ lane, length, volume }: { lane: LanePoint[]; length: number; volume: number }) {
  const n = 80;
  const pts: string[] = [];
  for (let i = 0; i <= n; i++) pts.push(`${(i / n) * 100},${(1 - Math.min(1, volume * laneAt(lane, (i / n) * length))) * 30 + 1}`);
  return (
    <svg className="mx-envelope" viewBox="0 0 100 32" preserveAspectRatio="none">
      <polyline points={`0,31 ${pts.join(" ")} 100,31`} />
    </svg>
  );
}

function VolumeField({ value, onCommit }: { value: number; onCommit(v: number): void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <span className="mx-volume">
      <input type="range" min={0} max={1} step={0.01} value={v} onChange={(e) => setV(Number(e.target.value))} onPointerUp={() => Math.abs(v - value) > 1e-3 && onCommit(v)} onKeyUp={() => Math.abs(v - value) > 1e-3 && onCommit(v)} />
      <small>{Math.round(v * 100)}%</small>
    </span>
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
  if (!editable) return <input value={show(value)} disabled title="Carried over from before, not written in this animation" />;
  return <ValueField value={value} onCommit={onCommit} />;
}
