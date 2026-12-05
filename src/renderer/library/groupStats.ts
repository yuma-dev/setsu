import { useEffect, useState, type RefObject } from "react";
import { formatBytes } from "../storage/jobs";
import type { LocalClip } from "./types";

// size and length shown on a group header. asked only once the header comes near the screen,
// a 2000 clip library has dozens of groups and each ask reads every clip's thumbnail meta in main
const cache = new Map<string, string>();

function keyOf(name: string, clips: LocalClip[]): string {
  return `${name}\n${clips.length}\n${clips[0]?.originalName ?? ""}\n${clips[clips.length - 1]?.originalName ?? ""}`;
}

function length(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return `${Math.round(seconds)} s`;
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export function useGroupStats(anchor: RefObject<HTMLElement | null>, name: string, clips: LocalClip[]): string | null {
  const key = keyOf(name, clips);
  const [got, setGot] = useState<{ key: string; text: string } | null>(null);

  useEffect(() => {
    const el = anchor.current;
    if (!el || cache.has(key)) return;
    let alive = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        window.clips
          .getClipStats(clips.map((c) => c.originalName))
          .then((s) => {
            // a group still missing durations would show a length that is too short
            const text = s.missingDurations === 0 && s.duration > 0 ? `${formatBytes(s.size)} · ${length(s.duration)}` : formatBytes(s.size);
            cache.set(key, text);
            if (alive) setGot({ key, text });
          })
          .catch(() => undefined);
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => {
      alive = false;
      io.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return cache.get(key) ?? (got?.key === key ? got.text : null);
}
