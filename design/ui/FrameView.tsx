import { useEffect, useRef, useState } from "react";
import type { Frame, Mode } from "./types";

// chromium's zoom factor range; below it the rest of the scale is css (blurry, but the frame is tiny)
const ZF_MIN = 0.25;
const ZF_MAX = 5;

export const zoomFactorFor = (z: number) => Math.min(ZF_MAX, Math.max(ZF_MIN, z));

interface Props {
  frame: Frame;
  rect: { x: number; y: number; w: number; h: number };
  zoom: number;
  /** the canvas zoom once a gesture has settled; the guest renders at this, css covers the rest */
  settledZoom: number;
  /** render 1:1 for a full size capture */
  full: boolean;
  live: boolean;
  ready: boolean;
  stale: boolean;
  partition: string | null;
  rendererUrl: string;
  selected: boolean;
  mode: Mode;
  onWake(): void;
  onSelect(): void;
  onMove(dx: number, dy: number, done: boolean): void;
}

// a frame sits in screen space at its on-screen size. the guest's own zoom factor follows the canvas,
// so its css layout stays frame.w x frame.h while chromium rasters at real screen pixels
export default function FrameView({ frame, rect, zoom, settledZoom, full, live, ready, stale, partition, rendererUrl, selected, mode, onWake, onSelect, onMove }: Props) {
  const ref = useRef<HTMLElement | null>(null);
  const [attached, setAttached] = useState(false);
  const zf = full ? 1 : zoomFactorFor(settledZoom);
  // zoom factor the guest boots with, so its first layout is already at frame size
  const [bootZf] = useState(zf);

  useEffect(() => {
    const el = ref.current as (HTMLElement & { getWebContentsId(): number }) | null;
    if (!el) return;
    setAttached(false);
    const attach = () => {
      try {
        void window.studio.frameAttached(frame.id, el.getWebContentsId()).then(() => setAttached(true));
      } catch {
        /* not attached yet, dom-ready fires again */
      }
    };
    el.addEventListener("dom-ready", attach);
    return () => el.removeEventListener("dom-ready", attach);
  }, [frame.id, live, partition]);

  useEffect(() => {
    if (live && attached) void window.studio.setZoom(frame.id, zf);
  }, [live, attached, zf, frame.id]);

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    onSelect();
    const sx = e.clientX;
    const sy = e.clientY;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onMove((ev.clientX - sx) / zoom, (ev.clientY - sy) / zoom, false);
    const up = (ev: PointerEvent) => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      onMove((ev.clientX - sx) / zoom, (ev.clientY - sy) / zoom, true);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  const capture = frame.capturedAt ? `studio://capture/${encodeURIComponent(frame.id)}.png?v=${frame.capturedAt}` : null;
  const state = live ? (ready ? "live" : "booting") : capture ? (stale ? "stale" : "snapshot") : "asleep";
  // any css scale on the webview makes chromium raster at that scale, so a full capture shows it
  // unscaled, clipped by the frame, under the previous capture for the moment it takes
  const k = full ? 1 : zoom / zf;

  return (
    <div className={`frame${selected ? " is-selected" : ""}`} style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} data-frame={frame.id}>
      <div className="frame-label" onPointerDown={startDrag} onDoubleClick={onWake}>
        <span className={`frame-dot is-${state}`} />
        <span className="frame-title">{frame.title}</span>
        {frame.scenario !== "live" && <span className="frame-scenario">{frame.scenario}</span>}
        <span className="frame-size">
          {frame.w}x{frame.h}
        </span>
      </div>
      <div className="frame-body">
        {capture && <img className={`frame-shot${live && ready ? " is-under" : ""}`} src={capture} alt="" draggable={false} />}
        {!capture && !live && <div className="frame-empty">asleep, click to wake</div>}
        {live && partition && (
          <webview
            key={partition}
            ref={ref as React.Ref<HTMLWebViewElement>}
            className="frame-webview"
            src={rendererUrl}
            partition={`persist:${partition}`}
            webpreferences={`contextIsolation=no, backgroundThrottling=no, zoomFactor=${bootZf}`}
            // electron reads these as strings; react's types want booleans
            {...({ nodeintegration: "true", disablewebsecurity: "true" } as object)}
            style={{
              width: Math.round(frame.w * zf),
              height: Math.round(frame.h * zf),
              transform: Math.abs(k - 1) > 0.001 ? `scale(${k})` : undefined,
            }}
          />
        )}
        {full && <div className="frame-veil">{capture && <img src={capture} alt="" draggable={false} />}</div>}
        {(!live || mode === "select") && (
          <div
            className="frame-shield"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              if (mode === "select") startDrag(e);
              else {
                e.stopPropagation();
                onSelect();
                onWake();
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
