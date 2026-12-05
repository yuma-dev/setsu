import { useEffect, type MutableRefObject, type RefObject } from "react";

// box selection: a drag that starts on empty grid space draws a box and selects the cards it
// touches, ctrl or shift adds to what was selected. the box lives in scroll content coordinates so
// the edges can scroll the grid under it. card rects are cached the first time a card is seen near
// the view: measuring cards of a content-visibility skipped group would force its layout (the
// content-visibility gotcha in perf notes)

interface Options {
  scrollRef: RefObject<HTMLDivElement | null>;
  gridRef: RefObject<HTMLDivElement | null>;
  selectedRef: MutableRefObject<Set<string>>;
  anchorRef: MutableRefObject<string | null>;
  orderedNamesRef: MutableRefObject<string[]>;
  publish: () => void;
  clearSelection: () => void;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const THRESHOLD = 5;
// the band at the scroller's top and bottom that scrolls while the pointer is in it, and the top speed
const EDGE = 48;
const MAX_SPEED = 28;

// where a press can start a box: the grid's own gaps, not a card, header, button or field
const NOT_EMPTY = ".clip-item, .clip-group-header, button, a, input, textarea, select, [role='button'], .clip-empty";

export function useMarquee({ scrollRef, gridRef, selectedRef, anchorRef, orderedNamesRef, publish, clearSelection }: Options): void {
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    let down: { id: number; x: number; y: number; base: Set<string>; additive: boolean } | null = null;
    let box: Box | null = null;
    let el: HTMLDivElement | null = null;
    let pointer = { x: 0, y: 0 };
    let raf = 0;
    let rects = new Map<string, { l: number; t: number; r: number; b: number }>();

    const contentPoint = (cx: number, cy: number) => {
      const r = scroller.getBoundingClientRect();
      return { x: cx - r.left + scroller.scrollLeft, y: cy - r.top + scroller.scrollTop };
    };

    /** cards near the view get (re)measured; the rest keep the rect they had when last seen */
    const measureNear = () => {
      const grid = gridRef.current;
      if (!grid) return;
      const view = scroller.getBoundingClientRect();
      const ox = view.left - scroller.scrollLeft;
      const oy = view.top - scroller.scrollTop;
      grid.querySelectorAll<HTMLElement>(":scope > .clip-group").forEach((g) => {
        const gr = g.getBoundingClientRect();
        if (gr.bottom < view.top - view.height || gr.top > view.bottom + view.height) return;
        g.querySelectorAll<HTMLElement>(".clip-item[data-original-name]").forEach((c) => {
          const r = c.getBoundingClientRect();
          if (r.bottom < view.top - 200 || r.top > view.bottom + 200) return;
          rects.set(c.dataset.originalName!, { l: r.left - ox, t: r.top - oy, r: r.right - ox, b: r.bottom - oy });
        });
      });
    };

    const paint = () => {
      if (!box || !el) return;
      const view = scroller.getBoundingClientRect();
      const l = Math.min(box.x0, box.x1) - scroller.scrollLeft + view.left;
      const t = Math.min(box.y0, box.y1) - scroller.scrollTop + view.top;
      const w = Math.abs(box.x1 - box.x0);
      const h = Math.abs(box.y1 - box.y0);
      // clipped to the scroller, the part scrolled out of view isn't drawn over the titlebar
      const top = Math.max(t, view.top);
      const bottom = Math.min(t + h, view.bottom);
      el.style.transform = `translate(${Math.round(l)}px, ${Math.round(top)}px)`;
      el.style.width = `${Math.round(w)}px`;
      el.style.height = `${Math.max(0, Math.round(bottom - top))}px`;
    };

    const apply = () => {
      if (!box || !down) return;
      const l = Math.min(box.x0, box.x1);
      const r = Math.max(box.x0, box.x1);
      const t = Math.min(box.y0, box.y1);
      const b = Math.max(box.y0, box.y1);
      const next = down.additive ? new Set(down.base) : new Set<string>();
      for (const [name, c] of rects) if (c.r > l && c.l < r && c.b > t && c.t < b) next.add(name);
      const prev = selectedRef.current;
      let changed = next.size !== prev.size;
      const grid = gridRef.current;
      if (grid) {
        // only cards whose state flips are touched, a box over 2000 cards stays cheap
        for (const n of prev) if (!next.has(n)) { changed = true; card(grid, n)?.classList.remove("selected"); }
        for (const n of next) if (!prev.has(n)) { changed = true; card(grid, n)?.classList.add("selected"); }
      }
      if (!changed) return;
      selectedRef.current = next;
      if (!anchorRef.current || !next.has(anchorRef.current)) anchorRef.current = orderedNamesRef.current.find((n) => next.has(n)) ?? null;
      publish();
    };

    const tick = () => {
      raf = 0;
      if (!box) return;
      const view = scroller.getBoundingClientRect();
      let dy = 0;
      if (pointer.y < view.top + EDGE) dy = -Math.min(MAX_SPEED, ((view.top + EDGE - pointer.y) / EDGE) * MAX_SPEED);
      else if (pointer.y > view.bottom - EDGE) dy = Math.min(MAX_SPEED, ((pointer.y - (view.bottom - EDGE)) / EDGE) * MAX_SPEED);
      if (dy) scroller.scrollTop += dy;
      const p = contentPoint(pointer.x, pointer.y);
      box.x1 = p.x;
      box.y1 = Math.max(0, Math.min(scroller.scrollHeight, p.y));
      measureNear();
      apply();
      paint();
      // keeps scrolling while the pointer rests in an edge band
      if (dy) raf = requestAnimationFrame(tick);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };

    const start = () => {
      if (!down) return;
      const p = contentPoint(down.x, down.y);
      box = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      rects = new Map();
      el = document.createElement("div");
      el.className = "marquee-box";
      document.body.appendChild(el);
      document.body.classList.add("marquee-active");
      window.getSelection()?.removeAllRanges();
      try {
        scroller.setPointerCapture(down.id);
      } catch {
        /* pointer already gone */
      }
      if (!down.additive && selectedRef.current.size) clearSelection();
      down.base = down.additive ? new Set(selectedRef.current) : new Set();
    };

    const end = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      el?.remove();
      el = null;
      box = null;
      down = null;
      rects = new Map();
      document.body.classList.remove("marquee-active");
    };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType === "touch") return;
      const target = e.target as HTMLElement;
      if (!gridRef.current?.contains(target) && target !== scroller) return;
      if (target.closest(NOT_EMPTY)) return;
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      down = { id: e.pointerId, x: e.clientX, y: e.clientY, base: new Set(), additive };
      pointer = { x: e.clientX, y: e.clientY };
    };

    const onMove = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      pointer = { x: e.clientX, y: e.clientY };
      if (!box) {
        if (Math.hypot(e.clientX - down.x, e.clientY - down.y) < THRESHOLD) return;
        start();
      }
      schedule();
    };

    const onUp = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      // a plain click on empty space lets go of the selection, like explorer
      if (!box && !down.additive && selectedRef.current.size) clearSelection();
      end();
    };

    const onScroll = () => {
      if (box) schedule();
    };

    scroller.addEventListener("pointerdown", onDown);
    scroller.addEventListener("pointermove", onMove);
    scroller.addEventListener("pointerup", onUp);
    scroller.addEventListener("pointercancel", end);
    scroller.addEventListener("lostpointercapture", end);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("pointerdown", onDown);
      scroller.removeEventListener("pointermove", onMove);
      scroller.removeEventListener("pointerup", onUp);
      scroller.removeEventListener("pointercancel", end);
      scroller.removeEventListener("lostpointercapture", end);
      scroller.removeEventListener("scroll", onScroll);
      end();
    };
  }, [scrollRef, gridRef, selectedRef, anchorRef, orderedNamesRef, publish, clearSelection]);
}

function card(grid: HTMLElement, name: string): HTMLElement | null {
  return grid.querySelector<HTMLElement>(`.clip-item[data-original-name="${CSS.escape(name)}"]`);
}
