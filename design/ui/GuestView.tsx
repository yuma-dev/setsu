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
  /** the camera is panning or zooming: the guest hides behind a picture of itself until it stops */
  moving: boolean;
  full: boolean;
  ready: boolean;
  rendererUrl: string;
  onAttached(key: string, wcId: number): void;
}

const decode = (src: string) => {
  const img = new Image();
  img.src = src;
  return img.decode().catch(() => {});
};

// one pooled guest. it lives in a layer of its own and is only moved and resized: re-parenting a
// webview reloads it. idle without a frame in view it is parked off the canvas, where chromium stops
// giving it frames, which is also what keeps an idle guest cheap
function GuestView({ slotKey, partition, bootView, frame, rect, docked, zoom, settledZoom, moving, full, ready, rendererUrl, onAttached }: Props) {
  const ref = useRef<HTMLElement | null>(null);
  const target = full ? 1 : zoomFactorFor(settledZoom);
  const [bootZf] = useState(target);
  // element size and the guest's zoom factor both come from zf. they can't change in the same paint
  // (one is dom, the other ipc), and in between the app lays out at the wrong width for a frame or
  // two, which is the twitch after a zoom. so a change happens behind a picture of the guest
  const [zf, setZf] = useState(bootZf);
  const zfRef = useRef(zf);
  const [veil, setVeil] = useState<string | null>(null);
  const seq = useRef(0);
  const shown = Boolean(rect && ready);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // frozen: the webview keeps its last size and scale and is hidden, the veil moves instead. a
  // moving or rescaled webview costs the canvas 20 to 30 ms a paint, a picture costs nothing
  const [frozen, setFrozen] = useState(false);
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const frozenStyle = useRef<React.CSSProperties | null>(null);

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
  const veilRef = useRef(veil);
  veilRef.current = veil;
  useEffect(() => {
    if (!moving || !shown || full || !frameId) return;
    let gone = false;
    void (async () => {
      const pic = veilRef.current ?? (await window.studio.snap(frameId).catch(() => null));
      if (gone || !pic) return;
      await decode(pic);
      if (gone) return;
      setVeil(pic);
      setFrozen(true);
    })();
    return () => {
      gone = true;
    };
  }, [moving, shown, full, frameId]);

  // stopped moving and the zoom factor is right: show the guest again once it painted where it is
  useEffect(() => {
    if (moving || !frozen || !frameId) return;
    if (Math.abs(target - zfRef.current) > 0.001) return;
    const mine = ++seq.current;
    setFrozen(false);
    void window.studio.painted(frameId).catch(() => {}).then(() => {
      if (mine === seq.current) setVeil(null);
    });
  }, [moving, frozen, frameId, target]);

  useEffect(() => {
    if (!ready || !frameId) return;
    const mine = ++seq.current;
    void (async () => {
      if (Math.abs(target - zfRef.current) < 0.001) {
        // same factor; chromium keeps zoom per partition, a reassigned guest is already there
        await window.studio.setZoom(frameId, target).catch(() => {});
        if (mine === seq.current && !frozenRef.current) setVeil(null);
        return;
      }
      // going to 1:1 for a capture needs no picture, the frame's veil covers it
      if (shownRef.current && !full && !veilRef.current) {
        const pic = await window.studio.snap(frameId).catch(() => null);
        if (mine !== seq.current) return;
        if (pic) {
          await decode(pic);
          if (mine !== seq.current) return;
          setVeil(pic);
        }
      }
      // the element resize below is the first half of the change, the guest hushes resize from here
      await window.studio.hold(frameId).catch(() => {});
      if (mine !== seq.current) return;
      zfRef.current = target;
      setZf(target);
      await window.studio.setZoom(frameId, target).catch(() => {});
      await window.studio.painted(frameId).catch(() => {});
      if (mine !== seq.current) return;
      if (frozenRef.current) {
        // the camera stopped, the zoom is in: unfreeze, the effect above drops the veil after a paint
        setFrozen(false);
        await window.studio.painted(frameId).catch(() => {});
        if (mine !== seq.current) return;
      }
      setVeil(null);
    })();
  }, [ready, frameId, target, full]);

  if (!partition) return null;
  const w = frame?.w ?? 1280;
  const h = frame?.h ?? 800;
  const k = full || !rect ? 1 : zoom / zf;
  const live: React.CSSProperties = {
    width: Math.round(w * zf),
    height: Math.round(h * zf),
    transform: Math.abs(k - 1) > 0.001 ? `scale(${k})` : undefined,
  };
  if (!frozen) frozenStyle.current = live;
  const style = frozen && frozenStyle.current ? { ...frozenStyle.current, visibility: "hidden" as const } : live;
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
        style={style}
      />
      {veil && rect && <img className="guest-veil" src={veil} alt="" draggable={false} />}
    </div>
  );
}

export default memo(GuestView);
