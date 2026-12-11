import { useEffect, useRef, useState } from "react";
import { ChevronDown, Filter, X } from "lucide-react";
import type { Catalog, Frame, View } from "./types";
import { axisKey, sizeLabel, stateLabel, viewLabel, type Axis } from "./catalog";

export type Filters = Partial<Record<Axis, string[]>>;

const AXES: { id: Axis; label: string }[] = [
  { id: "view", label: "Screen" },
  { id: "size", label: "Size" },
  { id: "state", label: "State" },
  { id: "scenario", label: "Scenario" },
];

export const matches = (f: Frame, filters: Filters) => AXES.every(({ id }) => !filters[id]?.length || axisKey(f, id).some((k) => filters[id]!.includes(k)));

function valueLabel(axis: Axis, key: string, cat: Catalog): string {
  if (axis === "view") return viewLabel(JSON.parse(key) as View, cat);
  if (axis === "size") {
    const [w, h] = key.split("x").map(Number);
    return sizeLabel(w, h);
  }
  if (axis === "state") return key === "none" ? "No state" : stateLabel(key, cat);
  return key;
}

interface Props {
  frames: Frame[];
  catalog: Catalog;
  filters: Filters;
  onFilters(next: Filters): void;
}

// what the frames on this page vary on. an axis shows up once the page has two values on it; picking
// values dims every frame that doesn't match and fits the view to the ones that do
export default function AxisBar({ frames, catalog, filters, onFilters }: Props) {
  const [open, setOpen] = useState<Axis | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [open]);

  const axes = AXES.map((a) => {
    const counts = new Map<string, number>();
    for (const f of frames) for (const k of axisKey(f, a.id)) counts.set(k, (counts.get(k) ?? 0) + 1);
    return { ...a, values: [...counts.entries()].map(([key, n]) => ({ key, n, label: valueLabel(a.id, key, catalog) })) };
  }).filter((a) => a.values.length > 1 || filters[a.id]?.length);
  const active = Object.values(filters).some((v) => v?.length);
  if (!axes.length) return null;
  const shown = frames.filter((f) => matches(f, filters)).length;

  const set = (axis: Axis, values: string[]) => {
    const next = { ...filters, [axis]: values };
    if (!values.length) delete next[axis];
    onFilters(next);
  };

  return (
    <div className="axisbar" ref={ref} onPointerDown={(e) => e.stopPropagation()}>
      <Filter size={12} className="axisbar-icon" />
      {axes.map((a) => {
        const on = filters[a.id] ?? [];
        const summary = on.length === 0 ? "all" : on.length === 1 ? a.values.find((v) => v.key === on[0])?.label ?? on[0] : `${on.length} picked`;
        return (
          <div key={a.id} className="axis">
            <button className={`axis-btn${on.length ? " on" : ""}${open === a.id ? " open" : ""}`} onClick={() => setOpen(open === a.id ? null : a.id)}>
              <span className="axis-name">{a.label}</span>
              <span className="axis-value">{summary}</span>
              <ChevronDown size={11} />
            </button>
            {open === a.id && (
              <div className="axis-menu">
                {a.values.map((v) => (
                  <label key={v.key} className={`axis-item${on.includes(v.key) ? " on" : ""}`}>
                    <input type="checkbox" checked={on.includes(v.key)} onChange={() => set(a.id, on.includes(v.key) ? on.filter((x) => x !== v.key) : [...on, v.key])} />
                    <span className="axis-item-label">{v.label}</span>
                    <span className="axis-item-n">{v.n}</span>
                    <button className="axis-only" title="Only this one" onClick={(e) => (e.preventDefault(), set(a.id, [v.key]))}>
                      only
                    </button>
                  </label>
                ))}
                {on.length > 0 && (
                  <button className="axis-clear" onClick={() => set(a.id, [])}>
                    Show every {a.label.toLowerCase()}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
      {active && (
        <>
          <span className="axisbar-count">
            {shown} of {frames.length}
          </span>
          <button className="icon small" title="Clear filters" onClick={() => onFilters({})}>
            <X size={12} />
          </button>
        </>
      )}
    </div>
  );
}
