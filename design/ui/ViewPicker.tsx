import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { Catalog, View, ViewEntry } from "./types";
import { sameScreen } from "./catalog";

interface Props {
  catalog: Catalog;
  title: string;
  current?: View | null;
  /** where it opens; centered on the canvas when missing */
  at?: { x: number; y: number } | null;
  /** extra controls under the list, e.g. the size for a new frame */
  footer?: React.ReactNode;
  onPick(entry: ViewEntry): void;
  onClose(): void;
}

// every screen the app has, grouped the way the app groups them. type to filter, arrows and enter
export default function ViewPicker({ catalog, title, current, at, footer, onPick, onClose }: Props) {
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const hits = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return catalog.views.filter((e) => {
      const hay = `${e.group} ${e.label} ${e.blurb} ${e.view.section ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [catalog, q]);

  useEffect(() => {
    const i = current ? hits.findIndex((e) => sameScreen(e.view, current)) : -1;
    setCursor(i >= 0 && !q ? i : 0);
  }, [hits, current, q]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [onClose]);

  const groups: { name: string; items: { e: ViewEntry; i: number }[] }[] = [];
  hits.forEach((e, i) => {
    const g = groups.find((x) => x.name === e.group);
    if (g) g.items.push({ e, i });
    else groups.push({ name: e.group, items: [{ e, i }] });
  });

  const style = at ? { left: Math.min(at.x, window.innerWidth - 400), top: Math.min(at.y, window.innerHeight - 520) } : undefined;
  return (
    <div ref={boxRef} className={`picker${at ? "" : " is-center"}`} style={style} onPointerDown={(e) => e.stopPropagation()}>
      <div className="picker-head">{title}</div>
      <label className="picker-search">
        <Search size={13} />
        <input
          autoFocus
          value={q}
          placeholder="Library, audio, recap, recorder..."
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setCursor((c) => Math.min(hits.length - 1, c + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setCursor((c) => Math.max(0, c - 1));
            } else if (e.key === "Enter" && hits[cursor]) onPick(hits[cursor]);
            else if (e.key === "Escape") onClose();
          }}
        />
      </label>
      <div className="picker-list" ref={listRef}>
        {groups.map((g) => (
          <div key={g.name} className="picker-group">
            <div className="picker-group-name">{g.name}</div>
            {g.items.map(({ e, i }) => (
              <button
                key={e.id}
                data-i={i}
                className={`picker-item${i === cursor ? " is-cursor" : ""}${current && sameScreen(e.view, current) ? " is-current" : ""}`}
                onMouseEnter={() => setCursor(i)}
                onClick={() => onPick(e)}
              >
                <span className="picker-label">{e.label}</span>
                {e.blurb && <span className="picker-blurb">{e.blurb}</span>}
              </button>
            ))}
          </div>
        ))}
        {!hits.length && <p className="hint pad">Nothing matches "{q}".</p>}
      </div>
      {footer && <div className="picker-foot">{footer}</div>}
    </div>
  );
}
