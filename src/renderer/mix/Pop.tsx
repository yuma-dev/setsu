import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { clamp, inert, useSize, useSpring } from "./motion";
import { useDismiss } from "./parts";

export interface PopProps {
  open: boolean;
  /** where the button is that opened it, from the left edge of the box this sits in */
  x: number;
  y: number;
  width: number;
  label: string;
  color?: string;
  close(): void;
  children: ReactNode;
}

// a small window under the button that opened it. it grows out of that button and goes back into it
export default function Pop(props: PopProps) {
  const last = useRef(props);
  const [there, setThere] = useState(props.open);
  if (props.open) last.current = props;
  if (props.open && !there) setThere(true);
  return there ? <Box {...last.current} open={props.open} gone={() => setThere(false)} /> : null;
}

function Box({ open, x, y, width, label, color, close, children, gone }: PopProps & { gone(): void }) {
  const inner = useRef<HTMLDivElement>(null);
  const box = useDismiss(open, close);
  const { h } = useSize(inner);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = box.current?.offsetParent as HTMLElement | null;
    const page = box.current?.closest<HTMLElement>(".sm");
    if (!el || !page) return;
    const read = () => setRoom({ w: el.clientWidth, h: page.getBoundingClientRect().bottom - el.getBoundingClientRect().top - y - 14 });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(page);
    return () => ro.disconnect();
  }, [box, y]);
  const left = clamp(x - width / 2, 0, Math.max(0, room.w - width));
  useSpring(
    h && room.w ? { left, o: open ? 1 : 0, high: h, tip: x - left } : null,
    (v) => {
      const el = box.current;
      if (!el) return;
      el.style.transform = `translate(${v.left}px, ${y}px) scale(${0.92 + v.o * 0.08})`;
      el.style.height = v.high + "px";
      el.style.opacity = String(clamp(v.o * 1.4));
      el.style.setProperty("--ox", v.tip + "px");
    },
    { from: { o: 0 }, end: () => !open && gone() },
  );
  return (
    <div className="mx-pop" ref={box} role="dialog" aria-label={label} {...inert(!open)} style={{ width, opacity: 0, ...(color ? { "--tint": color } : {}) } as CSSProperties}>
      <i className="mx-pop-tip" aria-hidden />
      <div className="mx-pop-clip">
        <div className="mx-pop-in" ref={inner} style={{ maxHeight: room.h || undefined }}>
          {children}
        </div>
      </div>
    </div>
  );
}
