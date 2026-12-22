import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link2, Unlink2 } from "lucide-react";
import Icon from "./Icon";
import { call, deck, refresh, wantSend } from "./engine";
import type { Mix, Source } from "./model";

export const APP_DRAG = "application/x-setsu-app";
export const SOURCE_DRAG = "application/x-setsu-source";

export const tint = (color: string) => ({ "--tint": color }) as CSSProperties;

// trailing throttle, a drag sends at most one edit per 60 ms and always the last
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

export const setSend = (source: { id: string }, mixId: string, patch: { level?: number; muted?: boolean }) => {
  if (patch.muted !== undefined) wantSend(source.id, mixId, patch.muted);
  return deck("setChannel", {
    id: source.id,
    mixes: [
      {
        id: mixId,
        ...(patch.level !== undefined ? { level: level100(patch.level) } : {}),
        ...(patch.muted !== undefined ? { isMuted: patch.muted } : {}),
      },
    ],
  });
};
// a send left at 0 would look broken right after it was added. a linked one joins at the level of the others
export const addSend = (source: Source, mixId: string) => {
  const others = Object.values(source.sends).filter((s) => !s.muted);
  if (source.linked && others.length) return setSend(source, mixId, { muted: false, level: others[0].level });
  return setSend(source, mixId, (source.sends[mixId]?.level ?? 0) < 0.02 ? { muted: false, level: 1 } : { muted: false });
};

/** one level for all mixes, `level` is the one they all get */
export async function setLinked(source: Source, linked: boolean, level?: number) {
  await call({ cmd: "look", id: source.id, linked });
  const mixId = Object.keys(source.sends)[0];
  if (linked && mixId) await setSend(source, mixId, { level: level ?? loudest(source) });
  await refresh();
}
const loudest = (s: Source) => Math.max(...Object.values(s.sends).filter((x) => !x.muted).map((x) => x.level), 0) || 1;

export function LinkButton({ source: s, level }: { source: Source; level?: number }) {
  const to = Math.round((level ?? loudest(s)) * 100);
  return (
    <button
      className="sm-tie"
      aria-pressed={s.linked}
      aria-label={s.name + ", same volume in every mix"}
      title={s.linked ? "Same volume in every mix. Click to set them one by one" : `Use ${to}% in every mix and keep them the same`}
      onClick={() => void setLinked(s, !s.linked, level)}
    >
      {s.linked ? <Link2 /> : <Unlink2 />}
    </button>
  );
}

// the look map is keyed by deck id, the same key the stream deck plugin reads
export const setLook = (id: string, look: { icon?: string; color?: string; name?: string }) => call({ cmd: "look", id, ...look });

/** a volume under the user's hand. it follows the hand alone, the engine only hears a value now and then
 * and the exact one once the hand rests. answers to the values on the way are old news, showing them
 * made the fader jump back */
export function useLevel(value: number, onChange: (v: number) => void) {
  const [mine, setMine] = useState<number>();
  const now = useRef(value);
  const rest = useRef(0);
  const resting = useRef(false);
  const engine = useRef(value);
  engine.current = value;
  const last = useRef(onChange);
  last.current = onChange;
  const send = useThrottle(onChange, 120);
  if (mine === undefined) now.current = value;
  const same = (v: number) => Math.round(v * 100) === Math.round(now.current * 100);
  useEffect(() => {
    if (resting.current && same(value)) setMine(undefined);
  }, [value]);
  useEffect(() => () => clearTimeout(rest.current), []);
  const set = (v: number) => {
    now.current = Math.max(0, Math.min(1, v));
    resting.current = false;
    setMine(now.current);
    send(now.current);
    clearTimeout(rest.current);
    rest.current = window.setTimeout(() => {
      now.current = Math.round(now.current * 100) / 100;
      resting.current = true;
      last.current(now.current);
      setMine(same(engine.current) ? undefined : now.current);
      // the engine said no or went away
      rest.current = window.setTimeout(() => setMine(undefined), 1500);
    }, 260);
  };
  return {
    value: mine ?? value,
    moving: mine !== undefined,
    set,
    /** true when it was a volume scroll. a mouse notch is 2 %, a trackpad sends many small ones */
    wheel(e: WheelEvent) {
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return false;
      const notches = e.deltaMode ? Math.sign(e.deltaY) : Math.max(-2, Math.min(2, e.deltaY / 100));
      set(now.current - notches * 0.02);
      return true;
    },
  };
}

// react's wheel listener is passive, preventDefault needs a native one
export function useWheel(ref: React.RefObject<HTMLElement | null>, onWheel: (e: WheelEvent) => boolean, on = true) {
  const fn = useRef(onWheel);
  fn.current = onWheel;
  useEffect(() => {
    const el = ref.current;
    if (!el || !on) return;
    const wheel = (e: WheelEvent) => {
      if (!fn.current(e)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [ref, on]);
}

/** children is the peak meter behind it */
export function VFader({ label, value, muted, onChange, children, beside }: { label: string; value: number; muted: boolean; onChange(v: number): void; children?: ReactNode; beside?(level: number): ReactNode }) {
  const level = useLevel(value, onChange);
  const ref = useRef<HTMLInputElement>(null);
  useWheel(ref, level.wheel);
  const pos = Math.round(level.value * 100);
  return (
    <>
      <div className="sm-fader">
        {children}
        <input
          ref={ref}
          className="sm-vfader"
          type="range"
          min={0}
          max={100}
          value={pos}
          aria-label={label + " volume"}
          aria-orientation="vertical"
          data-muted={muted}
          style={{ "--level": pos + "%" } as CSSProperties}
          onChange={(e) => level.set(e.currentTarget.valueAsNumber / 100)}
        />
      </div>
      <div className="sm-value">
        <output>
          {pos}
          <small>%</small>
        </output>
        {beside?.(level.value)}
      </div>
    </>
  );
}

export function HSlider({ label, value, number, onChange }: { label: string; value: number; number?: boolean; onChange(v: number): void }) {
  const level = useLevel(value, onChange);
  const pos = Math.round(level.value * 100);
  return (
    <>
      <input
        className="sm-hslider"
        type="range"
        min={0}
        max={100}
        value={pos}
        aria-label={label}
        style={{ "--level": pos + "%" } as CSSProperties}
        onChange={(e) => level.set(e.currentTarget.valueAsNumber / 100)}
      />
      {number ? <span className="sm-v">{pos}</span> : null}
    </>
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
