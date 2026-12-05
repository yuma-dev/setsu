import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ClipGroupData } from "./grouping";
import type { GridLayoutHint } from "./ClipGroup";

// the library's scrollbar, with dates. the thumb rides a css scroll timeline (no js per scroll
// frame); labels and the bubble are worked out only while the pointer is on the rail, from group
// offsets plus row maths, so nothing has to mount to know where May is

interface Props {
  scrollRef: RefObject<HTMLDivElement | null>;
  gridRef: RefObject<HTMLDivElement | null>;
  groups: ClipGroupData[];
  collapsed: Record<string, boolean>;
  layoutHint: GridLayoutHint | null;
  shuffled: boolean;
}

interface Mark {
  /** content y, px from the top of the scroll content */
  y: number;
  text: string;
  major: boolean;
}

interface Span {
  top: number;
  rowsTop: number;
  group: ClipGroupData;
  open: boolean;
}

const RELATIVE = new Set(["Today", "Yesterday", "This Week", "This Month"]);
const MIN_THUMB = 28;
const LABEL_GAP = 24;
// what you are looking at sits a bit below the viewport's top edge
const LOOK = 0.25;

interface Geo {
  track: number;
  thumb: number;
  free: number;
  range: number;
  view: number;
}

function geoOf(scroller: HTMLElement, rail: HTMLElement): Geo {
  const track = rail.clientHeight;
  const thumb = parseFloat(rail.style.getPropertyValue("--thumb-h")) || MIN_THUMB;
  return { track, thumb, free: Math.max(1, track - thumb), range: Math.max(1, scroller.scrollHeight - scroller.clientHeight), view: scroller.clientHeight };
}

/** scrollTop the page lands on with the thumb grabbed `grab` px below its top and the pointer at rail y `p` */
const scrollFor = (g: Geo, p: number, grab: number) => (Math.min(g.free, Math.max(0, p - grab)) / g.free) * g.range;

/** rail y where a centred grab brings content y into view */
const railFor = (g: Geo, y: number) => (Math.min(1, Math.max(0, (y - g.view * LOOK) / g.range)) * g.free) + g.thumb / 2;

const month = (ts: number, withYear: boolean) =>
  new Date(ts).toLocaleDateString(undefined, withYear ? { month: "short", year: "numeric" } : { month: "short" });

function spansOf(grid: HTMLElement, groups: ClipGroupData[], collapsed: Record<string, boolean>): Span[] {
  const out: Span[] = [];
  for (const group of groups) {
    const section = grid.querySelector<HTMLElement>(`.clip-group[data-group="${CSS.escape(group.name)}"]`);
    if (!section) continue;
    const header = section.querySelector<HTMLElement>(".clip-group-header");
    // cards start 4 px under the header (.clip-group-content padding minus its margin)
    out.push({ top: section.offsetTop, rowsTop: section.offsetTop + (header?.offsetHeight ?? 44) + 4, group, open: !collapsed[group.name] });
  }
  return out;
}

function marksOf(spans: Span[], hint: GridLayoutHint | null, shuffled: boolean): Mark[] {
  const marks: Mark[] = [];
  const thisYear = new Date().getFullYear();
  for (const s of spans) {
    marks.push({ y: s.top, text: s.group.name, major: true });
    if (shuffled || !hint || !s.open || RELATIVE.has(s.group.name)) continue;
    let last = "";
    s.group.clips.forEach((c, i) => {
      const d = new Date(c.createdAt);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      if (key === last) return;
      const first = last === "";
      last = key;
      // the group label already marks where its first month starts
      if (first) return;
      marks.push({ y: s.rowsTop + Math.floor(i / hint.cols) * hint.rowH, text: month(c.createdAt, d.getFullYear() !== thisYear && s.group.name === "This Year"), major: false });
    });
  }
  return marks;
}

function labelAt(y: number, spans: Span[], hint: GridLayoutHint | null, shuffled: boolean): string {
  let s: Span | undefined;
  for (const span of spans) if (span.top <= y + 1) s = span;
  if (!s) return spans[0]?.group.name ?? "";
  if (shuffled || RELATIVE.has(s.group.name) || !s.open || !hint || y < s.rowsTop) return s.group.name;
  const i = Math.min(s.group.clips.length - 1, Math.max(0, Math.floor((y - s.rowsTop) / hint.rowH) * hint.cols));
  return month(s.group.clips[i].createdAt, true);
}

export default function Scrubber({ scrollRef, gridRef, groups, collapsed, layoutHint, shuffled }: Props) {
  const railRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [marks, setMarks] = useState<{ labels: { top: number; text: string }[]; ticks: number[] } | null>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const [scrollable, setScrollable] = useState(false);
  const spansRef = useRef<Span[]>([]);
  const dragRef = useRef<{ grab: number } | null>(null);

  // thumb size and the track length are the only things js keeps up to date, and only on resize
  useEffect(() => {
    const scroller = scrollRef.current;
    const grid = gridRef.current;
    const rail = railRef.current;
    if (!scroller || !grid || !rail) return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      const track = rail.clientHeight;
      const ratio = scroller.clientHeight / Math.max(1, scroller.scrollHeight);
      const thumb = Math.max(MIN_THUMB, Math.round(track * ratio));
      rail.style.setProperty("--track", `${track}px`);
      rail.style.setProperty("--thumb-h", `${thumb}px`);
      setScrollable(ratio < 0.999);
    };
    const ro = new ResizeObserver(() => {
      if (!raf) raf = requestAnimationFrame(sync);
    });
    ro.observe(scroller);
    ro.observe(grid);
    sync();
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [scrollRef, gridRef]);

  const measure = useCallback(() => {
    const scroller = scrollRef.current;
    const grid = gridRef.current;
    const rail = railRef.current;
    if (!scroller || !grid || !rail) return;
    const spans = spansOf(grid, groups, collapsed);
    spansRef.current = spans;
    const g = geoOf(scroller, rail);
    // only groups get words; months are ticks on the track, the bubble says which one
    const edge = LABEL_GAP / 2;
    const all = marksOf(spans, layoutHint, shuffled).map((m) => ({ ...m, top: Math.round(Math.min(g.track - edge, Math.max(edge, railFor(g, m.y)))) }));
    const kept: typeof all = [];
    for (const m of all) {
      if (!m.major) continue;
      if (kept.length && m.top - kept[kept.length - 1].top < LABEL_GAP) continue;
      kept.push(m);
    }
    const ticks: number[] = [];
    for (const m of all) {
      if (m.major || ticks.some((t) => Math.abs(t - m.top) < 4)) continue;
      ticks.push(m.top);
    }
    setMarks({ labels: kept, ticks });
  }, [scrollRef, gridRef, groups, collapsed, layoutHint, shuffled]);

  const railY = (clientY: number) => {
    const r = railRef.current!.getBoundingClientRect();
    return Math.min(r.height, Math.max(0, clientY - r.top));
  };

  const showBubble = (clientY: number) => {
    const scroller = scrollRef.current;
    const rail = railRef.current;
    const bubble = bubbleRef.current;
    if (!scroller || !rail || !bubble) return;
    const g = geoOf(scroller, rail);
    const p = railY(clientY);
    const top = dragRef.current ? scroller.scrollTop : scrollFor(g, p, g.thumb / 2);
    bubble.textContent = labelAt(top + g.view * LOOK, spansRef.current, layoutHint, shuffled);
    bubble.style.transform = `translateY(${Math.round(p)}px)`;
    // a label the bubble sits on steps aside instead of showing through it
    labelsRef.current?.querySelectorAll<HTMLElement>(".scrubber-mark").forEach((el) => {
      el.classList.toggle("covered", Math.abs(parseFloat(el.style.top) - p) < LABEL_GAP);
    });
  };

  const scrollToRail = (clientY: number, grab: number) => {
    const scroller = scrollRef.current;
    const rail = railRef.current;
    if (!scroller || !rail) return;
    scroller.scrollTop = scrollFor(geoOf(scroller, rail), railY(clientY), grab);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const rail = railRef.current;
    const scroller = scrollRef.current;
    if (!rail || !scroller) return;
    e.preventDefault();
    rail.setPointerCapture(e.pointerId);
    const g = geoOf(scroller, rail);
    const thumbTop = (scroller.scrollTop / g.range) * g.free;
    const y = railY(e.clientY);
    // grabbing the thumb keeps it under the pointer where it was taken; the track jumps to centre it
    const grab = y >= thumbTop && y <= thumbTop + g.thumb ? y - thumbTop : g.thumb / 2;
    dragRef.current = { grab };
    rail.classList.add("dragging");
    scrollToRail(e.clientY, grab);
    if (!marks) measure();
    showBubble(e.clientY);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) scrollToRail(e.clientY, dragRef.current.grab);
    showBubble(e.clientY);
  };

  const endDrag = () => {
    dragRef.current = null;
    railRef.current?.classList.remove("dragging");
  };

  return (
    <div
      ref={railRef}
      className={`scrubber${scrollable ? "" : " idle"}`}
      aria-hidden="true"
      onPointerEnter={(e) => {
        measure();
        showBubble(e.clientY);
      }}
      onPointerLeave={() => {
        if (!dragRef.current) setMarks(null);
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={() => {
        endDrag();
        if (!railRef.current?.matches(":hover")) setMarks(null);
      }}
    >
      <div className="scrubber-track" />
      <div className="scrubber-thumb" />
      {marks ? (
        <>
          <div className="scrubber-ticks">
            {marks.ticks.map((t) => (
              <i key={t} style={{ top: t }} />
            ))}
          </div>
          <div className="scrubber-marks" ref={labelsRef}>
            {marks.labels.map((m) => (
              <span key={`${m.text}-${m.top}`} className="scrubber-mark" style={{ top: m.top }}>
                {m.text}
              </span>
            ))}
          </div>
        </>
      ) : null}
      <div className="scrubber-bubble" ref={bubbleRef} />
    </div>
  );
}
