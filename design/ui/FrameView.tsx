import { memo } from "react";
import type { Frame } from "./types";

// chromium's zoom factor range; below it the rest of the scale is css (blurry, but the frame is tiny)
const ZF_MIN = 0.25;
const ZF_MAX = 5;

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
  /** frames play sound only with the top bar switch on */
  sound: boolean;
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

  return (
    <div className={`frame${selected ? " is-selected" : ""}${busy ? " is-busy" : ""}${dimmed ? " is-dimmed" : ""} is-${state}`} style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} data-frame={frame.id} onContextMenu={onContextMenu}>
      <div className="frame-label" onPointerDown={onLabelDown} onDoubleClick={onWake} title={`${frame.title}, ${route}, ${frame.w} x ${frame.h}. drag to move, click the frame to make it live`}>
        <span className={`frame-dot is-${state}`} />
        <span className="frame-title">{frame.title}</span>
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
function FileBody({ file, frame, rect, live, still, sound }: { file: NonNullable<Frame["file"]>; frame: Frame; rect: Props["rect"]; live: boolean; still: boolean; sound: boolean }) {
  const scale = rect.w / frame.w;
  if (file.kind === "video") {
    if (!live && still) return null;
    return <video className="frame-video" src={file.url} controls={live} autoPlay={live} loop muted={!sound || !live} preload="metadata" />;
  }
  if (!live) return null;
  return <iframe className="frame-iframe" src={file.url} title={frame.title} style={{ width: frame.w, height: frame.h, transform: `scale(${scale})` }} />;
}

export default memo(FrameView);
