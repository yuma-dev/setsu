import { memo, useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import type { Frame, SoundSetting } from "./types";

// chromium's zoom factor range; below it the rest of the scale is css (blurry, but the frame is tiny)
const ZF_MIN = 0.25;
const ZF_MAX = 5;

const CAPTION = 300;

export const zoomFactorFor = (z: number) => Math.min(ZF_MAX, Math.max(ZF_MIN, z));

interface Props {
  frame: Frame;
  rect: { x: number; y: number; w: number; h: number };
  /** this is the live frame and a pooled guest is on it (GuestView draws it in its own layer) */
  live: boolean;
  /** a picture of the frame when it stopped being live, newer than its capture */
  still: string | null;
  /** and has switched to this frame's view */
  ready: boolean;
  /** a full size capture is being taken, the old capture covers the guest */
  full: boolean;
  stale: boolean;
  selected: boolean;
  /** left out by the filter bar */
  dimmed: boolean;
  /** short words for the label: the states it runs */
  tags: string[];
  /** a cover over the guest so the canvas gets the pointer instead of the app */
  shield: boolean;
  /** a frame being dragged or resized */
  busy: boolean;
  onLabelDown(e: React.PointerEvent): void;
  onShieldDown(e: React.PointerEvent): void;
  onContextMenu(e: React.MouseEvent): void;
  onWake(): void;
  /** the studio's one sound setting, from the top bar */
  sound: SoundSetting;
}

// a frame sits in screen space at its on-screen size and shows its capture. the live app on top of
// it, when there is one, comes from the guest pool (pool.ts, GuestView.tsx)
function FrameView({ frame, rect, live, still, ready, full, stale, selected, dimmed, tags, shield, busy, onLabelDown, onShieldDown, onContextMenu, onWake, sound }: Props) {
  const file = frame.file;
  // an image is its own file only while active, a gif or webp then plays
  const shot = still ?? (frame.capturedAt ? `studio://capture/${encodeURIComponent(frame.id)}.png?v=${frame.capturedAt}` : null);
  const capture = file?.kind === "image" && live ? file.url : shot;
  const state = live ? (ready ? "live" : "booting") : capture ? (stale ? "stale" : "snapshot") : "asleep";
  const route = file ? file.path : frame.view.route === "settings" && frame.view.section ? `settings/${frame.view.section}` : frame.view.route;
  const small = rect.w < 220;
  // the caption has CAPTION world px under the frame (host/catalog.cjs), as many lines as fit
  const lines = frame.caption ? Math.min(4, Math.floor((CAPTION * (rect.w / frame.w) - 4) / 13.5)) : 0;

  return (
    <div className={`frame${selected ? " is-selected" : ""}${busy ? " is-busy" : ""}${dimmed ? " is-dimmed" : ""}${frame.group?.dropped ? " is-dropped" : ""} is-${state}`} style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} data-frame={frame.id} onContextMenu={onContextMenu}>
      <div className="frame-label" onPointerDown={onLabelDown} onDoubleClick={onWake} title={`${frame.title}, ${route}, ${frame.w} x ${frame.h}. drag to move, click the frame to make it live`}>
        <span className={`frame-dot is-${state}`} />
        <span className="frame-title">{frame.short ?? frame.title}</span>
        {!small && frame.scenario !== "live" && <span className="frame-scenario">{frame.scenario}</span>}
        {!small &&
          tags.map((t) => (
            <span key={t} className="frame-tag">
              {t}
            </span>
          ))}
        {!small && (
          <span className="frame-size">
            {frame.w} x {frame.h}
          </span>
        )}
      </div>
      {lines > 0 && (
        <div className="frame-caption" style={{ WebkitLineClamp: lines }}>
          {frame.caption}
        </div>
      )}
      <div className="frame-body">
        {capture && <img className={`frame-shot${live && ready && file?.kind !== "image" ? " is-under" : ""}`} src={capture} alt="" draggable={false} />}
        {file && file.kind !== "image" && <FileBody file={file} frame={frame} rect={rect} live={live} still={Boolean(capture)} sound={sound} />}
        {!capture && !live && !file && (
          <div className="frame-empty">
            <span>{route}</span>
            <small>click to make it live</small>
          </div>
        )}
        {live && !ready && <div className="frame-booting" />}
        {full && <div className="frame-veil">{capture && <img src={capture} alt="" draggable={false} />}</div>}
        {(shield || !live || !ready) && <div className={`frame-shield${live ? "" : " is-wake"}`} onPointerDown={onShieldDown} />}
      </div>
    </div>
  );
}

// a live mockup is an iframe at the frame's own size scaled onto the canvas, a video plays with
// controls. not live, a video without a capture yet shows its first frame
function FileBody({ file, frame, rect, live, still, sound }: { file: NonNullable<Frame["file"]>; frame: Frame; rect: Props["rect"]; live: boolean; still: boolean; sound: SoundSetting }) {
  const scale = rect.w / frame.w;
  if (file.kind === "video") {
    if (!live && still) return null;
    return <video ref={(v) => void (v && (v.volume = sound.volume))} className="frame-video" src={file.url} controls={live} autoPlay={live} loop muted={!sound.on || !live} preload="metadata" />;
  }
  if (!live) return null;
  return <PagePlayer file={file} frame={frame} scale={scale} sound={sound} />;
}

// a page runs under guest/motion.js in player mode, so a gsap or hyperframes composition plays
// (it is paused by design, and its clips need the renderer's visibility rule). the bar shows only
// when the page has something to play
function PagePlayer({ file, frame, scale, sound }: { file: NonNullable<Frame["file"]>; frame: Frame; scale: number; sound: SoundSetting }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [dur, setDur] = useState(0);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const send = (m: Record<string, unknown>) => ref.current?.contentWindow?.postMessage({ studioMotion: true, ...m }, "*");
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow || !e.data?.studioMotion) return;
      if (e.data.type === "ready" && e.data.playable) {
        setDur(e.data.duration);
        send({ type: "sound", on: sound.on, volume: sound.volume });
        send({ type: "play" });
      } else if (e.data.type === "time") {
        setT(e.data.t);
        setPlaying(e.data.playing);
      }
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  }, [sound]);
  useEffect(() => send({ type: "sound", on: sound.on, volume: sound.volume }), [sound]);
  const scrub = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const el = e.currentTarget;
    const at = (x: number) => {
      const r = el.getBoundingClientRect();
      send({ type: "seek", t: Math.max(0, Math.min(1, (x - r.left) / r.width)) * dur });
    };
    at(e.clientX);
    const move = (ev: PointerEvent) => at(ev.clientX);
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  };
  return (
    <>
      <iframe ref={ref} className="frame-iframe" src={`${file.url}?motion=1&player=1`} title={frame.title} allow="autoplay" style={{ width: frame.w, height: frame.h, transform: `scale(${scale})` }} />
      {dur > 0 && (
        <div className="page-player" onPointerDown={(e) => e.stopPropagation()}>
          <button className="icon" onClick={() => send({ type: playing ? "pause" : "play" })} title={playing ? "Pause" : "Play"}>
            {playing ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <div className="page-player-track" onPointerDown={scrub}>
            <div style={{ width: `${(t / dur) * 100}%` }} />
          </div>
          <span className="mono">
            {t.toFixed(1)} / {dur.toFixed(1)} s
          </span>
        </div>
      )}
    </>
  );
}

export default memo(FrameView);
