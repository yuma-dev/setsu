import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { Frame } from "./types";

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
  /** live but waiting for another frame to finish booting */
  queued: boolean;
  ready: boolean;
  stale: boolean;
  partition: string | null;
  rendererUrl: string;
  selected: boolean;
  /** a cover over the guest so the canvas gets the pointer instead of the app */
  shield: boolean;
  /** a frame being dragged or resized */
  busy: boolean;
  onLabelDown(e: React.PointerEvent): void;
  onShieldDown(e: React.PointerEvent): void;
  onContextMenu(e: React.MouseEvent): void;
  onWake(): void;
}

// a frame sits in screen space at its on-screen size. the guest's own zoom factor follows the canvas,
// so its css layout stays frame.w x frame.h while chromium rasters at real screen pixels
function FrameView({ frame, rect, zoom, settledZoom, full, live, queued, ready, stale, partition, rendererUrl, selected, shield, busy, onLabelDown, onShieldDown, onContextMenu, onWake }: Props) {
  const ref = useRef<HTMLElement | null>(null);
  const [attached, setAttached] = useState(false);
  const zf = full ? 1 : zoomFactorFor(settledZoom);
  // zoom factor the guest boots with, so its first layout is already at frame size
  const [bootZf] = useState(zf);
  // the app starts on the frame's view from ?nav=, so it never mounts the library first. fixed per
  // boot: a later view change is sent as cliplib-navigate, a new src would reload the guest
  const src = useMemo(() => {
    const { route, section, userId } = frame.view;
    if (!route || route === "library") return rendererUrl;
    return `${rendererUrl}${rendererUrl.includes("?") ? "&" : "?"}nav=${encodeURIComponent(JSON.stringify({ view: route, section, userId }))}`;
  }, [live, partition, rendererUrl]);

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

  const capture = frame.capturedAt ? `studio://capture/${encodeURIComponent(frame.id)}.png?v=${frame.capturedAt}` : null;
  const state = live ? (ready ? "live" : "booting") : queued ? "booting" : capture ? (stale ? "stale" : "snapshot") : "asleep";
  // any css scale on the webview makes chromium raster at that scale, so a full capture shows it
  // unscaled, clipped by the frame, under the previous capture for the moment it takes
  const k = full ? 1 : zoom / zf;
  const route = frame.view.route === "settings" && frame.view.section ? `settings/${frame.view.section}` : frame.view.route;
  const small = rect.w < 220;

  return (
    <div className={`frame${selected ? " is-selected" : ""}${busy ? " is-busy" : ""} is-${state}`} style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} data-frame={frame.id} onContextMenu={onContextMenu}>
      <div className="frame-label" onPointerDown={onLabelDown} onDoubleClick={onWake} title={`${frame.title}, ${route}, ${frame.w} x ${frame.h}. drag to move, double click to wake`}>
        <span className={`frame-dot is-${state}`} />
        <span className="frame-title">{frame.title}</span>
        {!small && frame.scenario !== "live" && <span className="frame-scenario">{frame.scenario}</span>}
        {!small && (
          <span className="frame-size">
            {frame.w} x {frame.h}
          </span>
        )}
      </div>
      <div className="frame-body">
        {capture && <img className={`frame-shot${live && ready ? " is-under" : ""}`} src={capture} alt="" draggable={false} />}
        {!capture && !live && (
          <div className="frame-empty">
            <span>{route}</span>
            <small>asleep, click to wake</small>
          </div>
        )}
        {((live && !ready) || queued) && <div className="frame-booting" />}
        {live && partition && (
          <webview
            key={partition}
            ref={ref as React.Ref<HTMLWebViewElement>}
            className="frame-webview"
            src={src}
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
        {(shield || !live) && <div className="frame-shield" onPointerDown={onShieldDown} />}
      </div>
    </div>
  );
}

export default memo(FrameView);
