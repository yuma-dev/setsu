// the export view: one set of options for copy and export, opened from the Export button in the
// actions pill. the player's own frame stays where it is but goes invisible, a canvas draws the
// picked shape and look from it, and the title, actions and bar pills stay usable around it.
// mockup and the reasons for the layout: agents/mockups-export/DESIGN.md
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { Check, Copy, Crosshair, Download, Folder, MoveHorizontal, MoveVertical, Pause, Play, RotateCcw } from "lucide-react";
import type { ClipWaveform } from "../../../types/clips";
import { useSettings } from "../../settings/SettingsContext";
import { useToast } from "../../ui/Toast";
import { loadGameIcon } from "../../library/gameIcon";
import { bandPath, binLevels, type TrackView } from "../Waveform";
import { showExportProgress } from "../exportToast";
import { exportClipView, trimSeconds } from "../playerExport";
import {
  LOOK_LABEL,
  MAIN_RATIOS,
  PREF_DEFAULTS,
  QUALITIES,
  QUALITY_LABEL,
  RARE_RATIOS,
  RATIOS,
  aimable,
  cardPngs,
  drawLook,
  lookNow,
  looksFor,
  outSize,
  ratioOf,
  sizeText,
  type CardInfo,
  type ExportPrefs,
  type RatioId,
  type Src,
} from "./shapes";
import "./exportView.css";

const GAP = 18;
const COL = 256;
const BAR = 40;
const WHEEL_STEP = 56;

export interface ExportViewHandle {
  /** copy with the saved settings, view open or not (gamepad) */
  quickCopy: () => void;
}

// the player's global progress listener leaves the toast alone while the view shows its own
let viewBusy = false;
export const isExportViewBusy = () => viewBusy;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Layout {
  /** the player's own frame, where the title and actions pills sit */
  o: Rect;
  left: number;
  right: number;
  top: number;
  bottom: number;
  f: Rect;
  bar: Rect;
  lookW: number;
}

interface Job {
  kind: "copy" | "export";
  p: number;
  done?: boolean;
  path?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** width / height of the clip */
  source: number;
  clipName: string | null;
  createdAt: number | null;
  waveform: ClipWaveform | null;
  tracks: TrackView[] | null;
  handle: MutableRefObject<ExportViewHandle | null>;
  /** file:// url of the clip's thumbnail, for the look thumbs */
  thumb: string | null;
  /** false while the player itself closes, the view then leaves without its exit */
  playerOpen: boolean;
}

interface Tween {
  a: number[];
  b: number[];
  t0: number;
  dur: number;
}

interface Motion {
  f: Tween;
  bar: Tween;
  /** 0 is the plain player, 1 the view */
  p: Tween;
  /** where the player's own bar sits, from the frame's corner, so leaving lands it there */
  home: Rect;
}

// fixed lengths on the mockup's curve, cubic-bezier(.2,.8,.2,1), timed by the clock so a dropped
// frame skips ahead instead of stretching the move. a spring read as slow, its last 10% crawls
const IN_S = 0.45;
const OUT_S = 0.34;
const bez = (p1: number, p2: number, t: number) => 3 * (1 - t) * (1 - t) * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t;
function ease(x: number) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let t = x;
  for (let i = 0; i < 24; i++) {
    const v = bez(0.2, 0.2, t);
    if (Math.abs(v - x) < 1e-5) break;
    if (v < x) lo = t;
    else hi = t;
    t = (lo + hi) / 2;
  }
  return bez(0.8, 1, t);
}
const vec = (r: Rect) => [r.x, r.y, r.w, r.h];
const rect = (v: number[]): Rect => ({ x: v[0], y: v[1], w: v[2], h: v[3] });
const valueAt = (tw: Tween, now: number) => {
  const k = ease(tw.dur > 0 ? (now - tw.t0) / (tw.dur * 1000) : 1);
  return tw.a.map((a, i) => a + (tw.b[i] - a) * k);
};
/** a new target starts a new move from wherever this one is. true while it runs */
function retarget(tw: Tween, to: number[], now: number, dur: number) {
  if (to.some((v, i) => Math.abs(v - tw.b[i]) > 0.5)) {
    tw.a = valueAt(tw, now);
    tw.b = to;
    tw.t0 = now;
    tw.dur = dur;
  }
  return now - tw.t0 < tw.dur * 1000;
}

const FADE_MS = 260;

const glyphStyle = (id: RatioId, source: number, k = 12): CSSProperties => {
  const a = ratioOf(id, source);
  const s = k * 1.3;
  return a >= 1 ? { width: s, height: s / a } : { width: s * a, height: s };
};

function sourceNow(): Src | null {
  const v = document.getElementById("video-player") as HTMLVideoElement | null;
  if (!v || !v.videoWidth) return null;
  const fc = document.getElementById("frame-canvas") as HTMLCanvasElement | null;
  // paused and scrubbing, the frame engine paints the frame letterboxed into its canvas
  if (fc && v.paused && fc.style.visibility === "visible" && fc.width > 1) {
    const s = Math.min(fc.width / v.videoWidth, fc.height / v.videoHeight);
    const w = Math.round(v.videoWidth * s);
    const h = Math.round(v.videoHeight * s);
    return {
      img: fc,
      x: Math.round((fc.width - w) / 2),
      y: Math.round((fc.height - h) / 2),
      w,
      h,
    };
  }
  return { img: v, x: 0, y: 0, w: v.videoWidth, h: v.videoHeight };
}

/** a look at the picked shape, from the clip's thumbnail */
function Thumb({ look, w, h, a, source, aim, thumb }: { look: string; w: number; h: number; a: number; source: number; aim: number; thumb: string | null }) {
  // backslashes in a windows path are escapes inside css url()
  const img = thumb ? `url("${thumb.replace(/\\/g, "/").replace(/^file:\/\/(?!\/)/, "file:///")}")` : "none";
  const layer = (style: CSSProperties) => <i style={{ backgroundImage: img, ...style }} />;
  const blur = layer({
    inset: "-10%",
    backgroundSize: "cover",
    backgroundPosition: "50% 50%",
    filter: "blur(4px) brightness(0.55) saturate(1.3)",
  });
  let body;
  if (look === "crop")
    body = layer({
      inset: 0,
      backgroundSize: "cover",
      backgroundPosition: a < source ? `${aim}% 50%` : `50% ${aim}%`,
    });
  else if (look === "blur")
    body = [
      blur,
      layer({
        inset: 0,
        backgroundSize: "contain",
        backgroundRepeat: "no-repeat",
        backgroundPosition: "50% 50%",
      }),
    ];
  else if (look === "stack") {
    const band = (a / source) * 100;
    body = [
      blur,
      layer({
        left: 0,
        right: 0,
        top: "5%",
        height: `${band}%`,
        backgroundSize: "cover",
        backgroundPosition: "50% 50%",
      }),
      layer({
        left: 0,
        right: 0,
        top: `${5 + band + 0.8}%`,
        bottom: 0,
        backgroundSize: "cover",
        backgroundPosition: `${aim}% 50%`,
      }),
    ];
  } else {
    const sw = Math.min(0.9 * w, 0.58 * h * source);
    body = layer({
      left: (w - sw) / 2,
      top: (h - sw / source) / 2,
      width: sw,
      height: sw / source,
      borderRadius: 3,
      backgroundSize: "cover",
      backgroundPosition: "50% 50%",
    });
  }
  return (
    <span className={`ex-thumb${look === "framed" ? " framed" : ""}`} style={{ width: w, height: h }}>
      {body}
    </span>
  );
}

function Wave({ waveform, ordinal, color, on }: { waveform: ClipWaveform | null; ordinal: number; color: string; on: boolean }) {
  const d = useMemo(() => {
    const data = waveform?.tracks.find((t) => t.ordinal === ordinal) ?? waveform?.tracks[0];
    const levels = on && data ? binLevels(data.peak) : new Array<number>(240).fill(0);
    return bandPath(levels, 11, 0, 1);
  }, [waveform, ordinal, on]);
  return (
    <svg viewBox="0 0 100 26" preserveAspectRatio="none">
      <path
        d={d}
        style={{
          fill: on ? color : "#ffffff66",
          filter: on ? "url(#ex-glow)" : undefined,
        }}
      />
    </svg>
  );
}

export default function ExportView({ open, onClose, source, clipName, createdAt, waveform, tracks, handle, thumb, playerOpen }: Props) {
  const { settings, set } = useSettings();
  const toast = useToast();
  const prefs: ExportPrefs = useMemo(() => ({ ...PREF_DEFAULTS, ...(settings.exportView ?? {}) }), [settings.exportView]);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const save = useCallback((patch: Partial<ExportPrefs>) => void set("exportView", { ...prefsRef.current, ...patch }), [set]);

  // per clip: where the crop sits and which tracks are off
  const [aim, setAim] = useState(50);
  const aimRef = useRef(50);
  aimRef.current = aim;
  const [off, setOff] = useState<number[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [dragging, setDragging] = useState(false);
  const [flash, setFlash] = useState({ n: 0, playing: false });
  const [folder, setFolder] = useState("");
  const [game, setGame] = useState<string | null>(null);
  const [wheelIdx, setWheelIdx] = useState(Math.max(0, RARE_RATIOS.indexOf(prefs.ratio)));
  const openRef = useRef(open);
  openRef.current = open;
  const playerOpenRef = useRef(playerOpen);
  playerOpenRef.current = playerOpen;
  // mounted from opening until the way out has played
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  const leaving = present && !open;

  useEffect(() => {
    setAim(50);
    setOff([]);
    setJob(null);
    setGame(null);
    if (!clipName) return;
    let live = true;
    loadGameIcon(clipName)
      .then((icon) => {
        if (live) setGame(icon.game?.name ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [clipName]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void window.clips.exportFolder(prefs.folder).then((dir) => {
      if (live) setFolder(dir);
    });
    return () => {
      live = false;
    };
  }, [open, prefs.folder]);

  useEffect(() => {
    if (!open) setMenu(null);
  }, [open]);

  const a = ratioOf(prefs.ratio, source);
  const look = lookNow(prefs, source);
  const canAim = aimable(look, a, source);
  const looks = looksFor(prefs.ratio, source);
  const lookW = looks.length ? Math.max(96, (a < 1 ? Math.min(60, 100 * a) : a > 1.5 ? 96 : 72) + 28) : 0;

  // everything is placed from the player frame's rect, the frame itself never moves
  const measure = useCallback(() => {
    const cont = document.getElementById("player-container");
    const fp = document.getElementById("fullscreen-player");
    if (!cont || !fp) return;
    const c = cont.getBoundingClientRect();
    const r = fp.getBoundingClientRect();
    const o = { x: r.left - c.left, y: r.top - c.top, w: r.width, h: r.height };
    const left = o.x + 14;
    const right = o.x + o.w - 14;
    // under the pills and the shape caption
    const top = o.y + 14 + 30 + 30;
    const bottom = o.y + o.h - 14;
    const lx = left + (lookW ? lookW + GAP : 0);
    const rx = right - COL - GAP;
    const ty = top;
    const by = bottom - BAR - 12;
    const fw = Math.max(40, Math.min(rx - lx, (by - ty) * a));
    const fh = fw / a;
    const f = {
      x: lx + (rx - lx - fw) / 2,
      y: ty + (by - ty - fh) / 2,
      w: fw,
      h: fh,
    };
    // a bit wider than a tall frame so the timeline stays usable
    const cx = f.x + f.w / 2;
    const room = 2 * Math.min(cx - lx, rx - cx);
    const bw = Math.max(200, Math.min(840, room, Math.max(f.w, 520)));
    const bar = { x: cx - bw / 2, y: f.y + f.h + 12, w: bw, h: BAR };
    setLayout({ o, left, right, top, bottom, f, bar, lookW });
  }, [a, lookW]);

  useLayoutEffect(() => {
    if (!present) return;
    measure();
    const cont = document.getElementById("player-container");
    if (!cont) return;
    const ro = new ResizeObserver(measure);
    ro.observe(cont);
    return () => ro.disconnect();
  }, [present, measure]);

  const cardInfo = useCallback((): CardInfo => {
    const input = document.getElementById("clip-title") as HTMLInputElement | null;
    return {
      title: input?.value || "Untitled clip",
      game,
      date: createdAt
        ? new Date(createdAt).toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
          })
        : "",
      font: getComputedStyle(document.body).fontFamily,
    };
  }, [game, createdAt]);

  // the preview and all of its motion in one loop. the frame springs from the player's own rect to
  // its spot and back, and the canvas is redrawn at the in-between size every frame so a new shape
  // re-crops instead of stretching. paused, it only redraws for a few frames after a change so a
  // sharper paused frame from the frame engine still lands
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const underRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const dimRef = useRef<HTMLDivElement | null>(null);
  const glowRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const ghostRef = useRef<HTMLCanvasElement | null>(null);
  const motion = useRef<Motion | null>(null);
  const layoutRef = useRef<Layout | null>(layout);
  layoutRef.current = layout;
  const geomRef = useRef({ a, source });
  geomRef.current = { a, source };
  const snap = useRef<{ c: HTMLCanvasElement; at: number } | null>(null);
  const drawnLook = useRef<string | null>(null);
  const dirty = useRef(0);
  const draggingRef = useRef(false);
  draggingRef.current = dragging;
  useEffect(() => {
    dirty.current = 12;
  }, [layout, look, aim, game, prefs.ratio]);
  const hasLayout = layout !== null;

  useLayoutEffect(() => {
    if (!present || !hasLayout) return;
    const cv = canvasRef.current;
    const cont = document.getElementById("player-container");
    const L0 = layoutRef.current;
    if (!cv || !cont || !L0) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const card = look === "framed" ? cardInfo() : null;
    const dpr = window.devicePixelRatio || 1;

    let m = motion.current;
    if (!m) {
      // read before the class moves the bar
      const c = cont.getBoundingClientRect();
      const br = cont.querySelector(".pl-bar")?.getBoundingClientRect();
      const bw = Math.min(840, L0.o.w * 0.8);
      const home =
        br && br.width > 0
          ? {
              x: br.left - c.left - L0.o.x,
              y: br.top - c.top - L0.o.y,
              w: br.width,
              h: br.height,
            }
          : { x: (L0.o.w - bw) / 2, y: L0.o.h - 14 - BAR, w: bw, h: BAR };
      // a reopen right as the last exit finished can keep these elements, finish hid them
      for (const el of [underRef.current, layerRef.current]) if (el) el.style.visibility = "";
      const still = (v: number[]): Tween => ({ a: v, b: v, t0: 0, dur: 0 });
      m = motion.current = {
        f: still(vec(L0.o)),
        bar: still([L0.o.x + home.x, L0.o.y + home.y, home.w, home.h]),
        p: still([0]),
        home,
      };
    } else if (drawnLook.current && drawnLook.current !== look && cv.width > 2) {
      // a new look fades in over the last frame of the old one
      const c = document.createElement("canvas");
      c.width = cv.width;
      c.height = cv.height;
      c.getContext("2d")?.drawImage(cv, 0, 0);
      snap.current = { c, at: performance.now() };
    }
    const mo = m;

    let raf = 0;
    let last = "";
    let n = 0;
    let barSet = "";
    const finish = () => {
      cancelAnimationFrame(raf);
      // gone before the class comes off, else the view covers the player for the frame until unmount
      for (const el of [underRef.current, layerRef.current]) if (el) el.style.visibility = "hidden";
      cont.classList.remove("exporting");
      for (const k of ["--ex-bar-x", "--ex-bar-y", "--ex-bar-w"]) cont.style.removeProperty(k);
      motion.current = null;
      snap.current = null;
      drawnLook.current = null;
      setPresent(false);
    };
    const place = (el: HTMLElement | null | undefined, r: Rect) => {
      if (!el) return;
      el.style.left = `${r.x}px`;
      el.style.top = `${r.y}px`;
      el.style.width = `${r.w}px`;
      el.style.height = `${r.h}px`;
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const L = layoutRef.current;
      if (!L) return;
      const now = performance.now();
      const out = !openRef.current;
      if (out && !playerOpenRef.current) {
        finish();
        return;
      }
      const tf = out ? L.o : L.f;
      const tb = out
        ? {
            x: L.o.x + mo.home.x,
            y: L.o.y + mo.home.y,
            w: mo.home.w,
            h: mo.home.h,
          }
        : L.bar;
      const dur = out ? OUT_S : IN_S;
      // all three are retargeted every frame, none may short circuit the others
      const m1 = retarget(mo.f, vec(tf), now, dur);
      const m2 = retarget(mo.bar, vec(tb), now, dur);
      const m3 = retarget(mo.p, [out ? 0 : 1], now, dur);
      const moving = m1 || m2 || m3;
      if (out && !moving) {
        finish();
        return;
      }
      const p = valueAt(mo.p, now)[0];
      const bar = rect(valueAt(mo.bar, now));

      const f = rect(valueAt(mo.f, now));
      place(frameRef.current, f);
      if (dimRef.current) dimRef.current.style.opacity = `${p}`;
      const sig0 = `${Math.round(bar.x - L.o.x)}:${Math.round(bar.y - L.o.y)}:${Math.round(bar.w)}`;
      if (sig0 !== barSet) {
        barSet = sig0;
        cont.style.setProperty("--ex-bar-x", `${bar.x - L.o.x}px`);
        cont.style.setProperty("--ex-bar-y", `${bar.y - L.o.y}px`);
        cont.style.setProperty("--ex-bar-w", `${bar.w}px`);
      }
      const ew = f.w * 0.16 + f.h * 0.14 + 40;
      const eh = f.h * 0.1 + 36;
      place(glowRefs.current[0], {
        x: f.x - ew,
        y: f.y - eh,
        w: f.w + 2 * ew,
        h: f.h + 2 * eh,
      });
      place(glowRefs.current[1], {
        x: f.x - f.w * 0.03,
        y: f.y - f.h * 0.03,
        w: f.w * 1.06,
        h: f.h * 1.06,
      });
      const gh = ghostRef.current;
      if (gh && (draggingRef.current || moving)) {
        const { a: ga, source: gs } = geomRef.current;
        const k = aimRef.current / 100;
        place(gh, ga < gs ? { x: f.x - (f.h * gs - f.w) * k, y: f.y, w: f.h * gs, h: f.h } : { x: f.x, y: f.y - (f.w / gs - f.h) * k, w: f.w, h: f.w / gs });
      }

      const cw = Math.max(2, Math.round(f.w * dpr));
      const ch = Math.max(2, Math.round(f.h * dpr));
      let resized = false;
      if (cv.width !== cw || cv.height !== ch) {
        cv.width = cw;
        cv.height = ch;
        resized = true;
      }
      const sn = snap.current;
      const fading = sn !== null && now - sn.at < FADE_MS;
      const v = document.getElementById("video-player") as HTMLVideoElement | null;
      const fc = document.getElementById("frame-canvas");
      const sig = `${v?.currentTime}:${fc?.style.visibility}`;
      const still = v?.paused && sig === last && dirty.current <= 0 && !draggingRef.current;
      if (still && !resized && !moving && !fading && !sn) return;
      last = sig;
      if (dirty.current > 0) dirty.current--;
      const src = sourceNow();
      if (!src) return;
      drawLook(ctx, cw, ch, look, src, aimRef.current / 100, card);
      drawnLook.current = look;
      // coming in and going out, the other looks grow out of and back into the plain picture
      if (look !== "crop" && p < 0.999) {
        // squared so the look shows up late, once the frame is near its shape
        ctx.globalAlpha = 1 - p * p;
        drawLook(ctx, cw, ch, "orig", src, 0.5, null);
        ctx.globalAlpha = 1;
      }
      if (sn) {
        const t = (now - sn.at) / FADE_MS;
        if (t < 1) {
          // contained, the old frame keeps its size and proportions while the new one takes over
          const s = Math.min(cw / sn.c.width, ch / sn.c.height);
          const dw = sn.c.width * s;
          const dh = sn.c.height * s;
          ctx.globalAlpha = 1 - t * t * (3 - 2 * t);
          ctx.drawImage(sn.c, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
          ctx.globalAlpha = 1;
        } else snap.current = null;
      }
      // the glow only needs a few frames a second, unless it moves
      if (moving || resized || n++ % 4 === 0) {
        const gh2 = Math.max(2, Math.round((48 * f.h) / Math.max(1, f.w)));
        for (const g of glowRefs.current) {
          if (!g) continue;
          if (g.width !== 48 || g.height !== gh2) {
            g.width = 48;
            g.height = gh2;
          }
          g.getContext("2d")?.drawImage(cv, 0, 0, g.width, g.height);
        }
      }
      if (gh && draggingRef.current) gh.getContext("2d")?.drawImage(src.img, src.x, src.y, src.w, src.h, 0, 0, gh.width, gh.height);
      // swapped in the same frame the preview first paints, so the picture never blinks
      if (!out && !cont.classList.contains("exporting")) cont.classList.add("exporting");
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [present, hasLayout, look, cardInfo]);

  // unmounted mid-view, the player gets its frame back
  useEffect(
    () => () => {
      const cont = document.getElementById("player-container");
      cont?.classList.remove("exporting");
    },
    [],
  );

  const togglePlay = useCallback(() => {
    document.getElementById("video-click-target")?.click();
    const v = document.getElementById("video-player") as HTMLVideoElement | null;
    setFlash((f) => ({ n: f.n + 1, playing: !!v && !v.paused }));
  }, []);

  // export runs report through the shared export-progress channel
  const jobRef = useRef<Job | null>(null);
  jobRef.current = job;
  useEffect(() => {
    return window.clips.onExportProgress((progress: number) => {
      const j = jobRef.current;
      if (!viewBusy || !j || j.done) return;
      const p = Math.max(0, Math.min(100, Number(progress) || 0));
      if (openRef.current) setJob({ ...j, p: p / 100 });
      else if (p < 100) showExportProgress(p, 100, j.kind === "copy");
    });
  }, []);

  const run = useCallback(
    async (kind: "copy" | "export") => {
      if (viewBusy) return;
      const p = prefsRef.current;
      if (p.primary !== kind) save({ primary: kind });
      const lk = lookNow(p, source);
      const [W, H] = outSize(p, source);
      let card = null;
      if (lk === "framed") card = cardPngs(W, H, cardInfo(), source);
      const view = {
        look: lk,
        aim: aimRef.current,
        outW: W,
        outH: H,
        format: p.format,
        quality: p.quality,
        discord: p.discord,
        fps: p.fps,
        codec: p.codec,
        gifFps: p.gifFps,
        split: p.split,
        ending: p.ending,
        title: (document.getElementById("clip-title") as HTMLInputElement | null)?.value || "",
        card,
      };
      viewBusy = true;
      setJob({ kind, p: 0 });
      if (!openRef.current) showExportProgress(0, 100, kind === "copy");
      try {
        const res = await exportClipView(kind === "copy" ? "clipboard" : "file", view, off);
        setJob({ kind, p: 1, done: true, path: res.path });
        if (!openRef.current) showExportProgress(100, 100, kind === "copy");
        if (kind === "copy") window.setTimeout(() => setJob((j) => (j?.kind === "copy" && j.done ? null : j)), 2200);
      } catch (err) {
        setJob(null);
        toast.show(err instanceof Error && err.message ? `Export failed: ${err.message}` : "Export failed", "error");
      } finally {
        viewBusy = false;
      }
    },
    [save, source, cardInfo, off, toast],
  );

  handle.current = { quickCopy: () => void run("copy") };

  // escape closes the view, not the player; enter runs the filled button
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]");
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (menu) setMenu(null);
        else onClose();
      } else if (e.key === "Enter" && !typing && !e.repeat) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void run(prefsRef.current.primary);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, menu, onClose, run]);

  // a change after a finished export makes it a new one
  const change = (patch: Partial<ExportPrefs>) => {
    if (job?.done) setJob(null);
    save(patch);
  };
  const pickRatio = (id: RatioId) => {
    if (RARE_RATIOS.includes(id)) setWheelIdx(RARE_RATIOS.indexOf(id));
    change({ ratio: id });
  };
  const stepWheel = (dir: number) => {
    const i = Math.min(RARE_RATIOS.length - 1, Math.max(0, wheelIdx + dir));
    if (i === wheelIdx && RARE_RATIOS.includes(prefs.ratio)) return;
    setWheelIdx(i);
    change({ ratio: RARE_RATIOS[i] });
  };

  // the picture: click plays, drag aims, right click opens the menu
  const drag = useRef<{
    x: number;
    y: number;
    aim: number;
    moved: boolean;
  } | null>(null);
  const onPreviewDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, aim, moved: false };
  };
  const onPreviewMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !layout) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    if (!canAim) return;
    setDragging(true);
    // the picture moves with the pointer, the range is the part of the recording that is cut
    const { w, h } = layout.f;
    let range: number;
    let delta: number;
    if (look === "stack") {
      const zoomH = h - (h * 0.05 + w / source + Math.max(2, w * 0.004));
      range = Math.max(1, zoomH * source - w);
      delta = dx;
    } else if (a < source) {
      range = h * source - w;
      delta = dx;
    } else {
      range = w / source - h;
      delta = dy;
    }
    const next = Math.max(0, Math.min(100, d.aim - (delta / Math.max(1, range)) * 100));
    aimRef.current = next;
    setAim(next);
  };
  const onPreviewUp = () => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    if (d && !d.moved) togglePlay();
    else if (d?.moved && job?.done) setJob(null);
  };

  // the lit chip slides to the picked shape, to the wheel's middle slot for the rare ones
  const rbarRef = useRef<HTMLDivElement | null>(null);
  const litRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const bar = rbarRef.current;
    const lit = litRef.current;
    if (!bar || !lit) return;
    const rare = RARE_RATIOS.includes(prefs.ratio);
    const el = bar.querySelector<HTMLElement>(rare ? ".ex-wheel" : `[data-r="${prefs.ratio}"]`);
    if (!el) return;
    lit.style.transform = `translateX(${rare ? el.offsetLeft + (el.offsetWidth - WHEEL_STEP) / 2 : el.offsetLeft}px)`;
    lit.style.width = `${rare ? WHEEL_STEP : el.offsetWidth}px`;
    // placed first without a slide
    if (!lit.dataset.ready)
      requestAnimationFrame(() => {
        lit.dataset.ready = "1";
      });
  });

  // the look card stays for its way out when the new shape has no looks
  const lastLooks = useRef({ looks, lookW, a });
  if (looks.length) lastLooks.current = { looks, lookW, a };
  const lc = lastLooks.current;

  if (!present) return null;

  const L = layout;
  const ghost = L && look === "crop" && canAim;
  const [W, H] = outSize(prefs, source);
  const size = sizeText(prefs, source, trimSeconds());
  const rare = RARE_RATIOS.includes(prefs.ratio);
  const r = RATIOS[prefs.ratio];

  // sound rows: the mixer's visible tracks, or the one track of a single-track clip
  const multi = (tracks?.length ?? 0) > 1;
  const rows = multi
    ? (tracks ?? [])
        .filter((t) => !t.hidden)
        .map((t) => ({
          ordinal: t.ordinal,
          name: t.name,
          color: t.color,
          muted: t.muted,
        }))
    : waveform?.tracks.length
      ? [
          {
            ordinal: 0,
            name: "Sound",
            color: tracks?.[0]?.color && tracks[0].color.toLowerCase() !== "#ffffff" ? tracks[0].color : "#f4f4f6",
            muted: false,
          },
        ]
      : [];
  const toggleTrack = (ordinal: number) => {
    if (job?.done) setJob(null);
    setOff((o) => (o.includes(ordinal) ? o.filter((x) => x !== ordinal) : [...o, ordinal]));
  };

  const goButton = (kind: "copy" | "export") => {
    const j = job?.kind === kind ? job : null;
    const label = kind === "copy" ? (j ? (j.done ? "Copied" : "Copying") : "Copy") : j ? (j.done ? "Saved" : `${Math.round(j.p * 100)}%`) : "Export";
    const Icon = j?.done ? Check : kind === "copy" ? Copy : Download;
    return (
      <button type="button" className={prefs.primary === kind ? "pri" : undefined} disabled={Boolean(job && !job.done)} onClick={() => void run(kind)}>
        {j && !j.done ? <i className="pr" style={{ width: `${j.p * 100}%` }} /> : null}
        <Icon size={14} />
        <span>{label}</span>
      </button>
    );
  };

  const fileName = `${(document.getElementById("clip-title") as HTMLInputElement | null)?.value || "clip"}.${prefs.format}`;
  const folderName = folder.split(/[\\/]/).filter(Boolean).pop() || folder;

  return (
    <>
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <filter id="ex-glow" x="-10%" y="-100%" width="120%" height="300%">
            <feGaussianBlur stdDeviation="0.6" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
      </svg>
      {L ? (
        <div ref={underRef} className="ex-under" aria-hidden="true">
          <div ref={dimRef} className="ex-dim" style={{ opacity: 0 }} />
          <canvas
            ref={(el) => {
              glowRefs.current[0] = el;
            }}
            className="ex-glow ex-glow-wide"
          />
          <canvas
            ref={(el) => {
              glowRefs.current[1] = el;
            }}
            className="ex-glow ex-glow-frame"
          />
        </div>
      ) : null}
      {L ? (
        <div ref={layerRef} className={`ex-layer${leaving ? " leaving" : ""}`} onContextMenu={(e) => e.preventDefault()}>
          {/* shapes: centered between the title and actions pills, the rare ones on a wheel */}
          <div className="ex-shapes" style={{ left: L.o.x + L.o.w / 2, top: L.o.y + 14 }}>
            <div className="pl-pill ex-rbar" ref={rbarRef}>
              <i className="ex-lit" ref={litRef} />
              {MAIN_RATIOS.map((id) => (
                <button key={id} type="button" data-r={id} className={prefs.ratio === id ? "on" : undefined} onClick={() => pickRatio(id)}>
                  <i className="ex-gl" style={glyphStyle(id, source)} />
                  {RATIOS[id].label}
                </button>
              ))}
              <span className="ex-div" />
              <div
                className={`ex-wheel${rare ? " on" : ""}`}
                title="More shapes, scroll or drag"
                onWheel={(e) => stepWheel((e.deltaY || e.deltaX) > 0 ? 1 : -1)}
                onPointerDown={(e) => {
                  const startX = e.clientX;
                  let x = startX;
                  const el = e.currentTarget;
                  el.setPointerCapture(e.pointerId);
                  let moved = false;
                  const move = (ev: PointerEvent) => {
                    const dx = ev.clientX - x;
                    if (Math.abs(dx) >= 18) {
                      moved = true;
                      stepWheel(dx < 0 ? 1 : -1);
                      x = ev.clientX;
                    }
                  };
                  const up = (ev: PointerEvent) => {
                    el.removeEventListener("pointermove", move);
                    el.removeEventListener("pointerup", up);
                    if (moved) return;
                    // a plain click picks the item under it
                    const it = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-wi]");
                    const i = it ? Number(it.dataset.wi) : wheelIdx;
                    setWheelIdx(i);
                    change({ ratio: RARE_RATIOS[i] });
                  };
                  el.addEventListener("pointermove", move);
                  el.addEventListener("pointerup", up);
                }}
              >
                <div
                  className="ex-roll"
                  style={{
                    transform: `translateX(${66 - WHEEL_STEP / 2 - wheelIdx * WHEEL_STEP}px)`,
                  }}
                >
                  {RARE_RATIOS.map((id, i) => (
                    <div
                      key={id}
                      data-wi={i}
                      className={`ex-it${i === wheelIdx ? " cur" : ""}`}
                      style={{
                        opacity: i === wheelIdx ? 1 : Math.max(0.2, 0.9 - Math.abs(i - wheelIdx) * 0.45),
                      }}
                    >
                      <i className="ex-gl" style={glyphStyle(id, source, 11)} />
                      {RATIOS[id].label}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="ex-cap">
              <b>{r.strong}</b>
              {prefs.ratio === "orig" ? `, ${W} x ${H}` : r.hint}
            </div>
          </div>

          {/* looks, under the title */}
          {lc.looks.length ? (
            <div
              className={`pl-pill ex-w ex-looks${looks.length ? "" : " gone"}`}
              style={{
                left: L.left,
                top: L.top,
                width: lc.lookW,
                maxHeight: L.bottom - L.top,
                animationDelay: "25ms",
              }}
            >
              <h5>Look</h5>
              <div className="ex-lks">
                {lc.looks.map((k) => {
                  const tw = lc.lookW - 28;
                  return (
                    <button key={k} type="button" className={`ex-lk${look === k ? " on" : ""}`} onClick={() => change({ look: k })}>
                      <Thumb look={k} w={tw} h={tw / lc.a} a={lc.a} source={source} aim={aim} thumb={thumb} />
                      {LOOK_LABEL[k]}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* the picture */}
          {ghost ? <canvas ref={ghostRef} width={160} height={Math.round(160 / source)} className={`ex-ghost${dragging ? " on" : ""}`} /> : null}
          <div
            ref={frameRef}
            className={`ex-frame${canAim ? " grab" : ""}${dragging ? " grabbing" : ""}`}
            onPointerDown={onPreviewDown}
            onPointerMove={onPreviewMove}
            onPointerUp={onPreviewUp}
            onPointerCancel={onPreviewUp}
            onContextMenu={(e) => {
              e.preventDefault();
              const c = document.getElementById("player-container")?.getBoundingClientRect();
              setMenu({
                x: e.clientX - (c?.left ?? 0),
                y: e.clientY - (c?.top ?? 0),
              });
            }}
          >
            <canvas ref={canvasRef} />
            {canAim ? (
              <div className="ex-hint">
                {a < source || look === "stack" ? <MoveHorizontal size={11} /> : <MoveVertical size={11} />}
                drag to aim{look === "stack" ? " the zoom" : ""}
              </div>
            ) : null}
            {flash.n > 0 ? (
              <div key={flash.n} className="pl-flash" aria-hidden="true">
                <svg width="30" height="30" viewBox="0 0 24 24" fill="#fff">
                  <path d={flash.playing ? "M7 5l12 7-12 7z" : "M7 5h4v14H7zM13 5h4v14h-4z"} />
                </svg>
              </div>
            ) : null}
          </div>

          {/* settings, under the actions pill */}
          <div
            className="ex-col"
            style={{
              left: L.right - COL,
              top: L.top,
              width: COL,
              maxHeight: L.bottom - L.top,
            }}
          >
            <div className="pl-pill ex-w" style={{ animationDelay: "25ms" }}>
              <h5>
                {prefs.format === "gif" ? "GIF" : "Quality"}
                <span className="r">{size}</span>
              </h5>
              <div className="ex-seg">
                <button type="button" className={prefs.format === "mp4" ? "on" : undefined} onClick={() => change({ format: "mp4" })}>
                  MP4
                </button>
                <button type="button" className={prefs.format === "gif" ? "on" : undefined} onClick={() => change({ format: "gif" })}>
                  GIF
                </button>
              </div>
              {/* both kept, the one not in use folds away */}
              <div className={`ex-fold${prefs.format === "gif" ? "" : " shut"}`}>
                <div>
                  <div className="ex-row" style={{ marginTop: 8 }}>
                    <span className="grow">Width</span>
                    <div className="ex-seg fit">
                      {([480, 640] as const).map((v) => (
                        <button key={v} type="button" className={prefs.gifW === v ? "on" : undefined} onClick={() => change({ gifW: v })}>
                          {v}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="ex-row">
                    <span className="grow">Smoothness</span>
                    <div className="ex-seg fit">
                      {([15, 30] as const).map((v) => (
                        <button key={v} type="button" className={prefs.gifFps === v ? "on" : undefined} onClick={() => change({ gifFps: v })}>
                          {v} fps
                        </button>
                      ))}
                    </div>
                  </div>
                  {trimSeconds() > 12 ? (
                    <div className="ex-warn">
                      {trimSeconds().toFixed(1)} s is long for a GIF, it comes out {size.replace("about ", "around ")}. Trim it in the bar below to make it
                      smaller.
                    </div>
                  ) : null}
                </div>
              </div>
              <div className={`ex-fold${prefs.format === "gif" ? " shut" : ""}`}>
                <div>
                  <div className={`ex-qs${prefs.discord ? " off" : ""}`}>
                    <div className="tr">
                      <div
                        className="fill"
                        style={{
                          width: `${(QUALITIES.indexOf(prefs.quality) / 3) * 100}%`,
                        }}
                      />
                      {QUALITIES.map((q, j) => (
                        <button
                          key={q}
                          type="button"
                          aria-label={QUALITY_LABEL[q]}
                          className={`st${j <= QUALITIES.indexOf(prefs.quality) ? " past" : ""}`}
                          style={{ left: `${(j / 3) * 100}%` }}
                          onClick={() => change({ quality: q })}
                        >
                          <i />
                        </button>
                      ))}
                      <div
                        className="knob"
                        style={{
                          left: `${(QUALITIES.indexOf(prefs.quality) / 3) * 100}%`,
                        }}
                      />
                    </div>
                    <div className="lb">
                      {QUALITIES.map((q) => (
                        <button key={q} type="button" className={prefs.quality === q ? "on" : undefined} onClick={() => change({ quality: q })}>
                          {QUALITY_LABEL[q]}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`ex-row click${prefs.discord ? " on" : ""}`}
                    style={{ marginTop: 8 }}
                    onClick={() => change({ discord: !prefs.discord })}
                  >
                    <span className="grow">Fit for Discord, under 20 MB</span>
                    <span className="ex-sw" />
                  </button>
                  <div className="ex-sep" />
                  <div className="ex-row">
                    <span className="grow">Size</span>
                    <div className="ex-seg fit">
                      {([720, 1080] as const).map((v) => (
                        <button key={v} type="button" className={prefs.res === v ? "on" : undefined} onClick={() => change({ res: v })}>
                          {v}p
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="ex-row">
                    <span className="grow">Frame rate</span>
                    <div className="ex-seg fit">
                      {([30, 60] as const).map((v) => (
                        <button key={v} type="button" className={prefs.fps === v ? "on" : undefined} onClick={() => change({ fps: v })}>
                          {v}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className={`ex-row${prefs.discord ? " off" : ""}`}>
                    <span className="grow">Codec</span>
                    <div className="ex-seg fit">
                      <button type="button" className={prefs.codec === "h264" ? "on" : undefined} onClick={() => change({ codec: "h264" })}>
                        H.264
                      </button>
                      <button type="button" className={prefs.codec === "av1" ? "on" : undefined} onClick={() => change({ codec: "av1" })}>
                        AV1
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {rows.length ? (
              <div className={`ex-fold ex-card${prefs.format === "gif" ? " shut" : ""}`}>
                <div>
                  <div className="pl-pill ex-w" style={{ animationDelay: "50ms" }}>
                    <h5>
                      Sound<span className="r">your mix from the player</span>
                    </h5>
                    {rows.map((t) => {
                      const on = !t.muted && !off.includes(t.ordinal);
                      return (
                        <button
                          key={t.ordinal}
                          type="button"
                          className={`ex-trk${on ? " on" : ""}`}
                          disabled={t.muted}
                          title={t.muted ? "Muted in the player" : undefined}
                          onClick={() => toggleTrack(t.ordinal)}
                        >
                          <span className="nm">{t.name}</span>
                          <span className="mini">
                            <Wave waveform={waveform} ordinal={t.ordinal} color={t.color} on={on} />
                          </span>
                          <span className={`ex-sw${on ? " on" : ""}`} />
                        </button>
                      );
                    })}
                    {multi ? (
                      <>
                        <div className="ex-sep" />
                        <button type="button" className={`ex-row click${prefs.split ? " on" : ""}`} onClick={() => change({ split: !prefs.split })}>
                          <span className="grow">Keep tracks separate</span>
                          <span className="ex-sw" />
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            <div className="pl-pill ex-w" style={{ animationDelay: "75ms" }}>
              <div className="ex-go">
                {goButton("copy")}
                {goButton("export")}
              </div>
              <div className="ex-sum">
                <span>
                  {W} x {H}, {prefs.format === "gif" ? prefs.gifFps : prefs.fps} fps
                </span>
                <b>{size}</b>
              </div>
              <div className="ex-file">
                <Folder size={13} />
                <button
                  type="button"
                  className="ex-file-where"
                  title="Change the folder"
                  onClick={() => {
                    void window.clips.exportPickFolder(prefs.folder).then((dir) => {
                      if (dir) change({ folder: dir });
                    });
                  }}
                >
                  <span className="nm">{fileName}</span> in {folderName}
                </button>
                {job?.kind === "export" && job.done && job.path ? (
                  <button type="button" className="ex-lnk" onClick={() => void window.clips.exportReveal(job.path as string)}>
                    Show
                  </button>
                ) : null}
              </div>
              {/* the ending: on, in plain sight, and the least interesting thing here */}
              <button type="button" className="ex-plain" onClick={() => change({ ending: !prefs.ending })}>
                <span className="cb">{prefs.ending ? <Check size={9} strokeWidth={3} /> : null}</span>
                Setsu ending, 5 s
              </button>
            </div>
          </div>

          {menu ? (
            <>
              <div className="ex-menu-catch" onPointerDown={() => setMenu(null)} />
              <div className="menu ex-menu" style={{ left: menu.x, top: menu.y }}>
                <button
                  type="button"
                  className="menu-item has-hint"
                  onClick={() => {
                    setMenu(null);
                    togglePlay();
                  }}
                >
                  <span className="menu-icon">
                    {(document.getElementById("video-player") as HTMLVideoElement | null)?.paused === false ? <Pause size={15} /> : <Play size={15} />}
                  </span>
                  <span>{(document.getElementById("video-player") as HTMLVideoElement | null)?.paused === false ? "Pause" : "Play"}</span>
                  <span className="menu-kbd">Space</span>
                </button>
                {canAim && Math.abs(aim - 50) > 0.5 ? (
                  <button
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      setMenu(null);
                      setAim(50);
                    }}
                  >
                    <span className="menu-icon">
                      <Crosshair size={15} />
                    </span>
                    <span>Center the crop</span>
                  </button>
                ) : null}
                <div className="menu-divider" />
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    setMenu(null);
                    setAim(50);
                    setOff([]);
                    // the ending and the folder are the user's call, a reset keeps them
                    change({
                      ...PREF_DEFAULTS,
                      ending: prefs.ending,
                      folder: prefs.folder,
                      primary: prefs.primary,
                    });
                  }}
                >
                  <span className="menu-icon">
                    <RotateCcw size={15} />
                  </span>
                  <span>Reset export settings</span>
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
