import { useEffect, useRef, useState } from "react";

const NUM = /^(-?\d*\.?\d+)([a-z%]*)$/i;

export function parseNum(v: string): { n: number; unit: string } | null {
  const m = NUM.exec(v.trim());
  return m ? { n: parseFloat(m[1]), unit: m[2] } : null;
}

const fmt = (n: number) => String(Math.round(n * 100) / 100);

export function bump(v: string, by: number, fallbackUnit = "px"): string | null {
  const p = parseNum(v);
  if (!p) return null;
  return fmt(p.n + by) + (p.unit || (p.n === 0 ? fallbackUnit : ""));
}

interface ValueProps {
  value: string;
  placeholder?: string;
  /** shown under the input when a stronger rule wins */
  warn?: string | null;
  list?: string[];
  onPreview?(v: string): void;
  onCommit(v: string): void;
  className?: string;
  wide?: boolean;
}

// text input that commits on enter or blur, escape reverts, arrows step numbers (shift 10, alt 0.1)
export function ValueInput({ value, placeholder, list, onPreview, onCommit, className, warn }: ValueProps) {
  const [v, setV] = useState(value);
  const committed = useRef(value);
  useEffect(() => {
    setV(value);
    committed.current = value;
  }, [value]);
  const commit = (next: string) => {
    if (next === committed.current) return;
    committed.current = next;
    onCommit(next);
  };
  const id = useRef(`dl-${Math.random().toString(36).slice(2)}`);
  return (
    <span className={`vi${warn ? " has-warn" : ""} ${className ?? ""}`} title={warn ?? undefined}>
      <input
        value={v}
        placeholder={placeholder}
        list={list ? id.current : undefined}
        spellCheck={false}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => commit(v.trim())}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit(v.trim());
            (e.target as HTMLInputElement).blur();
          } else if (e.key === "Escape") {
            setV(committed.current);
            onPreview?.(committed.current);
            (e.target as HTMLInputElement).blur();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            const step = (e.shiftKey ? 10 : e.altKey ? 0.1 : 1) * (e.key === "ArrowUp" ? 1 : -1);
            const next = bump(v || placeholder || "0", step);
            if (next) {
              e.preventDefault();
              setV(next);
              onPreview?.(next);
            }
          }
        }}
      />
      {list && (
        <datalist id={id.current}>
          {list.map((o) => (
            <option key={o} value={o} />
          ))}
        </datalist>
      )}
    </span>
  );
}

// a label you drag sideways to change the number next to it, like figma's
export function Scrub({ label, value, placeholder, onPreview, onCommit, step = 1 }: { label: string; value: string; placeholder?: string; step?: number; onPreview(v: string): void; onCommit(v: string): void }) {
  const start = (e: React.PointerEvent) => {
    const base = value || placeholder || "0";
    if (!parseNum(base)) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const sx = e.clientX;
    let last = base;
    const move = (ev: PointerEvent) => {
      const k = ev.shiftKey ? 10 : ev.altKey ? 0.1 : 1;
      const next = bump(base, Math.round((ev.clientX - sx) / 2) * step * k);
      if (next && next !== last) {
        last = next;
        onPreview(next);
      }
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      document.body.classList.remove("is-scrubbing");
      if (last !== base) onCommit(last);
    };
    document.body.classList.add("is-scrubbing");
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  return (
    <span className="scrub" onPointerDown={start} title="drag to change, shift for 10">
      {label}
    </span>
  );
}

const COLORISH = /^(#|rgb|hsl|oklch|oklab|lab|lch|color\(|transparent$|currentcolor$|var\(--color)/i;
export const isColor = (v: string) => COLORISH.test(v.trim());

function toHex(v: string): string | null {
  const c = document.createElement("canvas").getContext("2d");
  if (!c) return null;
  c.fillStyle = "#000";
  c.fillStyle = v;
  const out = c.fillStyle;
  return /^#[0-9a-f]{6}$/i.test(out) ? out : null;
}

export function Swatch({ value, resolved, onPick }: { value: string; resolved?: string; onPick?(hex: string): void }) {
  const shown = resolved || value;
  const hex = toHex(shown);
  return (
    <label className="swatch" style={{ background: shown }} title={shown}>
      {onPick && hex && <input type="color" value={hex} onChange={(e) => onPick(e.target.value)} />}
    </label>
  );
}

export function Row({ label, children, hint }: { label: React.ReactNode; children: React.ReactNode; hint?: string | null }) {
  return (
    <div className="prow">
      <span className="prow-label">{label}</span>
      <span className="prow-field">{children}</span>
      {hint && <span className="prow-hint">{hint}</span>}
    </div>
  );
}

export function timeAgo(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}
