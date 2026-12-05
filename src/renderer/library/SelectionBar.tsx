import { useEffect, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import NumberFlow from "@number-flow/react";
import { Gamepad2, MoreHorizontal, Star, StarOff, Tag, Trash2, X } from "lucide-react";
import { useSelectionStore } from "./selectionStore";
import { formatBytes } from "../storage/jobs";
import type { LocalClip } from "./types";
import type { ClipAction } from "./ContextMenuHost";

interface SelectionBarProps {
  /** live clip objects for the selected names, in display order */
  clipsFor: (names: string[]) => LocalClip[];
  run: (action: ClipAction, clips: LocalClip[]) => void;
  /** opens the context menu docked above the bar: a panel, or the whole bulk menu */
  openMenu: (anchor: HTMLElement, clips: LocalClip[], panel?: "tags" | "game") => void;
}

function BarButton({ icon, label, onClick, danger, title }: { icon: ReactNode; label?: string; onClick: (el: HTMLElement) => void; danger?: boolean; title?: string }) {
  return (
    <button
      type="button"
      className={`selbar-btn${danger ? " danger" : ""}${label ? "" : " icon-only"}`}
      title={title ?? label}
      aria-label={title ?? label}
      onClick={(e) => onClick(e.currentTarget)}
    >
      {icon}
      {label ? <span>{label}</span> : null}
    </button>
  );
}

/** docked at the bottom of the library while clips are selected: what's picked and what to do with it */
export default function SelectionBar({ clipsFor, run, openMenu }: SelectionBarProps) {
  const names = useSelectionStore((s) => s.names);
  const clear = useSelectionStore((s) => s.clear);
  const [size, setSize] = useState<{ key: string; bytes: number } | null>(null);
  const key = names.join("\n");

  // sizes come from the last scan in main, no disk reads; still waits out a shift-click burst
  useEffect(() => {
    if (names.length === 0) return;
    let alive = true;
    const t = window.setTimeout(() => {
      window.clips
        .getClipStats(names)
        .then((s) => alive && setSize({ key, bytes: s.size }))
        .catch(() => undefined);
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const clips = names.length ? clipsFor(names) : [];
  const allFavorite = clips.length > 0 && clips.every((c) => c.isFavorite);

  return (
    <AnimatePresence>
      {names.length > 0 ? (
        <motion.div
          className="selbar"
          role="toolbar"
          aria-label="Selected clips"
          initial={{ opacity: 0, y: 18, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 14, scale: 0.97, transition: { duration: 0.14 } }}
          transition={{ type: "spring", stiffness: 520, damping: 36, mass: 0.7 }}
        >
          <div className="selbar-count">
            <b>
              <NumberFlow value={names.length} /> selected
            </b>
            <span>{size && size.key === key ? formatBytes(size.bytes) : " "}</span>
          </div>
          <span className="selbar-sep" aria-hidden="true" />
          <BarButton icon={<Tag size={15} />} label="Tags" onClick={(el) => openMenu(el, clips, "tags")} />
          <BarButton icon={<Gamepad2 size={15} />} label="Game" onClick={(el) => openMenu(el, clips, "game")} />
          <BarButton
            icon={allFavorite ? <StarOff size={15} /> : <Star size={15} />}
            label={allFavorite ? "Unfavorite" : "Favorite"}
            onClick={() => run("favorite", clips)}
          />
          <BarButton icon={<Trash2 size={15} />} label="Delete" danger onClick={() => run("delete", clips)} />
          <BarButton icon={<MoreHorizontal size={16} />} title="More" onClick={(el) => openMenu(el, clips)} />
          <span className="selbar-sep" aria-hidden="true" />
          <BarButton icon={<X size={15} />} title="Clear selection (Esc)" onClick={() => clear()} />
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
