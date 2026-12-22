import { useEffect, useRef, useState, type CSSProperties } from "react";
import Icon from "./Icon";
import { call, deck } from "./engine";
import type { Mix, Source } from "./model";

export const APP_DRAG = "application/x-setsu-app";

export const tint = (color: string) => ({ "--tint": color }) as CSSProperties;

// trailing throttle, a drag or a wheel spin sends at most one edit per 60 ms and always the last
export function useThrottle<T>(send: (value: T) => void, ms = 60) {
  const last = useRef<T>();
  const timer = useRef<number>(0);
  const fn = useRef(send);
  fn.current = send;
  useEffect(() => () => clearTimeout(timer.current), []);
  return (value: T) => {
    last.current = value;
    if (timer.current) return;
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      fn.current(last.current as T);
    }, ms);
  };
}

const level100 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 100);

export const setMix = (mix: Mix, patch: { level?: number; muted?: boolean }) =>
  deck("setMix", {
    id: mix.id,
    ...(patch.level !== undefined ? { level: level100(patch.level) } : {}),
    ...(patch.muted !== undefined ? { isMuted: patch.muted } : {}),
  });

export const setSend = (source: Source, mixId: string, patch: { level?: number; muted?: boolean }) =>
  deck("setChannel", {
    id: source.id,
    mixes: [
      {
        id: mixId,
        ...(patch.level !== undefined ? { level: level100(patch.level) } : {}),
        ...(patch.muted !== undefined ? { isMuted: patch.muted } : {}),
      },
    ],
  });

// the look map is keyed by deck id, the same key the stream deck plugin reads
export const setLook = (id: string, look: { icon?: string; color?: string; name?: string }) => call({ cmd: "look", id, ...look });

/** a value the user is dragging wins over the engine's until the engine catches up */
export function usePreview(value: number) {
  const [preview, setPreview] = useState<number>();
  const held = useRef(false);
  useEffect(() => {
    if (!held.current) setPreview(undefined);
  }, [value]);
  return {
    value: preview ?? value,
    hold(v: number) {
      held.current = true;
      setPreview(v);
    },
    release() {
      held.current = false;
      window.setTimeout(() => {
        if (!held.current) setPreview(undefined);
      }, 400);
    },
  };
}

export function VFader({ label, value, muted, onChange }: { label: string; value: number; muted: boolean; onChange(v: number): void }) {
  const preview = usePreview(value);
  const send = useThrottle(onChange);
  const pos = Math.round(preview.value * 100);
  return (
    <input
      className="sm-vfader"
      type="range"
      min={0}
      max={100}
      value={pos}
      aria-label={label + " volume"}
      aria-orientation="vertical"
      data-muted={muted}
      style={{ "--level": pos + "%" } as CSSProperties}
      onChange={(e) => {
        const v = e.currentTarget.valueAsNumber / 100;
        preview.hold(v);
        send(v);
      }}
      onPointerUp={preview.release}
      onKeyUp={preview.release}
      onWheel={(e) => {
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        e.stopPropagation();
        const v = Math.max(0, Math.min(1, preview.value - Math.sign(e.deltaY) * 0.02));
        preview.hold(v);
        send(v);
        preview.release();
      }}
    />
  );
}

export function HSlider({ label, value, onChange }: { label: string; value: number; onChange(v: number): void }) {
  const preview = usePreview(value);
  const send = useThrottle(onChange);
  const pos = Math.round(preview.value * 100);
  return (
    <input
      className="sm-hslider"
      type="range"
      min={0}
      max={100}
      value={pos}
      aria-label={label}
      style={{ "--level": pos + "%" } as CSSProperties}
      onChange={(e) => {
        const v = e.currentTarget.valueAsNumber / 100;
        preview.hold(v);
        send(v);
      }}
      onPointerUp={preview.release}
      onKeyUp={preview.release}
    />
  );
}

export function Tile({ icon, color, size = 32 }: { icon: string; color: string; size?: number }) {
  return (
    <span className="sm-tile" style={{ ...tint(color), width: size, height: size }}>
      <Icon name={icon} size={Math.round(size / 2)} />
    </span>
  );
}

export function Toggle({ on, label, onChange }: { on: boolean; label: string; onChange(on: boolean): void }) {
  return <button className="sm-switch" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} />;
}

// closes on outside click and escape, used by the mix and source panels
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const fn = useRef(close);
  fn.current = close;
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as Element).closest?.("[data-panel-anchor]")) fn.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && fn.current();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  return ref;
}

const icons = new Map<string, Promise<string | null>>();
// the engine's shell lookup first, batched: electron's getFileIcon gives the generic window icon for
// many exes. an engine without app_icons (before eval.11) falls back to electron
let batch: { path: string; done(src: string | null): void }[] = [];
function engineIcon(path: string) {
  return new Promise<string | null>((done) => {
    batch.push({ path, done });
    if (batch.length > 1) return;
    window.setTimeout(async () => {
      const ask = batch;
      batch = [];
      let got: Record<string, { w: number; h: number; rgba: string }> = {};
      try {
        got = (await call({ cmd: "app_icons", paths: ask.map((a) => a.path) }, true)).icons ?? {};
      } catch {
        /* older engine */
      }
      for (const a of ask) {
        const icon = got[a.path];
        if (icon) a.done(toUrl(icon));
        else a.done((await window.setsuMix?.appIcon(a.path).catch(() => null)) ?? null);
      }
    }, 30);
  });
}
function toUrl({ w, h, rgba }: { w: number; h: number; rgba: string }) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const bytes = Uint8ClampedArray.from(atob(rgba), (c) => c.charCodeAt(0));
  canvas.getContext("2d")!.putImageData(new ImageData(bytes, w, h), 0, 0);
  return canvas.toDataURL();
}
export function useAppIcon(path: string) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!icons.has(path)) icons.set(path, engineIcon(path));
    icons.get(path)!.then((s) => live && setSrc(s));
    return () => {
      live = false;
    };
  }, [path]);
  return src;
}

export function AppIcon({ path, size = 22 }: { path: string; size?: number }) {
  const src = useAppIcon(path);
  const name = path.split(/[\\/]/).pop()!.replace(/\.exe$/i, "");
  return src ? (
    <img className="sm-app" src={src} width={size} height={size} alt="" title={name} />
  ) : (
    <span className="sm-app sm-app-letter" style={{ width: size, height: size }} title={name}>
      {name[0]?.toUpperCase()}
    </span>
  );
}
