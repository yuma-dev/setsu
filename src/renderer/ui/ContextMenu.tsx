import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export interface ContextMenuSide {
  /** the row that opened it, the panel lines up with it */
  anchor: HTMLElement;
  /** changes when another row's panel replaces this one */
  id: string;
  content: ReactNode;
}

interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  onClose: () => void;
  children: ReactNode;
  /** grow upward from y, for menus opened from something docked at the bottom */
  above?: boolean;
  /** a submenu panel hanging off the side of one of its rows */
  side?: ContextMenuSide | null;
  /** pointer over the side panel, the host keeps it open */
  onSideEnter?: () => void;
}

const MARGIN = 8;
// the side panel's first row lines up with the row that opened it (the panel's own padding)
const SIDE_PAD = 6;

/** Right-click menu anchored at a point (vs Popover, which anchors to an element).
 * Clamps to viewport; closes on Escape, outside pointerdown, scroll, resize. */
export default function ContextMenu({ open, x, y, onClose, children, above = false, side = null, onSideEnter }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [sidePos, setSidePos] = useState<{ left: number; top: number; flip: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = ref.current;
      const w = el?.offsetWidth ?? 220;
      const h = el?.offsetHeight ?? 0;
      setPos({
        left: Math.max(MARGIN, Math.min(x, window.innerWidth - w - MARGIN)),
        top: Math.max(MARGIN, Math.min(above ? y - h - 6 : y, window.innerHeight - h - MARGIN)),
      });
    };
    place();
    const raf = requestAnimationFrame(place);
    return () => cancelAnimationFrame(raf);
  }, [open, x, y, above]);

  // right of the menu, or left when the window ends first; a panel that grows (tag search) re-clamps
  const sideId = side?.id;
  useLayoutEffect(() => {
    if (!open || !side) {
      setSidePos(null);
      return;
    }
    const el = sideRef.current;
    const menu = ref.current;
    if (!el || !menu) return;
    const place = () => {
      const m = menu.getBoundingClientRect();
      const a = side.anchor.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const flip = m.right - 2 + w > window.innerWidth - MARGIN;
      setSidePos({
        left: flip ? Math.max(MARGIN, m.left + 2 - w) : m.right - 2,
        top: Math.max(MARGIN, Math.min(a.top - SIDE_PAD, window.innerHeight - h - MARGIN)),
        flip,
      });
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
    // side.anchor/content change together with the id
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sideId, pos.left, pos.top]);

  useEffect(() => {
    if (!open) return;
    const close = () => onClose();
    const inside = (t: EventTarget | null) => Boolean(t instanceof Node && (ref.current?.contains(t) || sideRef.current?.contains(t)));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!inside(e.target)) onClose();
    };
    // page scroll dismisses; a scrollable panel inside it (the "Manage tags" list) must not
    const onScroll = (e: Event) => {
      if (inside(e.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, onClose]);

  return createPortal(
    <AnimatePresence>
      {open ? (
        <motion.div
          key="menu"
          ref={ref}
          className="popover"
          style={{ left: pos.left, top: pos.top }}
          initial={{ opacity: 0, scale: 0.98 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.98 }}
          transition={{ duration: 0.1 }}
        >
          {children}
        </motion.div>
      ) : null}
      {open && side ? (
        <div
          key={`side-${side.id}`}
          ref={sideRef}
          className={`popover ctx-side${sidePos ? " placed" : ""}${sidePos?.flip ? " flip" : ""}`}
          // measured hidden first, then placed and grown out of the row's edge
          style={sidePos ? { left: sidePos.left, top: sidePos.top } : { left: 0, top: 0, visibility: "hidden" }}
          onPointerEnter={onSideEnter}
        >
          {side.content}
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
