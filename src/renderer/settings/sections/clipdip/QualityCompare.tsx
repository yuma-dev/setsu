import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Maximize2, Pause, X } from "lucide-react";
import { QUALITY_PRESETS, type PresetId } from "./videoQuality";
// built by scripts/build-quality-compare.mjs from lossless captures: each preset loop is the
// recorder's own output untouched, the original a near-lossless encode, all full 1080p frames
import rlOriginal from "../../../../../assets/quality-compare/rl-original.mp4";
import rlSpace from "../../../../../assets/quality-compare/rl-space.mp4";
import rlBalanced from "../../../../../assets/quality-compare/rl-balanced.mp4";
import rlHigh from "../../../../../assets/quality-compare/rl-high.mp4";
import rlMax from "../../../../../assets/quality-compare/rl-max.mp4";
import lolOriginal from "../../../../../assets/quality-compare/lol-original.mp4";
import lolSpace from "../../../../../assets/quality-compare/lol-space.mp4";
import lolBalanced from "../../../../../assets/quality-compare/lol-balanced.mp4";
import lolHigh from "../../../../../assets/quality-compare/lol-high.mp4";
import lolMax from "../../../../../assets/quality-compare/lol-max.mp4";

type Scene = "rl" | "lol";
type View = "close" | "full";

const MEDIA: Record<Scene, Record<PresetId | "original", string>> = {
  rl: { original: rlOriginal, space: rlSpace, balanced: rlBalanced, high: rlHigh, max: rlMax },
  lol: { original: lolOriginal, space: lolSpace, balanced: lolBalanced, high: lolHigh, max: lolMax },
};
// close-up: the quarter of the frame where Space saver lost the most detail (picked with the
// loops), as its top left corner in fractions of the frame; shown at 2x
const FOCUS: Record<Scene, { x: number; y: number }> = {
  rl: { x: 0.25, y: 0.5 },
  lol: { x: 0.25, y: 0 },
};
const SCENES: { id: Scene; label: string }[] = [
  { id: "rl", label: "Rocket League" },
  { id: "lol", label: "League" },
];
const VIEWS: { id: View; label: string }[] = [
  { id: "close", label: "Close-up" },
  { id: "full", label: "Full view" },
];
const SPEEDS = [
  { id: 1, label: "1x" },
  { id: 0.5, label: "½x" },
  { id: 0.25, label: "¼x" },
];
const HOVER_ZOOM = 2.5;

const labelOf = (id: PresetId) => QUALITY_PRESETS.find((p) => p.id === id)?.label ?? id;

/**
 * keeps looping videos on the same frame. the first one is the clock; the rest follow it on the
 * browser's ~4 Hz timeupdate, no per-frame loop. any video that loads a new src picks the clock's
 * time back up, and only starts playing when the group plays, so a paused pair stays on one frame
 * while the preset or scene changes
 */
function useSyncedLoop(refs: RefObject<HTMLVideoElement | null>[], playing: boolean) {
  useEffect(() => {
    const els = refs.map((r) => r.current).filter((e): e is HTMLVideoElement => Boolean(e));
    const [clock, ...rest] = els;
    if (!clock) return;
    const align = () => {
      for (const e of rest) if (Math.abs(e.currentTime - clock.currentTime) > 0.02) e.currentTime = clock.currentTime;
    };
    const playAll = () => els.forEach((e) => void e.play().catch(() => {}));
    const onFollowerLoaded = (e: Event) => {
      const v = e.target as HTMLVideoElement;
      v.currentTime = clock.currentTime;
      if (playing) void v.play().catch(() => {});
    };
    const onClockLoaded = () => (playing ? playAll() : align());
    const follow = () => {
      for (const e of rest) {
        if (Math.abs(e.currentTime - clock.currentTime) > 0.05) e.currentTime = clock.currentTime;
        if (e.paused) void e.play().catch(() => {});
      }
    };
    const restart = () => {
      els.forEach((e) => {
        e.currentTime = 0;
      });
      playAll();
    };
    rest.forEach((e) => e.addEventListener("loadeddata", onFollowerLoaded));
    clock.addEventListener("loadeddata", onClockLoaded);
    if (playing) {
      clock.addEventListener("timeupdate", follow);
      clock.addEventListener("ended", restart);
      align();
      playAll();
    } else {
      els.forEach((e) => e.pause());
      align();
    }
    return () => {
      rest.forEach((e) => e.removeEventListener("loadeddata", onFollowerLoaded));
      clock.removeEventListener("loadeddata", onClockLoaded);
      clock.removeEventListener("timeupdate", follow);
      clock.removeEventListener("ended", restart);
    };
    // refs are stable; playing toggles the loop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);
}

/** slow motion for every picture in a group. defaultPlaybackRate survives a src swap, playbackRate doesn't */
function useSpeed(refs: RefObject<HTMLVideoElement | null>[], rate: number) {
  useEffect(() => {
    for (const r of refs) {
      if (!r.current) continue;
      r.current.defaultPlaybackRate = rate;
      r.current.playbackRate = rate;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rate]);
}

/** pauses while scrolled out of view or the window is hidden */
function useOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(true);
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting), { threshold: 0.1 });
    io.observe(el);
    const onVis = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [ref]);
  return seen && visible;
}

/**
 * framing + hover zoom for both pictures at once. the layer holds the full frame; transform is
 * translate(t) scale(s) from its top left, t in fractions of the layer. the close-up is s = 2 on
 * FOCUS; hovering zooms another 2.5x around the spot under the pointer, so that spot stays put.
 * written straight to the layers' style so moving the mouse never re-renders
 */
function useFraming(layers: RefObject<HTMLElement | null>[], focus: { x: number; y: number } | null) {
  const base = focus ? { s: 2, tx: -2 * focus.x, ty: -2 * focus.y } : { s: 1, tx: 0, ty: 0 };
  const apply = (s: number, tx: number, ty: number) => {
    for (const r of layers) {
      if (r.current) r.current.style.transform = `translate(${tx * 100}%, ${ty * 100}%) scale(${s})`;
    }
  };
  useEffect(() => {
    apply(base.s, base.tx, base.ty);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base.s, base.tx, base.ty]);
  return {
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const r = e.currentTarget.getBoundingClientRect();
      const ux = (e.clientX - r.left) / r.width;
      const uy = (e.clientY - r.top) / r.height;
      // the frame point under the pointer at the base framing, kept under the pointer when zoomed
      const fx = (ux - base.tx) / base.s;
      const fy = (uy - base.ty) / base.s;
      const s = base.s * HOVER_ZOOM;
      apply(s, ux - s * fx, uy - s * fy);
    },
    onPointerLeave: () => apply(base.s, base.tx, base.ty),
  };
}

function Seg<T extends string | number>({
  items,
  value,
  onPick,
  label,
}: {
  items: { id: T; label: string }[];
  value: T;
  onPick: (v: T) => void;
  label: string;
}) {
  return (
    <div className="vq-seg" role="radiogroup" aria-label={label}>
      {items.map((i) => (
        <button key={i.id} type="button" role="radio" aria-checked={value === i.id} className={value === i.id ? "on" : ""} onClick={() => onPick(i.id)}>
          {i.label}
        </button>
      ))}
    </div>
  );
}

/** original and one preset next to each other: same frame, same framing, same zoom. click pauses both */
function SideBySide({
  scene,
  preset,
  rate,
  view,
  playing,
  caption,
}: {
  scene: Scene;
  preset: PresetId;
  rate: number;
  view: View;
  playing: boolean;
  caption: ReactNode;
}) {
  const [paused, setPaused] = useState(false);
  const origRef = useRef<HTMLVideoElement>(null);
  const presetRef = useRef<HTMLVideoElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  useSyncedLoop([origRef, presetRef], playing && !paused);
  useSpeed([origRef, presetRef], rate);
  const framing = useFraming([left, right], view === "close" ? FOCUS[scene] : null);
  const stage = (layer: RefObject<HTMLDivElement>, video: ReactNode, chip: ReactNode) => (
    <div
      className={`vq-stage${paused ? " paused" : ""}`}
      {...framing}
      onClick={() => setPaused(!paused)}
      role="button"
      aria-pressed={paused}
      aria-label={paused ? "Resume" : "Pause"}
    >
      <div ref={layer} className="vq-layer">
        {video}
      </div>
      {chip}
      {paused ? (
        <span className="vq-paused">
          <Pause size={12} /> Paused
        </span>
      ) : null}
    </div>
  );
  return (
    <div className="vq-panes">
      <figure className="vq-pane">
        {stage(left, <video ref={origRef} src={MEDIA[scene].original} muted playsInline preload="auto" />, <span className="vq-chip">Original</span>)}
      </figure>
      <figure className="vq-pane">
        {stage(
          right,
          <video ref={presetRef} src={MEDIA[scene][preset]} muted playsInline preload="auto" />,
          <span className="vq-chip accent">{caption}</span>,
        )}
      </figure>
    </div>
  );
}

/** the top of the video page: the comparison, with the quality tiles passed in underneath */
export function QualityCompare({
  preview,
  selected,
  hovering,
  perClip,
  onPick,
  children,
}: {
  /** the hovered tile, else the chosen preset */
  preview: PresetId;
  selected: PresetId | null;
  hovering: boolean;
  /** size of one clip per preset, "75 to 145 MB" */
  perClip: Record<PresetId, string>;
  onPick: (id: PresetId) => void;
  children: ReactNode;
}) {
  const [scene, setScene] = useState<Scene>("rl");
  const [view, setView] = useState<View>("close");
  const [rate, setRate] = useState(1);
  const [full, setFull] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(boxRef);

  return (
    <section className="vcard vq-hero">
      <header className="vq-head">
        <h3 className="set-group-title vcard-title">Clip quality</h3>
        <div className="vq-tools">
          <Seg items={SCENES} value={scene} onPick={setScene} label="Game" />
          <Seg items={VIEWS} value={view} onPick={setView} label="View" />
          <Seg items={SPEEDS} value={rate} onPick={setRate} label="Speed" />
          <button type="button" className="vq-icon" onClick={() => setFull(true)} aria-label="Fullscreen" title="Fullscreen">
            <Maximize2 size={15} />
          </button>
        </div>
      </header>
      <div ref={boxRef}>
        <SideBySide
          scene={scene}
          preset={preview}
          rate={rate}
          view={view}
          playing={onScreen && !full}
          caption={
            <>
              {labelOf(preview)}
              {hovering && preview !== selected ? <em>preview</em> : null}
            </>
          }
        />
      </div>
      {children}
      {full ? (
        <FullCompare
          initialScene={scene}
          initialView={view}
          initialPreset={preview}
          initialRate={rate}
          selected={selected}
          perClip={perClip}
          onPick={onPick}
          onClose={() => setFull(false)}
        />
      ) : null}
    </section>
  );
}

function FullCompare({
  initialScene,
  initialView,
  initialPreset,
  initialRate,
  selected,
  perClip,
  onPick,
  onClose,
}: {
  initialScene: Scene;
  initialView: View;
  initialPreset: PresetId;
  initialRate: number;
  selected: PresetId | null;
  perClip: Record<PresetId, string>;
  onPick: (id: PresetId) => void;
  onClose: () => void;
}) {
  const [scene, setScene] = useState(initialScene);
  const [view, setView] = useState(initialView);
  const [preset, setPreset] = useState<PresetId>(initialPreset);
  const [rate, setRate] = useState(initialRate);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="vq-full" role="dialog" aria-modal="true" aria-label="Clip quality">
      <div className="vq-full-bar">
        <Seg items={SCENES} value={scene} onPick={setScene} label="Game" />
        <Seg items={VIEWS} value={view} onPick={setView} label="View" />
        <Seg items={SPEEDS} value={rate} onPick={setRate} label="Speed" />
        <button type="button" className="vq-icon" onClick={onClose} aria-label="Close">
          <X size={18} />
        </button>
      </div>
      <div className="vq-full-body">
        <SideBySide scene={scene} preset={preset} rate={rate} view={view} playing caption={labelOf(preset)} />
      </div>
      <div className="vq-full-foot">
        <Seg items={QUALITY_PRESETS.map((p) => ({ id: p.id, label: p.label }))} value={preset} onPick={setPreset} label="Quality" />
        <span className="vq-full-size">{perClip[preset]} per clip</span>
        <button type="button" className="btn btn-primary vq-use" disabled={preset === selected} onClick={() => onPick(preset)}>
          {preset === selected ? (
            <>
              <Check size={14} /> In use
            </>
          ) : (
            "Use this"
          )}
        </button>
      </div>
    </div>,
    document.body,
  );
}
