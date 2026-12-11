import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { Frame } from "./types";
import { zoomFactorFor } from "./FrameView";

interface Props {
  slotKey: string;
  partition: string | null;
  /** the view it was created for, its first url */
  bootView: Frame["view"];
  frame: Frame | null;
  /** screen rect of its frame when that is in view, null otherwise */
  rect: { x: number; y: number; w: number; h: number } | null;
  /** booting, switching or capturing for a frame out of view: it needs to be in the viewport to get
   * animation frames, so it waits invisibly at the canvas origin instead of off the canvas */
  docked: boolean;
  zoom: number;
  settledZoom: number;
  full: boolean;
  ready: boolean;
  rendererUrl: string;
  onAttached(key: string, wcId: number): void;
}

// one pooled guest. it lives in a layer of its own and is only moved and resized: re-parenting a
// webview reloads it. idle without a frame in view it is parked off the canvas, where chromium stops
// giving it frames, which is also what keeps an idle guest cheap
function GuestView({ slotKey, partition, bootView, frame, rect, docked, zoom, settledZoom, full, ready, rendererUrl, onAttached }: Props) {
  const ref = useRef<HTMLElement | null>(null);
  const zf = full ? 1 : zoomFactorFor(settledZoom);
  const [bootZf] = useState(zf);
  // the app starts on this view from ?nav=, later frames are switched to with cliplib-navigate
  const src = useMemo(() => {
    const { route, section, userId } = bootView;
    if (!route || route === "library") return rendererUrl;
    return `${rendererUrl}${rendererUrl.includes("?") ? "&" : "?"}nav=${encodeURIComponent(JSON.stringify({ view: route, section, userId }))}`;
  }, [bootView, rendererUrl]);

  useEffect(() => {
    const el = ref.current as (HTMLElement & { getWebContentsId(): number }) | null;
    if (!el) return;
    const attach = () => {
      try {
        onAttached(slotKey, el.getWebContentsId());
      } catch {
        /* not attached yet, dom-ready fires again */
      }
    };
    el.addEventListener("dom-ready", attach);
    return () => el.removeEventListener("dom-ready", attach);
  }, [slotKey, partition, onAttached]);

  const frameId = frame?.id ?? null;
  useEffect(() => {
    if (ready && frameId) void window.studio.setZoom(frameId, zf).catch(() => {});
  }, [ready, frameId, zf]);

  if (!partition) return null;
  const w = frame?.w ?? 1280;
  const h = frame?.h ?? 800;
  const k = full || !rect ? 1 : zoom / zf;
  const shown = Boolean(rect && ready);
  return (
    <div className={`guest${shown ? " is-shown" : ""}`} style={rect ? { left: rect.x, top: rect.y, width: rect.w, height: rect.h } : { left: docked ? 0 : -30000, top: 0, width: w * zf, height: h * zf }}>
      <webview
        ref={ref as React.Ref<HTMLWebViewElement>}
        className="frame-webview"
        src={src}
        partition={`persist:${partition}`}
        webpreferences={`contextIsolation=no, backgroundThrottling=no, zoomFactor=${bootZf}`}
        // electron reads these as strings; react's types want booleans
        {...({ nodeintegration: "true", disablewebsecurity: "true" } as object)}
        style={{
          width: Math.round(w * zf),
          height: Math.round(h * zf),
          transform: Math.abs(k - 1) > 0.001 ? `scale(${k})` : undefined,
        }}
      />
    </div>
  );
}

export default memo(GuestView);
