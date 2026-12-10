import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { gameIconSrc, listIconUrl, markArtDead, useLibraryGames } from "../library/games";
import {
  addDays,
  clock,
  dayAt,
  daysBetween,
  dstr,
  fmt,
  gameMinutes,
  hrs,
  keyOf,
  MON,
  noGames,
  pcOnlyDay,
  slots,
  sortByTime,
  sum,
  type GameInfo,
  type GameStat,
  type Mode,
  type Model,
  type PersonInfo,
  type Range,
  type Slot,
} from "./model";

export const ACCENT = "#c774e0";

export function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  const seen = useRef<HTMLElement | null>(null);
  const ro = useRef<ResizeObserver | null>(null);
  // runs every render: a chart that first returned its empty text mounts the measured element later
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === seen.current) return;
    ro.current?.disconnect();
    seen.current = el;
    if (!el) return;
    setW(el.clientWidth);
    ro.current = new ResizeObserver(() => setW(el.clientWidth));
    ro.current.observe(el);
  });
  useEffect(() => () => ro.current?.disconnect(), []);
  return w;
}

/** art when the game has some, the exe icon clipdip saved for it otherwise, else its initial */
export function GameIcon({ g, size = 30, radius = 8 }: { g: GameInfo | undefined; size?: number; radius?: number }) {
  const lib = useLibraryGames();
  if (!g) return null;
  const libGame = lib.find((x) => x.id === g.id);
  const src = listIconUrl(g.icon) ?? (libGame ? gameIconSrc(libGame) : null);
  const style = { width: size, height: size, borderRadius: radius };
  if (src) return <img className="pt-icon" src={src} alt="" style={style} draggable={false} onError={() => markArtDead(src)} />;
  return (
    <span className="pt-icon pt-icon-letter" style={{ ...style, color: g.color, fontSize: size * 0.42 }}>
      {g.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

export function Avatar({ p, size = 24 }: { p: PersonInfo | undefined; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (!p) return null;
  const style = { width: size, height: size };
  if (p.avatar && !broken) return <img className="pt-avatar" src={p.avatar} alt="" style={style} draggable={false} onError={() => setBroken(true)} />;
  return (
    <span className="pt-avatar pt-avatar-letter" style={{ ...style, fontSize: size * 0.42 }}>
      {p.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** a few faces, overlapping, with a +n when there are more */
export function Faces({ m, ids, size = 20, max = 4 }: { m: Model; ids: string[]; size?: number; max?: number }) {
  const list = ids.filter((id) => id !== m.me && m.people.has(id));
  if (!list.length) return null;
  return (
    <span className="pt-faces" title={list.map((id) => m.people.get(id)?.name).join(", ")}>
      {list.slice(0, max).map((id) => (
        <Avatar key={id} p={m.people.get(id)} size={size} />
      ))}
      {list.length > max ? <span className="pt-faces-more">+{list.length - max}</span> : null}
    </span>
  );
}

/** tooltip inside a positioned box, flips left near the right edge */
/** x and y are relative to `host`. portaled and fixed so no panel or scroller clips it, and it
 * flips left or above the cursor when it would run off the window */
function Tip({ x, y, host, children }: { x: number; y: number; host: RefObject<HTMLElement | null>; children: ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const h = host.current;
    const t = el.current;
    if (!h || !t) return;
    const b = h.getBoundingClientRect();
    const cx = b.left + x;
    const cy = b.top + y;
    const M = 8;
    let left = cx + 14;
    if (left + t.offsetWidth > window.innerWidth - M) left = cx - t.offsetWidth - 14;
    let top = cy + 14;
    if (top + t.offsetHeight > window.innerHeight - M) top = cy - t.offsetHeight - 12;
    t.style.left = `${Math.max(M, left)}px`;
    t.style.top = `${Math.max(M, top)}px`;
  });
  return createPortal(
    <div className="pt-tip" ref={el}>
      {children}
    </div>,
    document.body,
  );
}

function GameRows({ m, parts }: { m: Model; parts: Record<string, number> }) {
  const order = sortByTime(parts);
  return (
    <>
      {order.slice(0, 6).map((g) => (
        <div key={g} className="pt-tip-row">
          <GameIcon g={m.games.get(g)} size={13} radius={4} />
          <span className="pt-tip-name">{m.games.get(g)?.name}</span>
          <span>{fmt(parts[g])}</span>
        </div>
      ))}
      {order.length > 6 ? <div className="pt-tip-hint">and {order.length - 6} more</div> : null}
    </>
  );
}

/** a sensible top for the y axis and its two grid steps */
function niceMax(v: number): number {
  const steps = [60, 120, 240, 360, 600, 1200, 2400, 3600, 6000, 12000, 24000, 36000, 60000];
  for (const s of steps) if (v <= s * 2) return s * 2;
  return Math.ceil(v / 60000) * 60000;
}

export function Bars({
  m,
  mode,
  r,
  order,
  focus,
  onGo,
}: {
  m: Model;
  mode: Mode;
  r: Range;
  order: string[];
  focus: string | null;
  onGo: (mode: Mode, off: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const W = useWidth(ref);
  const [tip, setTip] = useState<{ x: number; y: number; slot: Slot } | null>(null);
  const E = useMemo(() => slots(m, mode, r), [m, mode, r]);
  const H = 230;
  const top = 30;
  const bot = 22;
  const ch = H - top - bot;
  const lab = 34;
  const totalsBy = E.map((e) => sum(Object.values(e.parts)));
  // pc-only stretches from the import run to 100h a week; once there are game bars they set the scale
  // and pc-only slots lie flat, the tooltip still has their time
  const gameTop = Math.max(...totalsBy, 0);
  const max = niceMax(Math.max(gameTop > 0 ? gameTop : Math.max(...E.map((e) => e.pcOnly ?? 0)), 60));
  const pcH = (v: number) => (gameTop > 0 ? 3 : (ch * v) / max);
  const n = E.length;
  // wide windows spread the bars out instead of fattening them
  const maxBw = n <= 7 ? 64 : n <= 14 ? 46 : n <= 31 ? 22 : 14;
  const minGap = n <= 14 ? 14 : 3;
  const bw = Math.max(2, Math.min(maxBw, (W - lab - minGap * (n - 1)) / n));
  const gap = n > 1 ? (W - lab - bw * n) / (n - 1) : 0;
  const rx = Math.min(4, bw / 3);
  const valid = E.filter((e) => !e.future && e.counted);
  const avg = valid.length > 1 ? sum(valid.map((e) => sum(Object.values(e.parts)))) / valid.length : 0;
  const clipMax = Math.max(1, ...E.map((e) => e.clips));
  const y0 = top + ch;
  const per = mode === "year" || (mode === "all" && n > 0 && E[0].go?.mode === "month") ? "a month" : mode === "all" ? "a week" : "a day";

  return (
    <div className="pt-chart" ref={ref} onMouseLeave={() => setTip(null)}>
      {W > 0 && (
        <svg width={W} height={H}>
          {[1, 2].map((k) => {
            const v = (max * k) / 2;
            const y = y0 - (ch * v) / max;
            return (
              <g key={k}>
                <line x1={0} x2={W - lab + 2} y1={y} y2={y} className="pt-grid" />
                <text x={W - lab + 7} y={y + 3.5} className="pt-ax">
                  {hrs(v)}
                </text>
              </g>
            );
          })}
          <line x1={0} x2={W - lab + 2} y1={y0 + 0.5} y2={y0 + 0.5} className="pt-base" />
          {/* keyed on the range so stepping replays the rise; labels stay outside so they never squash */}
          <g key={`${mode}${r.label}`} className="pt-rise" style={{ transformOrigin: `0 ${y0}px` }}>
            {E.map((e, i) => {
              const x = i * (bw + gap);
              const t = totalsBy[i];
              let y = y0;
              const h = (ch * t) / max;
              return (
                <g key={i}>
                  {e.pcOnly ? (
                    <rect x={x} y={y0 - pcH(e.pcOnly)} width={bw} height={pcH(e.pcOnly)} rx={rx} className="pt-pc-bar" />
                  ) : e.future || !t ? (
                    <rect x={x} y={y0 - 3} width={bw} height={3} rx={1.5} className="pt-empty-bar" />
                  ) : (
                    <>
                      <clipPath id={`pt-c${i}`}>
                        <rect x={x} y={y0 - h} width={bw} height={h + rx} rx={rx} />
                      </clipPath>
                      <g clipPath={`url(#pt-c${i})`}>
                        {order
                          .filter((g) => e.parts[g])
                          .map((g) => {
                            const sh = (ch * e.parts[g]) / max;
                            y -= sh;
                            // a 2px gap in the surface colour between stacked games
                            const cut = sh > 4 ? 2 : 0;
                            return (
                              <rect
                                key={g}
                                x={x}
                                y={y + cut}
                                width={bw}
                                height={Math.max(sh - cut, 0.75)}
                                fill={m.games.get(g)?.color}
                                opacity={focus && focus !== g ? 0.14 : 1}
                                className="pt-seg"
                              />
                            );
                          })}
                      </g>
                    </>
                  )}
                  {e.clips > 0 && !e.future && (
                    <circle
                      cx={x + bw / 2}
                      cy={y0 - Math.max(h, pcH(e.pcOnly ?? 0)) - 7}
                      r={1.6 + Math.sqrt(e.clips / clipMax) * 2.4}
                      className="pt-clipdot"
                    />
                  )}
                </g>
              );
            })}
          </g>
          {E.map((e, i) => {
            const x = i * (bw + gap);
            const t = totalsBy[i];
            const h = (ch * t) / max;
            return (
              <g key={i}>
                {/* seven bars have room to say their total, longer ranges keep it in the tooltip */}
                {n <= 7 && t > 0 && !e.future && (
                  <text x={x + bw / 2} y={y0 - h - (e.clips ? 17 : 7)} textAnchor="middle" className="pt-bar-total">
                    {fmt(t)}
                  </text>
                )}
                {e.label && (
                  <text x={x + bw / 2} y={H - 5} textAnchor="middle" className={`pt-ax${e.today ? " today" : ""}`}>
                    {e.label}
                  </text>
                )}
                <rect
                  x={x - gap / 2}
                  y={0}
                  width={bw + gap}
                  height={y0}
                  fill="transparent"
                  className={e.go ? "pt-hit link" : "pt-hit"}
                  onMouseMove={(ev) => {
                    const b = ref.current!.getBoundingClientRect();
                    setTip({ x: ev.clientX - b.left, y: ev.clientY - b.top, slot: e });
                  }}
                  onClick={() => {
                    if (!e.go) return;
                    setTip(null);
                    onGo(e.go.mode, e.go.off);
                  }}
                />
              </g>
            );
          })}
          {avg > 0 && (
            <g pointerEvents="none">
              <line x1={0} x2={W - lab + 2} y1={y0 - (ch * avg) / max} y2={y0 - (ch * avg) / max} className="pt-avg" />
              <text x={W - lab + 7} y={y0 - (ch * avg) / max + 3.5} className="pt-ax pt-avg-label">
                avg
              </text>
            </g>
          )}
        </svg>
      )}
      {tip && (
        <Tip x={tip.x} y={tip.y} host={ref}>
          <b>{tip.slot.full}</b>
          {tip.slot.pcOnly != null ? (
            <>
              <div className="pt-tip-row">
                PC on<span>{fmt(tip.slot.pcOnly)}</span>
              </div>
              <div className="pt-tip-hint">{noGames(m, r).replace(/\.$/, "")}</div>
            </>
          ) : sum(Object.values(tip.slot.parts)) ? (
            <>
              <GameRows m={m} parts={tip.slot.parts} />
              <div className="pt-tip-row pt-tip-total">
                Total<span>{fmt(sum(Object.values(tip.slot.parts)))}</span>
              </div>
            </>
          ) : (
            <div className="pt-tip-row">{tip.slot.future ? "Not yet" : "No games"}</div>
          )}
          {tip.slot.clips ? (
            <div className="pt-tip-row">
              Clips<span>{tip.slot.clips}</span>
            </div>
          ) : null}
          {avg > 0 && !tip.slot.future ? <div className="pt-tip-hint">avg {fmt(avg)} {per}</div> : null}
          {tip.slot.go ? <div className="pt-tip-hint">Click to open</div> : null}
        </Tip>
      )}
    </div>
  );
}

/** one day from 06:00 to 06:00: pc on, games, clips and who was in the call */
export function Timeline({ m, date, focus, onGame, onHover }: { m: Model; date: Date; focus: string | null; onGame: (g: string) => void; onHover: (g: string | null) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const W = useWidth(ref);
  const [tip, setTip] = useState<{ x: number; y: number; body: ReactNode } | null>(null);
  const d = dayAt(m, date);
  const isToday = date.getTime() === m.today.getTime();
  const pct = (min: number) => `${(Math.max(0, Math.min(1440, min)) / 1440) * 100}%`;
  const wid = (s: number, e: number) => `${((Math.min(1440, e) - Math.max(0, s)) / 1440) * 100}%`;
  const move = (ev: React.MouseEvent, body: ReactNode) => {
    const b = ref.current!.getBoundingClientRect();
    setTip({ x: ev.clientX - b.left, y: ev.clientY - b.top, body });
  };
  const pcOnly = pcOnlyDay(m, date);
  const hasCalls = d.calls.some((c) => c.who.some((id) => id !== m.me));
  return (
    <div className="pt-tl" ref={ref} onMouseLeave={() => setTip(null)}>
      <div className="pt-tl-grid">
        {Array.from({ length: 9 }, (_, i) => (
          <i key={i} style={{ left: pct(i * 180) }}>
            <span>{clock(i * 180)}</span>
          </i>
        ))}
      </div>
      <div className="pt-tl-lane pt-tl-pc">
        <label>PC</label>
        <div className="pt-tl-track">
          {d.pc.map(([s, e], i) => (
            <b key={i} style={{ left: pct(s), width: wid(s, e) }} onMouseMove={(ev) => move(ev, <><b>PC on</b><div className="pt-tip-row">{clock(s)} to {clock(e)}<span>{fmt(e - s)}</span></div></>)} />
          ))}
        </div>
      </div>
      <div className="pt-tl-lane pt-tl-games">
        <label>Games</label>
        <div className="pt-tl-track">
          {pcOnly ? (
            <div className="pt-tl-note">
              {m.gamesFirst ? `Games are on record from ${MON[m.gamesFirst.getMonth()]} ${m.gamesFirst.getDate()}` : "No games on record"}
            </div>
          ) : !d.games.length ? (
            <div className="pt-tl-note">{isToday ? "No games yet today" : "No games this day"}</div>
          ) : null}
          {d.games.map((s, i) => {
            const info = m.games.get(s.g);
            const px = ((s.e - s.s) / 1440) * W;
            const n = d.clips.filter((c) => c.g === s.g && c.t >= s.s && c.t <= s.e).length;
            return (
              <button
                key={i}
                type="button"
                className={`pt-tl-seg${focus && focus !== s.g ? " dim" : ""}${s.live ? " live" : ""}`}
                style={{ left: pct(s.s), width: wid(s.s, s.e), ["--c" as string]: info?.color }}
                onMouseEnter={() => onHover(s.g)}
                onMouseLeave={() => onHover(null)}
                onMouseMove={(ev) =>
                  move(
                    ev,
                    <>
                      <b>{info?.name}</b>
                      <div className="pt-tip-row">
                        {clock(s.s)} to {s.live ? "now" : clock(s.e)}
                        <span>{fmt(s.e - s.s)}</span>
                      </div>
                      {n ? (
                        <div className="pt-tip-row">
                          Clips<span>{n}</span>
                        </div>
                      ) : null}
                      {s.away >= 5 ? (
                        <div className="pt-tip-row">
                          Tabbed out<span>{fmt(s.away)}</span>
                        </div>
                      ) : null}
                    </>,
                  )
                }
                onClick={() => onGame(s.g)}
              >
                {px > 34 && <GameIcon g={info} size={20} radius={6} />}
                {px > 110 && <span>{info?.name}</span>}
              </button>
            );
          })}
          {d.clips.map((c, i) => (
            <i
              key={i}
              className="pt-tl-clip"
              style={{ left: pct(c.t), background: c.g ? m.games.get(c.g)?.color : "#fff" }}
              onMouseMove={(ev) => move(ev, <><b>Clip at {clock(c.t)}</b>{c.g ? <div className="pt-tip-row">{m.games.get(c.g)?.name}</div> : null}</>)}
            />
          ))}
        </div>
      </div>
      {hasCalls && (
        <div className="pt-tl-lane pt-tl-calls">
          <label>Call</label>
          <div className="pt-tl-track">
            {d.calls.map((c, i) => {
              const others = c.who.filter((id) => id !== m.me);
              const px = ((c.e - c.s) / 1440) * W;
              return (
                <div
                  key={i}
                  className="pt-tl-call"
                  style={{ left: pct(c.s), width: wid(c.s, c.e) }}
                  onMouseMove={(ev) =>
                    move(
                      ev,
                      <>
                        <b>{c.ch ? `In ${c.ch}` : "In a call"}</b>
                        <div className="pt-tip-row">
                          {clock(c.s)} to {c.live ? "now" : clock(c.e)}
                          <span>{fmt(c.e - c.s)}</span>
                        </div>
                        {others.map((id) => (
                          <div key={id} className="pt-tip-row">
                            <Avatar p={m.people.get(id)} size={14} />
                            <span className="pt-tip-name">{m.people.get(id)?.name}</span>
                          </div>
                        ))}
                      </>,
                    )
                  }
                >
                  {px > 30 && <Faces m={m} ids={others} size={16} max={Math.max(1, Math.floor((px - 8) / 13))} />}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {isToday && (
        <div className="pt-tl-now" style={{ left: `calc(var(--tl-lab) + (100% - var(--tl-lab)) * ${Math.min(1, m.nowMin / 1440)})` }} />
      )}
      {tip && (
        <Tip x={tip.x} y={tip.y} host={ref}>
          {tip.body}
        </Tip>
      )}
    </div>
  );
}

const ROWS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ROWS_LONG = ["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];

/** weekday by hour, how the range usually goes */
export function Rhythm({ grid, color, days }: { grid: number[][]; color: string; days: number[] }) {
  const [tip, setTip] = useState<{ r: number; h: number } | null>(null);
  const max = Math.max(1, ...grid.flat());
  let peak = { r: 0, h: 0, v: 0 };
  grid.forEach((row, r) => row.forEach((v, h) => v > peak.v && (peak = { r, h, v })));
  return (
    <div className="pt-rhythm" onMouseLeave={() => setTip(null)}>
      <div className="pt-rhythm-cols">
        <span />
        {Array.from({ length: 24 }, (_, h) => (
          <span key={h}>{h % 3 === 0 ? clock(h * 60).slice(0, 2) : ""}</span>
        ))}
      </div>
      {grid.map((row, r) => (
        <div key={r} className="pt-rhythm-row">
          <span>{ROWS[r]}</span>
          {row.map((v, h) => (
            <i
              key={h}
              className={tip && tip.r === r && tip.h === h ? "on" : ""}
              onMouseEnter={() => setTip({ r, h })}
              style={{ background: v ? `color-mix(in srgb, ${color} ${Math.round(14 + 86 * Math.sqrt(v / max))}%, transparent)` : undefined }}
            />
          ))}
        </div>
      ))}
      <div className="pt-rhythm-foot">
        {tip ? (
          <>
            {ROWS_LONG[tip.r]} {clock(tip.h * 60)} to {clock(tip.h * 60 + 60)}
            <b>{days[tip.r] ? `${fmt(grid[tip.r][tip.h] / days[tip.r])} on average` : "no days"}</b>
          </>
        ) : peak.v ? (
          <>
            Busiest hour
            <b>
              {ROWS_LONG[peak.r]} around {clock(peak.h * 60)}
            </b>
          </>
        ) : (
          "Nothing played yet"
        )}
      </div>
    </div>
  );
}

/** hours played against clips saved, a dot per game; the line is your usual clip rate */
export function Scatter({
  m,
  stats,
  focus,
  onHover,
  onGame,
}: {
  m: Model;
  stats: GameStat[];
  focus: string | null;
  onHover: (g: string | null) => void;
  onGame: (g: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const W = useWidth(ref);
  const H = 268;
  const L = 34;
  const B = 24;
  const T = 14;
  const R = 18;
  const list = stats.filter((s) => s.minutes >= 5 || s.clips > 0).slice(0, 24);
  const hMax = Math.max(1, ...list.map((s) => s.minutes / 60));
  const cMax = Math.max(4, ...list.map((s) => s.clips));
  const played = sum(list.map((s) => s.minutes)) / 60;
  const rate = played > 0 ? sum(list.map((s) => s.clips)) / played : 0;
  // square roots on both axes keep a constant clip rate a straight line through zero
  const xs = (h: number) => L + (W - L - R) * Math.sqrt(h / hMax);
  const ys = (c: number) => T + (H - T - B) * (1 - Math.sqrt(c / cMax));
  const sMax = Math.max(1, ...list.map((s) => s.sessions));
  const ticks = (mx: number) => [mx / 4, mx].map((v) => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10));
  let lineEnd: [number, number] | null = null;
  if (rate > 0 && W > 0) {
    const h = Math.min(hMax, cMax / rate);
    lineEnd = [xs(h), ys(h * rate)];
  }
  if (!list.length) return <div className="pt-none">No games in this range.</div>;
  return (
    <>
    <div className="pt-scatter" ref={ref} style={{ height: H }}>
      {W > 0 && (
        <>
          <svg width={W} height={H}>
            {ticks(hMax).map((v) => (
              <g key={`x${v}`}>
                <line x1={xs(v)} x2={xs(v)} y1={T} y2={H - B} className="pt-grid" />
                <text x={xs(v)} y={H - 7} textAnchor="middle" className="pt-ax">
                  {v}h
                </text>
              </g>
            ))}
            {ticks(cMax).map((v) => (
              <g key={`y${v}`}>
                <line x1={L} x2={W - R} y1={ys(v)} y2={ys(v)} className="pt-grid" />
                <text x={L - 6} y={ys(v) + 3.5} textAnchor="end" className="pt-ax">
                  {Math.round(v)}
                </text>
              </g>
            ))}
            <line x1={L} x2={W - R} y1={H - B + 0.5} y2={H - B + 0.5} className="pt-base" />
            <line x1={L - 0.5} x2={L - 0.5} y1={T} y2={H - B} className="pt-base" />
            {lineEnd && <line x1={L} y1={H - B} x2={lineEnd[0]} y2={lineEnd[1]} className="pt-rate-line" />}
          </svg>
          {list.map((s) => {
            const info = m.games.get(s.g);
            const size = 22 + 14 * Math.sqrt(s.sessions / sMax);
            const exp = s.minutes / 60 * rate;
            const vs = exp > 0 ? s.clips / exp : 0;
            return (
              <button
                key={s.g}
                type="button"
                className={`pt-dot${focus && focus !== s.g ? " dim" : ""}${focus === s.g ? " on" : ""}${xs(s.minutes / 60) > W * 0.66 ? " flip" : ""}`}
                style={{ left: xs(s.minutes / 60), top: ys(s.clips), width: size, height: size, ["--c" as string]: info?.color }}
                onMouseEnter={() => onHover(s.g)}
                onMouseLeave={() => onHover(null)}
                onClick={() => onGame(s.g)}
              >
                <GameIcon g={info} size={size - 6} radius={99} />
                <span className="pt-dot-tip">
                  <b>{info?.name}</b>
                  {fmt(s.minutes)} played, {s.clips} clip{s.clips === 1 ? "" : "s"}
                  {s.clips && s.minutes ? <em>one every {fmt(s.minutes / s.clips)}</em> : null}
                  {rate > 0 && s.minutes >= 30 ? (
                    <em>{vs >= 1.15 ? `${vs.toFixed(1)}x your usual rate` : vs <= 0.85 ? `${vs < 0.1 ? "far" : Math.round((1 - vs) * 100) + "%"} below your usual rate` : "about your usual rate"}</em>
                  ) : null}
                </span>
              </button>
            );
          })}
        </>
      )}
    </div>
    <div className="pt-scatter-key">
      <span>
        <i className="line" />
        your usual clip rate{rate > 0 ? `, one every ${fmt(60 / rate)}` : ""}
      </span>
      <span>above it, more clips than usual for the time</span>
      <span className="pt-scatter-axes">across hours played, up clips, size sessions</span>
    </div>
    </>
  );
}

/** a square a day, coloured by the game played most that day, darker for less time */
export function Calendar({ m, r, onDay }: { m: Model; r: Range; onDay: (d: Date) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const W = useWidth(ref);
  const [tip, setTip] = useState<{ x: number; y: number; d: Date } | null>(null);
  const first = r.dates[0];
  const last = r.dates[r.dates.length - 1];
  const start = addDays(first, -((first.getDay() + 6) % 7));
  const weeks = Math.ceil((daysBetween(last, start) + 1) / 7);
  const cells = useMemo(() => {
    const out: { d: Date; v: number; g: string | null; future: boolean; outside: boolean }[] = [];
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(start, i);
      const T = gameMinutes(dayAt(m, d));
      const top = sortByTime(T)[0] ?? null;
      out.push({ d, v: sum(Object.values(T)), g: top, future: d.getTime() > m.today.getTime(), outside: d < first || d > last });
    }
    return out;
  }, [m, weeks, start.getTime(), first.getTime(), last.getTime()]);
  const vals = cells.filter((c) => c.v > 0).map((c) => c.v).sort((a, b) => a - b);
  // the 95th percentile tops the scale so one marathon day doesn't wash the rest out
  const cap = vals.length ? vals[Math.floor(vals.length * 0.95)] || vals[vals.length - 1] : 1;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [weeks]);
  const months: { col: number; label: string }[] = [];
  let shown = -1;
  for (let w = 0; w < weeks; w++) {
    // the first column starts on the monday before the range, it is named after the range
    const d = w === 0 ? first : addDays(start, w * 7);
    if (d.getMonth() === shown) continue;
    shown = d.getMonth();
    months.push({ col: w, label: d.getMonth() === 0 || w === 0 ? `${MON[d.getMonth()]} ${d.getFullYear()}` : MON[d.getMonth()] });
  }
  // a range that starts late in a month has its first label a column or two before the next
  if (months.length > 1 && months[1].col - months[0].col < 3) months.shift();
  const t = tip ? dayAt(m, tip.d) : null;
  return (
    <div className="pt-cal-wrap" onMouseLeave={() => setTip(null)}>
      {/* a year fills the panel, all time beyond that scrolls */}
      <div className="pt-cal" ref={ref} style={{ ["--cal-cell" as string]: `${Math.max(11, Math.min(24, Math.floor((W - 3 * (weeks - 1)) / weeks)))}px` }}>
        <div className="pt-cal-months" style={{ gridTemplateColumns: `repeat(${weeks}, var(--cal-cell))` }}>
          {months.map((x) => (
            <span key={x.col} style={{ gridColumn: x.col + 1, gridRow: 1 }}>
              {x.label}
            </span>
          ))}
        </div>
        <div className="pt-cal-grid" style={{ gridTemplateColumns: `repeat(${weeks}, var(--cal-cell))` }}>
          {cells.map((c) => {
            const color = c.g ? m.games.get(c.g)?.color : undefined;
            const k = c.v ? 22 + 78 * Math.min(1, Math.sqrt(c.v / cap)) : 0;
            return (
              <i
                key={keyOf(c.d)}
                className={`${c.outside || c.future ? "out" : ""}${c.d.getTime() === m.today.getTime() ? " today" : ""}`}
                style={c.v && !c.outside ? { background: `color-mix(in srgb, ${color} ${Math.round(k)}%, transparent)` } : undefined}
                onMouseEnter={(ev) => {
                  const b = (ev.currentTarget.closest(".pt-cal-wrap") as HTMLElement).getBoundingClientRect();
                  const cb = ev.currentTarget.getBoundingClientRect();
                  setTip({ x: cb.left - b.left, y: cb.top - b.top, d: c.d });
                }}
                onClick={() => !c.future && !c.outside && onDay(c.d)}
              />
            );
          })}
        </div>
      </div>
      {tip && t && (
        <Tip x={tip.x} y={tip.y} host={ref}>
          <b>{dstr(tip.d)}</b>
          {sum(Object.values(gameMinutes(t))) ? <GameRows m={m} parts={gameMinutes(t)} /> : <div className="pt-tip-row">No games</div>}
          {t.clips.length ? (
            <div className="pt-tip-row">
              Clips<span>{t.clips.length}</span>
            </div>
          ) : null}
        </Tip>
      )}
    </div>
  );
}
