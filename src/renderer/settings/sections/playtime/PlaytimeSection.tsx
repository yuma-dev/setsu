import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Hourglass, Moon, Pause } from "lucide-react";
import Toggle from "../../../ui/Toggle";
import { useToast } from "../../../ui/Toast";
import { useSettings } from "../../SettingsContext";
import { useAppNav } from "../../../shell/appNav";
import { gameIconSrc, getGameOfClip, listIconUrl, useGamesVersion, useLibraryGames } from "../../../library/games";
import { clipdipBridge, usePoll } from "../clipdip/ClipdipContext";
import type { UseClips } from "../../../library/useClips";
import type { PlaytimeData } from "../../../../types/clips";
import {
  addDays,
  build,
  clock,
  dayAt,
  dstr,
  fmt,
  highlights,
  hourProfile,
  LATE,
  gamesFrom,
  median,
  noGames,
  playedOn,
  rangeOf,
  recentDays,
  slots,
  sortByTime,
  sum,
  totals,
  type GameInfo,
  type Highlight,
  type Mode,
  type Model,
  type Range,
  type Slot,
} from "./model";
import "./playtime.css";

const POLL_MS = 60_000;
const DAY_MS = 86_400_000;

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

/** art when the game has some, the exe icon clipdip saved for it otherwise, else its initial */
function GameIcon({ g, size = 30, radius = 8 }: { g: GameInfo | undefined; size?: number; radius?: number }) {
  const lib = useLibraryGames();
  const [broken, setBroken] = useState(false);
  if (!g) return null;
  const libGame = lib.find((x) => x.id === g.id);
  const src = !broken ? (listIconUrl(g.icon) ?? (libGame ? gameIconSrc(libGame) : null)) : null;
  const style = { width: size, height: size, borderRadius: radius };
  if (src) return <img className="pt-icon" src={src} alt="" style={style} onError={() => setBroken(true)} />;
  return (
    <span className="pt-icon pt-icon-letter" style={{ ...style, color: g.color, fontSize: size * 0.4 }}>
      {g.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

const big = (m: number): ReactNode => {
  m = Math.round(m);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h ? (
    <>
      {h}
      <small>h</small>
      {mm}
      <small>m</small>
    </>
  ) : (
    <>
      {mm}
      <small>m</small>
    </>
  );
};

const daysBetween = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / DAY_MS);

export default function PlaytimeSection({ lib }: { lib: UseClips }) {
  const toast = useToast();
  const nav = useAppNav();
  const { settings, set } = useSettings();
  const gamesVersion = useGamesVersion();
  const [data, setData] = useState<PlaytimeData | null>(null);
  const [hues, setHues] = useState<Record<string, { h: number; s: number } | null>>({});
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [recorderRunning, setRecorderRunning] = useState<boolean | null>(null);
  const [mode, setMode] = useState<Mode>("week");
  const [off, setOff] = useState(0);
  const [hover, setHover] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState(Date.now());

  const hidden = useMemo(() => new Set<string>((settings.playtimeHidden as string[] | undefined) ?? []), [settings.playtimeHidden]);

  const load = useCallback(() => {
    void window.clips.getPlaytime().then((d) => {
      setData(d);
      setNow(Date.now());
    });
  }, []);
  usePoll(load, POLL_MS, true);

  useEffect(() => {
    const b = clipdipBridge();
    void b
      .getConfig()
      .then(({ config }) => setEnabled(config?.playtime?.enabled !== false))
      .catch(() => setEnabled(true));
    void b
      .getStatus()
      .then((s) => setRecorderRunning(s.running))
      .catch(() => setRecorderRunning(null));
  }, []);

  // icon hues, asked for the small list size; main caches them so this is one fetch per game ever
  const iconKey = useMemo(() => [...new Set((data?.games ?? []).map((g) => g.icon).filter(Boolean) as string[])].sort().join("\n"), [data]);
  useEffect(() => {
    if (!iconKey) return;
    const icons = iconKey.split("\n");
    const small = icons.map((u) => listIconUrl(u) ?? u);
    void window.clips.playtimeIconHues(small).then((res) => {
      const out: Record<string, { h: number; s: number } | null> = {};
      icons.forEach((u, i) => (out[u] = res[small[i]] ?? null));
      setHues(out);
    });
  }, [iconKey]);

  const clips = useMemo(() => {
    const byClip = getGameOfClip();
    return lib.clips.map((c) => ({
      createdAt: c.createdAt,
      game: byClip.get(c.originalName) ?? null,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lib.clips, gamesVersion]);

  const model = useMemo(() => (data ? build(data, clips, hidden, hues, now) : null), [data, clips, hidden, hues, now]);
  const allGames = useMemo(() => {
    if (!data) return [] as GameInfo[];
    const full = build(data, [], new Set(), hues, now);
    return [...full.games.values()];
  }, [data, hues, now]);

  const focus = open ?? hover;
  const openGame = (g: string | undefined) => {
    if (!g) return;
    setOpen((cur) => (cur === g ? null : g));
  };
  const goDay = (d: Date) => {
    if (!model) return;
    setMode("day");
    setOff(daysBetween(model.today, d));
  };

  const setTracking = (on: boolean) => {
    setEnabled(on);
    clipdipBridge()
      .setConfig({ playtime: { enabled: on } })
      .catch(() => toast.show("Could not save the recorder setting", "error"));
  };
  const setHidden = (id: string, hide: boolean) => {
    const next = new Set(hidden);
    if (hide) next.add(id);
    else next.delete(id);
    if (hide && open === id) setOpen(null);
    void set("playtimeHidden", [...next]);
  };
  const deleteAll = async () => {
    await window.clips.deletePlaytime();
    setOpen(null);
    setMode("week");
    setOff(0);
    load();
    toast.show("Playtime history deleted");
  };

  const tracking = (
    <Tracking
      enabled={enabled}
      onEnabled={setTracking}
      games={allGames}
      hidden={hidden}
      onHidden={setHidden}
      onDelete={deleteAll}
      hasData={!!data && (data.games.length > 0 || data.pc.length > 0)}
      since={model?.first ?? null}
      gamesSince={model?.gamesFirst ?? null}
    />
  );

  if (!model) return <section className="set-group span-2 pt-loading" />;

  const banner =
    enabled === false ? (
      <div className="pt-banner span-2">
        <Pause size={14} />
        Playtime is paused. Nothing new gets recorded, what is here stays.
      </div>
    ) : recorderRunning === false ? (
      <div className="pt-banner span-2">
        <Pause size={14} />
        Setsu Recorder is not running, so nothing new gets recorded right now.
      </div>
    ) : null;

  if (!model.first) {
    return (
      <>
        {banner}
        <section className="set-group span-2 pt-empty">
          <span className="pt-empty-icon">
            <Hourglass size={22} />
          </span>
          <b>Nothing here yet</b>
          <p>Play something while Setsu Recorder runs and it shows up here.</p>
        </section>
        <div className="span-2">{tracking}</div>
      </>
    );
  }

  const r = rangeOf(model, mode, off);
  return (
    <>
      {banner}
      <Hero
        m={model}
        mode={mode}
        r={r}
        focus={focus}
        onMode={(md) => {
          setMode(md);
          setOff(0);
        }}
        onStep={(d) => setOff((o) => Math.max(0, o + d))}
        onHover={(g) => setHover(g)}
        onGame={openGame}
        onDay={goDay}
      />
      {!r.tracked.length && r.pcDays.length ? (
        // pc time from before game history: the hero says so, three cards repeating it is noise
        <div className="span-2">{tracking}</div>
      ) : (
        <>
          <div className="set-col">
            <Highlights m={model} mode={mode} r={r} onGame={openGame} />
            <Sessions m={model} mode={mode} r={r} onDay={goDay} />
          </div>
          <div className="set-col">
            <MostPlayed
              m={model}
              r={r}
              open={open}
              focus={focus}
              showAll={showAll}
              onShowAll={() => setShowAll((v) => !v)}
              onGame={openGame}
              onClips={(g) => nav.openGame(g)}
              onHide={(g) => {
                setHidden(g, true);
                toast.show(`${model.games.get(g)?.name ?? "That game"} is hidden, bring it back under Tracking`);
              }}
            />
            {tracking}
          </div>
        </>
      )}
    </>
  );
}

function Hero({
  m,
  mode,
  r,
  focus,
  onMode,
  onStep,
  onHover,
  onGame,
  onDay,
}: {
  m: Model;
  mode: Mode;
  r: Range;
  focus: string | null;
  onMode: (m: Mode) => void;
  onStep: (d: number) => void;
  onHover: (g: string | null) => void;
  onGame: (g: string) => void;
  onDay: (d: Date) => void;
}) {
  const T = totals(m, r.tracked);
  const O = sortByTime(T);
  const A = sum(Object.values(T));
  const n = Math.max(1, r.tracked.length);
  const prevAvg = r.prev ? sum(Object.values(totals(m, r.prev))) / r.prev.length : null;
  const avg = A / n;
  let kicker: string;
  let value: ReactNode;
  let delta: ReactNode = null;
  if (mode === "day") {
    kicker = r.label === "Today" ? "Today so far" : "Played";
    value = big(A);
    if (prevAvg != null) {
      delta = (
        <>
          <b>{fmt(Math.abs(A - prevAvg))}</b> {A >= prevAvg ? "more" : "less"} than a usual day
        </>
      );
    }
  } else {
    kicker = "Daily average";
    value = big(avg);
    if (prevAvg) {
      const p = Math.round((avg / prevAvg - 1) * 100);
      delta = (
        <>
          <b>{Math.abs(p)}%</b> {p >= 0 ? "more" : "less"} than {r.prevName}
        </>
      );
    } else delta = gamesFrom(m, r) ?? "The first stretch on record";
  }
  const live = r.tracked.flatMap((d) => dayAt(m, d).games).find((s) => s.live);
  const pcOf = (dates: Date[]) => sum(dates.map((d) => sum(dayAt(m, d).pc.map(([s, e]) => e - s))));
  const pc = pcOf(r.pcDays);
  // the share in games only over days that have game history
  const pcGames = pcOf(r.tracked);
  if (!r.tracked.length && r.pcDays.length) {
    // before game history there is only pc time, that becomes the number
    kicker = mode === "day" ? "PC on" : "PC on, daily average";
    value = big(mode === "day" ? pc : pc / r.pcDays.length);
    delta = noGames(m, r).replace(/\.$/, "");
  }

  // the glow sits under the ribbon, each game's light above its own stretch
  let acc = 0;
  const glow = O.map((g) => {
    const mid = ((acc + T[g] / 2) / (A || 1)) * 100;
    acc += T[g];
    return `radial-gradient(${10 + (T[g] / A) * 36}% 60% at ${mid}% 45%, ${m.games.get(g)?.color}, transparent 72%)`;
  }).join(",");

  return (
    <section className="set-group span-2 pt-hero">
      {A > 0 && <div className="pt-glow" style={{ background: glow }} />}
      <div className="pt-top">
        <div className="pt-nav">
          <button type="button" className={r.canPrev ? "" : "off"} onClick={() => onStep(1)} aria-label="Earlier">
            <ChevronLeft size={13} />
          </button>
          <span>{r.label}</span>
          <button type="button" className={r.canNext ? "" : "off"} onClick={() => onStep(-1)} aria-label="Later">
            <ChevronRight size={13} />
          </button>
        </div>
        <div className="pt-tabs">
          {(["day", "week", "month"] as Mode[]).map((md) => (
            <button key={md} type="button" className={mode === md ? "on" : ""} onClick={() => onMode(md)}>
              {md[0].toUpperCase() + md.slice(1)}
            </button>
          ))}
        </div>
      </div>
      <div className="pt-num">
        <div>
          <div className="pt-kicker">{kicker}</div>
          <div className="pt-big">{value}</div>
          <div className="pt-delta">{delta}</div>
        </div>
        {live && (
          <button
            type="button"
            className="pt-live"
            style={{
              color: m.games.get(live.g)?.color,
              background: `color-mix(in srgb, ${m.games.get(live.g)?.color} 13%, transparent)`,
            }}
            onClick={() => onGame(live.g)}
          >
            <GameIcon g={m.games.get(live.g)} size={18} radius={99} />
            <i style={{ background: m.games.get(live.g)?.color }} />
            {m.games.get(live.g)?.name}, {fmt(live.e - live.s)}
          </button>
        )}
      </div>
      <Chart m={m} mode={mode} r={r} order={O} focus={focus} onDay={onDay} />
      {A > 0 && (
        <>
          <div className="pt-ribbon">
            {O.map((g) => (
              <i
                key={g}
                style={{
                  flex: T[g],
                  background: m.games.get(g)?.color,
                  opacity: focus && focus !== g ? 0.2 : 1,
                }}
                onMouseEnter={() => onHover(g)}
                onMouseLeave={() => onHover(null)}
                onClick={() => onGame(g)}
              />
            ))}
          </div>
          <div className="pt-ribbon-labels">
            {O.map((g, i) => (
              <div key={g} style={{ flex: T[g] }} onMouseEnter={() => onHover(g)} onMouseLeave={() => onHover(null)} onClick={() => onGame(g)}>
                {i < 3 && T[g] / A > 0.12 && (
                  <>
                    <GameIcon g={m.games.get(g)} size={20} radius={6} />
                    <div className="pt-rl-text">
                      {m.games.get(g)?.name}
                      <small>{fmt(T[g])}</small>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      <div className="pt-pc">
        {pc ? (
          <>
            <span>
              PC on <b>{fmt(pc)}</b>
            </span>
            {/* part of the range is pc only, a share against all of it would be wrong */}
            {pcGames > 0 && !gamesFrom(m, r) && (
              <span>
                <b>{Math.round((A / pcGames) * 100)}%</b> of it in games
              </span>
            )}
          </>
        ) : (
          <span>No time on record {r.unit}</span>
        )}
      </div>
    </section>
  );
}

function Chart({ m, mode, r, order, focus, onDay }: { m: Model; mode: Mode; r: Range; order: string[]; focus: string | null; onDay: (d: Date) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const W = useWidth(ref);
  const [tip, setTip] = useState<{ x: number; y: number; slot: Slot } | null>(null);
  const E = slots(m, mode, r);
  const H = 160;
  const top = 6;
  const bot = 20;
  const ch = H - top - bot;
  const lab = 28;
  const totalsBy = E.map((e) => sum(Object.values(e.parts)));
  const heights = E.map((e, i) => Math.max(totalsBy[i], e.pcOnly ?? 0));
  // an hour holds at most an hour of play
  const max = mode === "day" ? 60 : Math.ceil(Math.max(...heights, 120) / 120) * 120;
  // wide windows spread the bars out instead of fattening them
  const maxBw = mode === "week" ? 64 : mode === "month" ? 22 : 30;
  const minGap = mode === "week" ? 16 : 3;
  const bw = Math.max(1, Math.min(maxBw, (W - lab - minGap * (E.length - 1)) / E.length));
  const gap = E.length > 1 ? (W - lab - bw * E.length) / (E.length - 1) : 0;
  const rx = Math.min(4, bw / 3);
  const valid = E.filter((e) => !e.future && (mode === "day" || e.counted));
  const avg = mode !== "day" && valid.length ? sum(valid.map((e) => sum(Object.values(e.parts)))) / valid.length : 0;
  const isToday = mode === "day" && r.dates[0].getTime() === m.today.getTime();

  return (
    <div className="pt-chart" ref={ref} onMouseLeave={() => setTip(null)}>
      {W > 0 && (
        <svg width={W} height={H}>
          {[1, 2].map((k) => {
            const v = (max * k) / 2;
            const y = top + ch - (ch * v) / max;
            return (
              <g key={k}>
                <line x1={0} x2={W - lab + 2} y1={y} y2={y} className="pt-grid" />
                <text x={W - lab + 7} y={y + 3.5} className="pt-ax">
                  {mode === "day" ? `${v}m` : `${v / 60}h`}
                </text>
              </g>
            );
          })}
          <line x1={0} x2={W - lab + 2} y1={top + ch + 0.5} y2={top + ch + 0.5} className="pt-base" />
          {E.map((e, i) => {
            const x = i * (bw + gap);
            const t = totalsBy[i];
            let y = top + ch;
            return (
              <g key={i}>
                {e.pcOnly ? (
                  <rect x={x} y={top + ch - (ch * e.pcOnly) / max} width={bw} height={(ch * e.pcOnly) / max} rx={rx} className="pt-pc-bar" />
                ) : e.future || !t ? (
                  <rect x={x} y={top + ch - 3} width={bw} height={3} rx={1.5} className="pt-empty-bar" />
                ) : (
                  <>
                    <clipPath id={`pt-c${i}`}>
                      <rect x={x} y={top + ch - (ch * t) / max} width={bw} height={(ch * t) / max} rx={rx} />
                    </clipPath>
                    <g clipPath={`url(#pt-c${i})`}>
                      {order
                        .filter((g) => e.parts[g])
                        .map((g) => {
                          const h = (ch * e.parts[g]) / max;
                          y -= h;
                          const cut = h > 3 ? 1 : 0;
                          return (
                            <rect
                              key={g}
                              x={x}
                              y={y + cut}
                              width={bw}
                              height={Math.max(h - cut, 0.5)}
                              fill={m.games.get(g)?.color}
                              opacity={focus && focus !== g ? 0.13 : 1}
                              className="pt-seg"
                            />
                          );
                        })}
                    </g>
                  </>
                )}
                {e.label && (
                  <text x={x + bw / 2} y={H - 4} textAnchor="middle" className={`pt-ax${e.today ? " today" : ""}`}>
                    {e.label}
                  </text>
                )}
                <rect
                  x={x - gap / 2}
                  y={0}
                  width={bw + gap}
                  height={top + ch}
                  fill="transparent"
                  className={e.date && !e.future ? "pt-hit link" : "pt-hit"}
                  onMouseMove={(ev) => {
                    const b = ref.current!.getBoundingClientRect();
                    setTip({
                      x: ev.clientX - b.left,
                      y: ev.clientY - b.top,
                      slot: e,
                    });
                  }}
                  onClick={() => {
                    if (e.date && !e.future) {
                      setTip(null);
                      onDay(e.date);
                    }
                  }}
                />
              </g>
            );
          })}
          {avg > 0 && (
            <g pointerEvents="none">
              <line x1={0} x2={W - lab + 2} y1={top + ch - (ch * avg) / max} y2={top + ch - (ch * avg) / max} className="pt-avg" />
              <text x={W - lab + 7} y={top + ch - (ch * avg) / max + 3.5} className="pt-ax pt-avg-label">
                avg
              </text>
            </g>
          )}
          {isToday && (
            <g pointerEvents="none">
              <line x1={(m.nowMin / 60) * (bw + gap) - gap / 2} x2={(m.nowMin / 60) * (bw + gap) - gap / 2} y1={top} y2={top + ch} className="pt-now" />
              <circle cx={(m.nowMin / 60) * (bw + gap) - gap / 2} cy={top} r={2.5} className="pt-now-dot" />
            </g>
          )}
        </svg>
      )}
      {tip && (
        <div
          className="pt-tip"
          style={{
            left: tip.x > W - 190 ? tip.x - 196 : tip.x + 14,
            top: tip.y + 12,
          }}
        >
          <b>{tip.slot.full}</b>
          {tip.slot.pcOnly != null ? (
            <>
              <div className="pt-tip-row">
                PC on<span>{fmt(tip.slot.pcOnly)}</span>
              </div>
              <div className="pt-tip-hint">{noGames(m, r).replace(/\.$/, "")}</div>
            </>
          ) : sum(Object.values(tip.slot.parts)) ? (
            sortByTime(tip.slot.parts).map((g) => (
              <div key={g} className="pt-tip-row">
                <GameIcon g={m.games.get(g)} size={13} radius={4} />
                {m.games.get(g)?.name}
                <span>{fmt(tip.slot.parts[g])}</span>
              </div>
            ))
          ) : (
            <div className="pt-tip-row">{tip.slot.future ? "Not yet" : "No games"}</div>
          )}
          {tip.slot.date && !tip.slot.future && mode !== "day" ? <div className="pt-tip-hint">Click to see the day</div> : null}
        </div>
      )}
    </div>
  );
}

function Highlights({ m, mode, r, onGame }: { m: Model; mode: Mode; r: Range; onGame: (g: string) => void }) {
  const list = highlights(m, mode, r);
  return (
    <section className="set-group pt-group">
      <header className="set-group-head">
        <h3 className="set-group-title">Highlights</h3>
        <div className="set-group-aside pt-aside">{r.unit}</div>
      </header>
      {list.length ? (
        list.map((h, i) => {
          const color = h.g ? m.games.get(h.g)?.color : "#b49cff";
          return (
            <div key={i} className={`pt-hl${h.g ? " go" : ""}`} onClick={() => h.g && onGame(h.g)}>
              {h.g ? (
                <GameIcon g={m.games.get(h.g)} size={30} radius={9} />
              ) : (
                <span className="pt-hl-ic" style={{ color, background: "rgba(180, 156, 255, 0.14)" }}>
                  <Moon size={15} />
                </span>
              )}
              <div className="pt-hl-text">
                <div className="pt-hl-kicker" style={{ color }}>
                  {h.kicker}
                </div>
                <div className="pt-hl-line">{h.text}</div>
              </div>
              <div className="pt-hl-viz">
                <HighlightViz h={h} m={m} color={color ?? "#888"} />
              </div>
            </div>
          );
        })
      ) : (
        <div className="pt-none">{r.tracked.length ? `Nothing stood out ${r.unit}.` : noGames(m, r)}</div>
      )}
      <div className="pt-pad" />
    </section>
  );
}

function HighlightViz({ h, m, color }: { h: Highlight; m: Model; color: string }) {
  const d = h.data ?? {};
  if (h.kind === "change") {
    const cur = d.cur as number;
    const pr = d.pr as number;
    const mx = Math.max(cur, pr) || 1;
    return (
      <div className="pt-cmp">
        <i style={{ width: `${(cur / mx) * 100}%`, background: color }} />
        <span>{fmt(cur)} now</span>
        <i
          style={{
            width: `${(pr / mx) * 100}%`,
            background: "rgba(255,255,255,0.18)",
          }}
        />
        <span>{fmt(pr)} before</span>
      </div>
    );
  }
  if ((h.kind === "new" || h.kind === "back") && h.g) {
    const days = h.kind === "new" ? 14 : 28;
    const on = playedOn(m, h.g, d.end as Date, days);
    return (
      <>
        <div className="pt-strip">
          {on.map((p, i) => (
            <i key={i} style={{ background: p ? color : undefined }} />
          ))}
        </div>
        <div className="pt-axis">
          <span>{days === 14 ? "2 weeks" : "4 weeks"}</span>
          <span>{dstr(d.end as Date).slice(4)}</span>
        </div>
      </>
    );
  }
  if (h.kind === "late" && d.nights) {
    const nights = d.nights as Date[];
    return (
      <div className="pt-nights">
        {nights.slice(-14).map((n) => {
          const e = dayAt(m, n).games.reduce((x, s) => Math.max(x, s.e), -1);
          const t = e < 0 ? 0 : Math.max(0.06, Math.min(1, (e - 960) / 360));
          return (
            <div key={n.getTime()} title={`${dstr(n)}: ${e < 0 ? "no games" : `last game ended ${clock(e)}`}`}>
              <i style={{ height: `${t * 100}%` }} className={e >= LATE ? "late" : ""} />
            </div>
          );
        })}
      </div>
    );
  }
  if (h.kind === "clips") {
    const rates = d.rates as { g: string; r: number }[];
    return (
      <div className="pt-cmp pt-rates">
        {rates.map((x) => (
          <div key={x.g} className="pt-rate">
            <GameIcon g={m.games.get(x.g)} size={14} radius={4} />
            <i
              style={{
                width: `${(x.r / rates[0].r) * 100}%`,
                background: m.games.get(x.g)?.color,
              }}
            />
            <span>{x.r.toFixed(1)}/h</span>
          </div>
        ))}
      </div>
    );
  }
  return null;
}

function MostPlayed({
  m,
  r,
  open,
  focus,
  showAll,
  onShowAll,
  onGame,
  onClips,
  onHide,
}: {
  m: Model;
  r: Range;
  open: string | null;
  focus: string | null;
  showAll: boolean;
  onShowAll: () => void;
  onGame: (g: string) => void;
  onClips: (g: string) => void;
  onHide: (g: string) => void;
}) {
  const T = totals(m, r.tracked);
  const O = sortByTime(T);
  const shown = showAll ? O : O.slice(0, 5);
  const end = r.tracked[r.tracked.length - 1] ?? r.dates[0];
  return (
    <section className="set-group pt-group">
      <header className="set-group-head">
        <h3 className="set-group-title">Most played</h3>
        <div className="set-group-aside pt-aside">{r.unit}</div>
      </header>
      {O.length === 0 && <div className="pt-none">{noGames(m, r)}</div>}
      {shown.map((g) => {
        const info = m.games.get(g);
        const isOpen = open === g;
        return (
          <div key={g} className={`pt-game${isOpen ? " open" : ""}${focus && focus !== g ? " dim" : ""}`}>
            <div className="pt-game-row" onClick={() => onGame(g)}>
              <GameIcon g={info} />
              <div className="pt-game-mid">
                <div className="pt-game-name">
                  {info?.name}
                  <span>{fmt(T[g])}</span>
                </div>
                <div className="pt-track">
                  <i
                    style={{
                      width: `${(T[g] / T[O[0]]) * 100}%`,
                      background: info?.color,
                    }}
                  />
                </div>
              </div>
              <ChevronRight size={14} className="pt-chev" />
            </div>
            {isOpen && <GameDetail m={m} r={r} g={g} total={T[g]} end={end} onClips={onClips} onHide={onHide} />}
          </div>
        );
      })}
      {O.length > 5 ? (
        <button type="button" className="pt-more" onClick={onShowAll}>
          {showAll ? "Show fewer" : `Show all ${O.length} games`}
        </button>
      ) : (
        <div className="pt-pad" />
      )}
    </section>
  );
}

function GameDetail({
  m,
  r,
  g,
  total,
  end,
  onClips,
  onHide,
}: {
  m: Model;
  r: Range;
  g: string;
  total: number;
  end: Date;
  onClips: (g: string) => void;
  onHide: (g: string) => void;
}) {
  const info = m.games.get(g);
  const color = info?.color ?? "#888";
  const ses = r.tracked.flatMap((d) => dayAt(m, d).games.filter((s) => s.g === g));
  const clips = sum(r.tracked.map((d) => dayAt(m, d).clips.filter((c) => c.g === g).length));
  const longest = ses.reduce((a, b) => (b.e - b.s > a.e - a.s ? b : a), ses[0]);
  const hv = hourProfile(m, r.tracked, g);
  const hm = Math.max(...hv, 1);
  const recent = recentDays(m, g, end, 14);
  const rm = Math.max(...recent, 1);
  return (
    <div className="pt-detail">
      <div className="pt-stats">
        <div>
          <b>{ses.length}</b>
          <span>session{ses.length === 1 ? "" : "s"}</span>
        </div>
        <div>
          <b>{fmt(total / Math.max(1, ses.length))}</b>
          <span>average</span>
        </div>
        <div>
          <b>{longest ? fmt(longest.e - longest.s) : "-"}</b>
          <span>longest</span>
        </div>
        <div>
          <b>{clips}</b>
          <span>{clips ? `one every ${fmt(total / clips)}` : "clips"}</span>
        </div>
      </div>
      <div className="pt-sub">
        <span>When you play it</span>
        <span>peak {clock(hv.indexOf(Math.max(...hv)) * 60)}</span>
      </div>
      <div className="pt-hours">
        {hv.map((v, h) => (
          <i
            key={h}
            title={`${clock(h * 60)}: ${fmt(v)}`}
            style={{
              background: v ? `color-mix(in srgb, ${color} ${Math.round(15 + (85 * v) / hm)}%, transparent)` : undefined,
            }}
          />
        ))}
      </div>
      <div className="pt-axis">
        <span>06</span>
        <span>12</span>
        <span>18</span>
        <span>00</span>
        <span>06</span>
      </div>
      <div className="pt-sub">
        <span>Last 14 days</span>
        <span>{fmt(sum(recent))}</span>
      </div>
      <div className="pt-days">
        {recent.map((v, i) => (
          <i
            key={i}
            title={`${dstr(addDays(end, i - 13))}: ${v ? fmt(v) : "not played"}`}
            style={{
              height: `${v ? Math.max(8, (v / rm) * 100) : 6}%`,
              background: v ? color : undefined,
            }}
          />
        ))}
      </div>
      <div className="pt-actions">
        <button type="button" className="btn btn-ghost" onClick={() => onClips(g)}>
          Show {info?.name} clips
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => onHide(g)}>
          Hide from Playtime
        </button>
      </div>
    </div>
  );
}

function Sessions({ m, mode, r, onDay }: { m: Model; mode: Mode; r: Range; onDay: (d: Date) => void }) {
  if (mode === "day") {
    const d = dayAt(m, r.dates[0]);
    const list = [...d.games].reverse();
    return (
      <section className="set-group pt-group">
        <header className="set-group-head">
          <h3 className="set-group-title">Sessions</h3>
          <div className="set-group-aside pt-aside">{list.length || ""}</div>
        </header>
        {list.length === 0 && <div className="pt-none">{noGames(m, r).replace("today", "this day")}</div>}
        {list.map((s, i) => {
          const n = d.clips.filter((c) => c.g === s.g && c.t >= s.s && c.t <= s.e).length;
          const info = m.games.get(s.g);
          return (
            <div key={i} className="pt-ses">
              <GameIcon g={info} size={26} radius={7} />
              <div>
                <div className="pt-ses-name">{info?.name}</div>
                <div className="pt-ses-when">
                  {clock(s.s)} to {s.live ? "now" : clock(s.e)}
                  {n ? `, ${n} clip${n > 1 ? "s" : ""}` : ""}
                  {s.away >= 10 ? `, tabbed out ${fmt(s.away)}` : ""}
                </div>
              </div>
              <span className="pt-ses-len">
                {s.live && <span style={{ color: info?.color }}>live </span>}
                {fmt(s.e - s.s)}
              </span>
            </div>
          );
        })}
        <div className="pt-pad" />
      </section>
    );
  }
  const all = r.tracked.flatMap((date) => dayAt(m, date).games.map((s) => ({ ...s, date })));
  if (!all.length) {
    return (
      <section className="set-group pt-group">
        <header className="set-group-head">
          <h3 className="set-group-title">Sessions</h3>
        </header>
        <div className="pt-none">{noGames(m, r)}</div>
      </section>
    );
  }
  const longest = all.reduce((a, b) => (b.e - b.s > a.e - a.s ? b : a));
  const away = sum(all.map((s) => s.away));
  const played = sum(all.map((s) => s.e - s.s));
  const clips = sum(r.tracked.map((d) => dayAt(m, d).clips.length));
  const perDay = r.tracked.map((d) => dayAt(m, d).games.length);
  const pm = Math.max(...perDay, 1);
  const firsts = r.tracked.map((d) => dayAt(m, d).games[0]?.s).filter((v): v is number => v != null);
  return (
    <section className="set-group pt-group">
      <header className="set-group-head">
        <h3 className="set-group-title">Sessions</h3>
      </header>
      <div className="set-row">
        <div className="set-row-info">
          <div className="set-row-title">
            {all.length} session{all.length === 1 ? "" : "s"}
          </div>
          <div className="set-row-desc">{(all.length / Math.max(1, r.tracked.length)).toFixed(1)} a day</div>
        </div>
        <div className="set-row-control">
          <div className={`pt-perday${mode === "month" ? " thin" : ""}`}>
            {perDay.map((v, i) => (
              <i
                key={i}
                title={`${dstr(r.tracked[i])}: ${v}`}
                style={{ height: Math.max(2, (v / pm) * 26) }}
                className={r.tracked[i].getTime() === m.today.getTime() ? "today" : ""}
              />
            ))}
          </div>
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-info">
          <div className="set-row-title">First game of the day</div>
          <div className="set-row-desc">usually around</div>
        </div>
        <div className="set-row-control pt-value">{clock(median(firsts))}</div>
      </div>
      <div className="set-row pt-link" onClick={() => onDay(longest.date)}>
        <div className="set-row-info">
          <div className="set-row-title">Longest session</div>
          <div className="set-row-desc">
            {m.games.get(longest.g)?.name}, {dstr(longest.date)}
          </div>
        </div>
        <div className="set-row-control pt-value">
          {fmt(longest.e - longest.s)} <ChevronRight size={14} className="pt-chev" />
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-info">
          <div className="set-row-title">Clips saved</div>
          <div className="set-row-desc">{clips ? `one every ${fmt(played / clips)} of play` : "none"}</div>
        </div>
        <div className="set-row-control pt-value">{clips}</div>
      </div>
      <div className="set-row">
        <div className="set-row-info">
          <div className="set-row-title">Tabbed out</div>
          <div className="set-row-desc">A game was open but you were somewhere else</div>
        </div>
        <div className="set-row-control pt-value">{fmt(away)}</div>
      </div>
    </section>
  );
}

function Tracking({
  enabled,
  onEnabled,
  games,
  hidden,
  onHidden,
  onDelete,
  hasData,
  since,
  gamesSince,
}: {
  enabled: boolean | null;
  onEnabled: (on: boolean) => void;
  games: GameInfo[];
  hidden: Set<string>;
  onHidden: (id: string, hide: boolean) => void;
  onDelete: () => Promise<void>;
  hasData: boolean;
  since: Date | null;
  gamesSince: Date | null;
}) {
  const day = (d: Date) => `${dstr(d).slice(4)}, ${d.getFullYear()}`;
  const [listOpen, setListOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const nHidden = games.filter((g) => hidden.has(g.id)).length;
  return (
    <section className="set-group pt-group">
      <header className="set-group-head">
        <h3 className="set-group-title">Tracking</h3>
      </header>
      <div className="set-row">
        <div className="set-row-info">
          <div className="set-row-title">Track playtime</div>
          <div className="set-row-desc">Setsu Recorder notes when a game starts and stops. It stays on this PC and is never sent anywhere.</div>
        </div>
        <div className="set-row-control">
          <Toggle checked={enabled !== false} disabled={enabled === null} onChange={onEnabled} aria-label="Track playtime" />
        </div>
      </div>
      <div className="set-row pt-link" onClick={() => setListOpen((v) => !v)}>
        <div className="set-row-info">
          <div className="set-row-title">Hidden games</div>
          <div className="set-row-desc">Not counted and not shown here</div>
        </div>
        <div className="set-row-control pt-value">
          {nHidden ? `${nHidden} game${nHidden > 1 ? "s" : ""}` : "None"}
          <ChevronRight size={14} className={`pt-chev${listOpen ? " turned" : ""}`} />
        </div>
      </div>
      {listOpen && (
        <div className="pt-hidden-list">
          {games.length === 0 && <div className="pt-none">No games on record yet.</div>}
          {[...games]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((g) => (
              <label key={g.id} className={hidden.has(g.id) ? "off" : ""}>
                <GameIcon g={g} size={18} radius={5} />
                <span>{g.name}</span>
                <Toggle checked={!hidden.has(g.id)} onChange={(v) => onHidden(g.id, !v)} aria-label={`Show ${g.name}`} />
              </label>
            ))}
        </div>
      )}
      <div className="set-row">
        {confirm ? (
          <>
            <div className="set-row-info">
              <div className="set-row-title pt-danger">Delete all playtime history?</div>
              <div className="set-row-desc">Your clips are not touched. This cannot be undone.</div>
            </div>
            <div className="set-row-control">
              <button type="button" className="btn" onClick={() => setConfirm(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  setConfirm(false);
                  void onDelete();
                }}
              >
                Delete
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="set-row-info">
              <div className="set-row-title">Delete history</div>
              <div className="set-row-desc">
                {!since || !hasData
                  ? "Nothing stored"
                  : gamesSince && gamesSince.getTime() !== since.getTime()
                    ? `PC time since ${day(since)}, games since ${day(gamesSince)}`
                    : `Everything since ${day(since)}`}
              </div>
            </div>
            <div className="set-row-control">
              <button type="button" className="btn btn-danger" disabled={!hasData} onClick={() => setConfirm(true)}>
                Delete
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
