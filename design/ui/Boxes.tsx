import { memo } from "react";
import type { Frame } from "./types";

type Rect = { x: number; y: number; w: number; h: number };

// a box per source (or family) of the page and one per group inside it, round their frames. the
// room is BOX in host/catalog.cjs, zoomed like the frames, so boxes never overlap. the text is
// screen sized and only the lines that fit the room show, a note goes first when zoomed far out
const BOX = { group: { pad: 56, head: 480 }, source: { pad: 72, head: 560 }, caption: 300 };
// the frame labels above each frame, 12 px text
const LABEL = 22;

const union = (rs: Rect[]): Rect => {
  const x = Math.min(...rs.map((r) => r.x));
  const y = Math.min(...rs.map((r) => r.y));
  return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
};
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
// how many lines of a note fit in the room left under a title
const fits = (room: number, title: number, note: number, most: number) => clamp(Math.floor((room - title * 1.3) / (note * 1.4)), 0, most);

interface Props {
  frames: Frame[];
  rect(f: Frame): Rect;
  zoom: number;
  viewport: { w: number; h: number };
}

interface Group {
  title: string;
  note?: string;
  dropped?: boolean;
  frames: Frame[];
}

function Boxes({ frames, rect, zoom, viewport }: Props) {
  const sources = new Map<string, { title: string; note?: string; frames: Frame[] }>();
  for (const f of frames) {
    if (!f.box) continue;
    const s = sources.get(f.box.key) ?? { title: f.box.title, frames: [] };
    s.note = s.note || f.box.note;
    s.frames.push(f);
    sources.set(f.box.key, s);
  }
  const gTitle = clamp(120 * zoom, 11, 17);
  const gNote = clamp(96 * zoom, 10.5, 13.5);
  const sTitle = clamp(170 * zoom, 13, 26);
  const sNote = clamp(110 * zoom, 11, 15);
  // a frame's room on screen: the caption under it counts
  const room = (f: Frame) => {
    const r = rect(f);
    return f.caption ? { ...r, h: r.h + BOX.caption * zoom } : r;
  };
  const out: React.ReactNode[] = [];
  for (const [key, s] of sources) {
    const groups = new Map<string, Group>();
    const loose: Rect[] = [];
    for (const f of s.frames) {
      if (!f.group) {
        const r = room(f);
        loose.push({ ...r, y: r.y - LABEL, h: r.h + LABEL });
        continue;
      }
      const g = groups.get(f.group.key) ?? { title: f.group.title, note: f.group.note, dropped: f.group.dropped, frames: [] };
      g.frames.push(f);
      groups.set(f.group.key, g);
    }
    const inner: Rect[] = [...loose];
    const groupBoxes: React.ReactNode[] = [];
    for (const [gk, g] of groups) {
      const fr = union(g.frames.map(room));
      const pad = BOX.group.pad * zoom;
      const top = (BOX.group.pad + BOX.group.head) * zoom;
      const r = { x: fr.x - pad, y: fr.y - top, w: fr.w + 2 * pad, h: fr.h + top + pad };
      inner.push(r);
      const lines = g.note ? fits(top - LABEL - Math.max(6, pad), gTitle, gNote, 2) : 0;
      groupBoxes.push(
        <div key={gk} className={`box is-group${g.dropped ? " is-dropped" : ""}`} style={{ left: r.x, top: r.y, width: r.w, height: r.h }}>
          <div className="box-head" style={{ padding: `${Math.max(5, pad * 0.6)}px ${Math.max(8, pad)}px 0` }}>
            <span className="box-title" style={{ fontSize: gTitle }}>
              {g.title} <small>{g.dropped ? "dropped" : g.frames.length}</small>
            </span>
            {lines > 0 && (
              <span className="box-note" style={{ fontSize: gNote, WebkitLineClamp: lines }}>
                {g.note}
              </span>
            )}
          </div>
        </div>,
      );
    }
    const ir = union(inner);
    const pad = BOX.source.pad * zoom;
    const top = (BOX.source.pad + BOX.source.head) * zoom;
    const r = { x: ir.x - pad, y: ir.y - top, w: ir.w + 2 * pad, h: ir.h + top + pad };
    if (r.x > viewport.w || r.y > viewport.h || r.x + r.w < 0 || r.y + r.h < 0) continue;
    const lines = s.note ? fits(top - Math.max(8, pad * 0.6) - 6, sTitle, sNote, 3) : 0;
    out.push(
      <div key={key} className="box is-source" style={{ left: r.x, top: r.y, width: r.w, height: r.h }}>
        <div className="box-head" style={{ padding: `${Math.max(8, pad * 0.6)}px ${Math.max(10, pad)}px 0` }}>
          <span className="box-title" style={{ fontSize: sTitle }}>
            {s.title}
          </span>
          {lines > 0 && (
            <span className="box-note" style={{ fontSize: sNote, WebkitLineClamp: lines }}>
              {s.note}
            </span>
          )}
        </div>
      </div>,
      ...groupBoxes,
    );
  }
  return <>{out}</>;
}

export default memo(Boxes);
