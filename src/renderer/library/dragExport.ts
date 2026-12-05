import type { LocalClip } from "./types";
import { savedExportArgs } from "../player/playerExport";

// dragging a card out drops an export, not the raw recording. main (main/drag-export.js) runs the
// export, a chip follows the cursor while the button is held and the os drag takes over once the
// file exists. let go early outside the app and it parks there as a card, over the app or with
// esc it's cancelled. this side only reports the pointer and the release. alt at the start drags
// the original files instead

interface Toaster {
  show: (message: string, kind?: "info" | "success" | "error", durationMs?: number) => number;
}

// a short accidental drag shouldn't start an encode
const START_DISTANCE = 24;

let seq = 0;
// the drag whose button is still down, one at a time
let holding: string | null = null;

export function startCardDrag(e: { clientX: number; clientY: number; altKey: boolean }, clips: LocalClip[], toast: Toaster): void {
  if (e.altKey) {
    window.clips.startClipDrag(clips.map((c) => c.originalName));
    return;
  }
  if (holding || clips.length === 0) return;
  // ids outlive a page reload in main, parked cards from before it keep theirs
  const id = `${Date.now().toString(36)}-${++seq}`;
  holding = id;

  const x0 = e.clientX;
  const y0 = e.clientY;
  let begun = false;
  let done = false;
  let raf = 0;
  let last: { x: number; y: number } | null = null;

  // screen coordinates, at most once a frame; main checks them against the real cursor
  const report = (x: number, y: number) => {
    last = { x, y };
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (last && !done) window.clips.dragFollow({ type: "move", id, x: last.x, y: last.y });
    });
  };

  const cleanup = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    window.removeEventListener("mousemove", onMove, true);
    window.removeEventListener("mouseup", onUp, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", onUp);
    document.body.classList.remove("drag-exporting");
    if (holding === id) holding = null;
  };

  const begin = (sx: number, sy: number) => {
    begun = true;
    document.body.classList.add("drag-exporting");
    window.clips.dragFollow({ type: "start", id, count: clips.length, x: sx, y: sy });
    void (async () => {
      try {
        const items = await Promise.all(
          clips.map(async (c) => {
            const a = await savedExportArgs(c.originalName);
            return { name: c.originalName, title: c.customName, start: a.start, end: a.end, volume: a.volume, speed: a.speed, audioMix: a.mix ?? undefined };
          }),
        );
        const res = await window.clips.exportForDrag(id, items);
        // a parked card shows its own failure
        if (!res.success && !res.quiet) toast.show(`Export failed: ${res.error}`, "error");
      } catch (err) {
        toast.show(`Export failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        // main started the os drag (or the card parked), the button events end there
        cleanup();
      }
    })();
  };

  const onMove = (m: MouseEvent) => {
    if (!(m.buttons & 1)) {
      onUp();
      return;
    }
    if (!begun && Math.hypot(m.clientX - x0, m.clientY - y0) >= START_DISTANCE) begin(m.screenX, m.screenY);
    else if (begun) report(m.screenX, m.screenY);
  };
  const onUp = () => {
    if (begun && !done) window.clips.dragFollow({ type: "up", id });
    cleanup();
  };
  const onKey = (k: KeyboardEvent) => {
    if (k.key !== "Escape") return;
    k.preventDefault();
    k.stopPropagation();
    if (begun && !done) window.clips.dragFollow({ type: "cancel", id });
    cleanup();
  };

  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("mouseup", onUp, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("blur", onUp);
}
