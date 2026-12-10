import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Clapperboard, Clock, EyeOff, Pause, Settings2, Undo2, X } from "lucide-react";
import Popover from "../ui/Popover";
import { useToast } from "../ui/Toast";
import { useAppNav } from "../shell/appNav";
import { getGameOfClip, useGamesVersion } from "../library/games";
import { ensureParticipants, getClipPeople, getPeople, useParticipantsVersion } from "../library/participants";
import { useTracking } from "./tracking";
import type { UseClips } from "../library/useClips";
import { setView, usePlaytime, useView } from "./store";
import { ACCENT, Avatar, Bars, Calendar, GameIcon, Rhythm, Scatter, Timeline } from "./charts";
import { GamesTable, Highlights, Panel, People, Records, Sessions, TrackingMenu } from "./panels";
import {
  ago,
  build,
  clipCount,
  dayAt,
  daysBetween,
  dlong,
  fmt,
  gameStats,
  gamesFrom,
  MODES,
  noGames,
  offFor,
  only,
  pcMinutes,
  rangeOf,
  rangeSpan,
  records,
  rhythm,
  sortByTime,
  sum,
  together,
  totals,
  type GameInfo,
  type Mode,
  type Model,
  type Range,
} from "./model";
import "./playtime.css";

const POLL_MS = 60_000;

const big = (m: number): ReactNode => {
  m = Math.round(m);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h >= 100) {
    return (
      <>
        {h.toLocaleString()}
        <small>h</small>
      </>
    );
  }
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

export default function PlaytimePage({ lib }: { lib: UseClips }) {
  const toast = useToast();
  const nav = useAppNav();
  const { data, hues, at } = usePlaytime(POLL_MS);
  const tr = useTracking(POLL_MS);
  const { enabled, hidden } = tr;
  const view = useView();
  const gamesVersion = useGamesVersion();
  const peopleVersion = useParticipantsVersion();
  const [hover, setHover] = useState<string | null>(null);
  const [gearOpen, setGearOpen] = useState(false);
  const gearRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    ensureParticipants(lib.clips.map((c) => c.originalName));
  }, [lib.clips]);

  const clips = useMemo(() => {
    const byClip = getGameOfClip();
    const people = getClipPeople();
    return lib.clips.map((c) => ({ createdAt: c.createdAt, game: byClip.get(c.originalName) ?? null, people: people.get(c.originalName) ?? [] }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lib.clips, gamesVersion, peopleVersion]);
  const known = useMemo(
    () => getPeople().map((p) => ({ id: p.id, name: p.displayName, avatar: p.participant.avatar_url, count: p.count })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [peopleVersion],
  );

  const now = at || Date.now();
  const full = useMemo(() => (data ? build(data, clips, hidden, hues, now, view.person, known) : null), [data, clips, hidden, hues, now, view.person, known]);
  // the person lens needs its own unlensed copy for the banner's call numbers
  const base = useMemo(() => (data && view.person ? build(data, clips, hidden, hues, now, null, known) : full), [data, clips, hidden, hues, now, view.person, known, full]);
  const m = useMemo(() => (full && view.game ? only(full, view.game) : full), [full, view.game]);

  const lensGame = view.game;
  const focus = hover ?? lensGame;
  const setGame = useCallback((g: string | null) => setView({ game: g }), []);
  const toggleGame = (g: string) => setGame(view.game === g ? null : g);
  const setPerson = (id: string | null) => setView({ person: view.person === id ? null : id });
  const go = (mode: Mode, off: number) => setView({ mode, off });
  const goDay = (d: Date) => m && go("day", daysBetween(m.today, d));

  const setHidden = (id: string, hide: boolean) => {
    if (hide && view.game === id) setGame(null);
    tr.onHidden(id, hide);
  };
  const trackingProps = { ...tr, onHidden: setHidden };

  const banner =
    enabled === false ? (
      <div className="pt-banner">
        <Pause size={14} />
        <span>Playtime is paused. Nothing new gets recorded, what is here stays.</span>
        <button type="button" className="btn" onClick={() => tr.onEnabled(true)}>
          Resume
        </button>
      </div>
    ) : tr.running === false && tr.supported ? (
      <div className="pt-banner">
        <Pause size={14} />
        <span>Playtime is logged by Setsu Recorder, and it is not running. Nothing new gets recorded until it is.</span>
        <button type="button" className="btn" onClick={tr.onStart}>
          Start it
        </button>
      </div>
    ) : null;

  const r = m && m.first ? rangeOf(m, view.mode, view.off) : null;

  // switching modes keeps the stretch in view: last week's days open on that week's sunday, not today
  const switchMode = (mode: Mode) => {
    if (!m || !r || mode === view.mode) return;
    const last = r.dates[r.dates.length - 1];
    const anchor = view.mode === "all" || last > m.today ? m.today : last;
    go(mode, offFor(m, mode, anchor));
  };

  const stepRef = useRef<(dir: number) => void>(() => {});
  stepRef.current = (dir) => {
    if (!r) return;
    if (dir < 0 && r.canPrev) go(view.mode, view.off + 1);
    if (dir > 0 && r.canNext) go(view.mode, Math.max(0, view.off - 1));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector(".popover")) return;
      if (e.key === "ArrowLeft") stepRef.current(-1);
      else if (e.key === "ArrowRight") stepRef.current(1);
      else if (e.key === "Escape") setView({ game: null, person: null });
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!m || !full || !base) return <div className="pt-page" />;

  if (!m.first || !r) {
    return (
      <div className="pt-page clip-scroll">
        <div className="pt-inner">
          {banner}
          <div className="pt-empty">
            <span className="pt-empty-icon">
              <Clock size={24} />
            </span>
            <b>Nothing here yet</b>
            <p>Play something while Setsu Recorder runs and it shows up here.</p>
          </div>
          <Panel title="Tracking" className="pt-track-panel">
            <TrackingMenu {...trackingProps} />
          </Panel>
        </div>
      </div>
    );
  }

  const stats = gameStats(m, r);
  const allStats = view.game ? gameStats(full, r) : stats;
  const order = sortByTime(totals(m, r.tracked));
  const people = together(m, r.tracked);
  const recs = records(m, r);
  const grid = rhythm(m, r.tracked);
  const perWeekday = [1, 2, 3, 4, 5, 6, 0].map((wd) => r.tracked.filter((d) => d.getDay() === wd).length);
  const lensColor = lensGame ? (m.games.get(lensGame)?.color ?? ACCENT) : ACCENT;
  const pcOnlyRange = !r.tracked.length && r.pcDays.length > 0;
  const longRange = view.mode === "year" || view.mode === "all";

  const scatter = (
    <Panel title="Play and clips" aside="each game" className="pt-scatter-panel">
      <Scatter m={m} stats={allStats} focus={focus} onHover={setHover} onGame={toggleGame} />
    </Panel>
  );
  const peoplePanel = <People m={m} list={people} lens={view.person} onPerson={setPerson} unit={r.unit} />;
  const hls = <Highlights m={m} mode={view.mode} r={r} onGame={toggleGame} />;

  return (
    <div className="pt-page clip-scroll">
      <div className="pt-inner">
        <header className="pt-head">
          <div className="pt-title">
            <span className="pt-eyebrow">
              <Clock size={13} />
              Playtime
            </span>
            <div className="pt-period">
              <button type="button" className={r.canPrev ? "" : "off"} onClick={() => stepRef.current(-1)} aria-label="Earlier" title="Earlier (left arrow)">
                <ChevronLeft size={18} />
              </button>
              <h1>{r.label}</h1>
              <button type="button" className={r.canNext ? "" : "off"} onClick={() => stepRef.current(1)} aria-label="Later" title="Later (right arrow)">
                <ChevronRight size={18} />
              </button>
              {view.off > 0 && view.mode !== "all" && (
                <button type="button" className="pt-now" onClick={() => go(view.mode, 0)}>
                  <Undo2 size={12} />
                  Back to now
                </button>
              )}
            </div>
            <span className="pt-span">{rangeSpan(m, view.mode, r)}</span>
          </div>
          <div className="pt-modes" role="tablist">
            {MODES.map((x) => (
              <button key={x.id} type="button" role="tab" aria-selected={view.mode === x.id} className={view.mode === x.id ? "on" : ""} onClick={() => switchMode(x.id)}>
                {x.label}
              </button>
            ))}
          </div>
          <button
            ref={gearRef}
            type="button"
            className={`pt-gear${gearOpen ? " on" : ""}${enabled === false ? " paused" : ""}`}
            onClick={() => setGearOpen((o) => !o)}
            aria-label="Tracking settings"
            title="Tracking"
          >
            <Settings2 size={15} />
          </button>
          <Popover open={gearOpen} onClose={() => setGearOpen(false)} anchorRef={gearRef} align="end">
            <TrackingMenu {...trackingProps} />
          </Popover>
        </header>

        {banner}

        {(view.game || view.person) && (
          <Lens
            m={m}
            full={full}
            base={base}
            r={r}
            game={view.game}
            person={view.person}
            onClearGame={() => setGame(null)}
            onClearPerson={() => setView({ person: null })}
            onClips={(g) => nav.openGame(g)}
            onHide={(g) => {
              setHidden(g, true);
              toast.show(`${m.games.get(g)?.name ?? "That game"} is hidden, bring it back with the gear up top`);
            }}
            onPerson={(id) => setView({ person: id })}
          />
        )}

        <Hero m={m} r={r} mode={view.mode} order={order} focus={focus} onHover={setHover} onGame={toggleGame} onGo={go} />

        {pcOnlyRange ? (
          null
        ) : view.mode === "day" ? (
          <div className="pt-cols">
            <div className="pt-col wide">
              <Sessions m={m} r={r} onGame={toggleGame} />
              {hls}
            </div>
            <div className="pt-col">
              {peoplePanel}
              {scatter}
            </div>
          </div>
        ) : (
          <>
            {longRange && (
              <Panel title="Every day" aside="coloured by the game played most" className="pt-cal-panel">
                <Calendar m={m} r={r} onDay={goDay} />
              </Panel>
            )}
            <div className="pt-cols">
              <div className="pt-col wide">
                <GamesTable m={m} stats={allStats} focus={focus} lens={view.game} onHover={setHover} onGame={toggleGame} onClips={(g) => nav.openGame(g)} unit={r.unit} />
                <Panel title="When you play" aside={lensGame ? m.games.get(lensGame)?.name : r.unit} className="pt-rhythm-panel">
                  <Rhythm grid={grid} color={lensColor} days={perWeekday} />
                </Panel>
                {hls}
              </div>
              <div className="pt-col">
                {scatter}
                {peoplePanel}
                <Records m={m} list={recs} onDay={goDay} unit={r.unit} />
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Hero({
  m,
  r,
  mode,
  order,
  focus,
  onHover,
  onGame,
  onGo,
}: {
  m: Model;
  r: Range;
  mode: Mode;
  order: string[];
  focus: string | null;
  onHover: (g: string | null) => void;
  onGame: (g: string) => void;
  onGo: (mode: Mode, off: number) => void;
}) {
  const T = totals(m, r.tracked);
  const A = sum(Object.values(T));
  const n = Math.max(1, r.tracked.length);
  const prevAvg = r.prev ? sum(Object.values(totals(m, r.prev))) / r.prev.length : null;
  const avg = A / n;
  const pc = pcMinutes(m, r.pcDays);
  // the share in games only over days that have game history
  const pcGames = pcMinutes(m, r.tracked);
  const clips = clipCount(m, r.tracked);
  const segs = r.tracked.flatMap((d) => dayAt(m, d).games);
  const sessions = segs.filter((s) => s.s > 0).length || (segs.length ? 1 : 0);
  const played = r.tracked.filter((d) => dayAt(m, d).games.length).length;
  let withFriends = 0;
  for (const d of r.tracked) {
    const day = dayAt(m, d);
    const calls = day.calls.filter((c) => c.who.some((id) => id !== m.me));
    // minutes of play with anyone in the call, overlapping calls counted once per game minute
    for (const s of day.games) {
      for (const c of calls) withFriends += Math.max(0, Math.min(s.e, c.e) - Math.max(s.s, c.s));
    }
  }
  const live = r.tracked.flatMap((d) => dayAt(m, d).games).find((s) => s.live);

  let delta: ReactNode = null;
  // a previous stretch with one or two tracked days makes silly percentages, like 5000% over november
  if (prevAvg != null && prevAvg > 0 && (mode === "day" || r.prev!.length >= 3)) {
    if (mode === "day") {
      delta = (
        <span className={A >= prevAvg ? "up" : "down"}>
          {fmt(Math.abs(A - prevAvg))} {A >= prevAvg ? "more" : "less"} than a usual day
        </span>
      );
    } else {
      const p = Math.round((avg / prevAvg - 1) * 100);
      delta = (
        <span className={p >= 0 ? "up" : "down"}>
          {Math.abs(p)}% {p >= 0 ? "more" : "less"} a day than {r.prevName}
        </span>
      );
    }
  } else if (mode !== "day") delta = gamesFrom(m, r) ?? (mode === "all" ? `since ${dlong(m.gamesFirst ?? m.first!)}` : null);

  const pcOnly = !r.tracked.length && r.pcDays.length > 0;
  // the glow sits under the chart, each game's light above its own stretch of the share bar
  let acc = 0;
  const glow = order
    .map((g) => {
      const mid = ((acc + T[g] / 2) / (A || 1)) * 100;
      acc += T[g];
      return `radial-gradient(${12 + (T[g] / A) * 40}% 70% at ${mid}% 60%, ${m.games.get(g)?.color}, transparent 72%)`;
    })
    .join(",");

  const tiles: { k: string; label: string; value: ReactNode; sub?: ReactNode }[] = pcOnly
    ? [
        { k: "pc", label: mode === "day" ? "PC on" : "PC on, a day", value: big(mode === "day" ? pc : pc / r.pcDays.length), sub: noGames(m, r).replace(/\.$/, "") },
        { k: "pct", label: "PC on, total", value: big(pc) },
      ]
    : [
        {
          k: "played",
          label: mode === "day" ? (r.label === "Today" ? "Played today" : "Played") : "Played",
          value: big(A),
          sub: delta,
        },
        ...(mode !== "day" ? [{ k: "avg", label: "Daily average", value: big(avg), sub: `${played} of ${r.tracked.length} days with games` }] : []),
        {
          k: "pc",
          label: "PC on",
          value: big(pc),
          // part of the range is pc only, a share against all of it would be wrong
          sub: pcGames > 0 && !gamesFrom(m, r) ? `${Math.round((A / pcGames) * 100)}% of it in games` : r.pcDays.length ? `since ${dlong(r.pcDays[0])}` : undefined,
        },
        { k: "ses", label: "Sessions", value: sessions, sub: sessions ? `${fmt(A / sessions)} on average` : undefined },
        { k: "clips", label: "Clips", value: clips, sub: clips && A ? `one every ${fmt(A / clips)}` : "none saved" },
        ...(withFriends > 0 ? [{ k: "friends", label: "With friends", value: big(withFriends), sub: `${Math.round((withFriends / Math.max(1, A)) * 100)}% of play in a call` }] : []),
      ];

  return (
    <section className="pt-hero">
      {A > 0 && <div className="pt-glow" style={{ background: glow }} />}
      <div className="pt-tiles">
        {tiles.map((t) => (
          <div key={t.k} className="pt-tile">
            <span className="pt-tile-label">{t.label}</span>
            <b className="pt-tile-value">{t.value}</b>
            {t.sub ? <span className="pt-tile-sub">{t.sub}</span> : null}
          </div>
        ))}
        {live && (
          <button
            type="button"
            className="pt-live"
            style={{ ["--c" as string]: m.games.get(live.g)?.color }}
            onClick={() => onGame(live.g)}
          >
            <span className="pt-live-dot" />
            <GameIcon g={m.games.get(live.g)} size={22} radius={6} />
            <span>
              <b>{m.games.get(live.g)?.name}</b>
              <small>playing now, {fmt(live.e - live.s)}</small>
            </span>
          </button>
        )}
      </div>
      {mode === "day" ? (
        <Timeline m={m} date={r.dates[0]} focus={focus} onGame={onGame} onHover={onHover} />
      ) : (
        <Bars m={m} mode={mode} r={r} order={order} focus={focus} onGo={onGo} />
      )}
      {A > 0 && (
        <div className="pt-share">
          <div className="pt-ribbon">
            {order.map((g) => (
              <i
                key={g}
                style={{ flex: T[g], background: m.games.get(g)?.color, opacity: focus && focus !== g ? 0.2 : 1 }}
                onMouseEnter={() => onHover(g)}
                onMouseLeave={() => onHover(null)}
                onClick={() => onGame(g)}
              />
            ))}
          </div>
          <div className="pt-legend">
            {order.slice(0, 8).map((g) => (
              <button
                key={g}
                type="button"
                className={focus && focus !== g ? "dim" : ""}
                onMouseEnter={() => onHover(g)}
                onMouseLeave={() => onHover(null)}
                onClick={() => onGame(g)}
              >
                <i style={{ background: m.games.get(g)?.color }} />
                {m.games.get(g)?.name}
                <span>{Math.round((T[g] / A) * 100)}%</span>
              </button>
            ))}
            {order.length > 8 ? <span className="pt-legend-more">+{order.length - 8} more</span> : null}
            {mode !== "day" && <span className="pt-legend-key">dots above bars are clips</span>}
          </div>
        </div>
      )}
    </section>
  );
}

function Lens({
  m,
  full,
  base,
  r,
  game,
  person,
  onClearGame,
  onClearPerson,
  onClips,
  onHide,
  onPerson,
}: {
  m: Model;
  full: Model;
  base: Model;
  r: Range;
  game: string | null;
  person: string | null;
  onClearGame: () => void;
  onClearPerson: () => void;
  onClips: (g: string) => void;
  onHide: (g: string) => void;
  onPerson: (id: string) => void;
}) {
  const info: GameInfo | undefined = game ? m.games.get(game) : undefined;
  const p = person ? (m.people.get(person) ?? base.people.get(person)) : undefined;
  const all = rangeOf(m, "all", 0);
  const allFull = rangeOf(full, "all", 0);
  const mine = sum(Object.values(totals(m, all.tracked)));
  const everything = sum(Object.values(totals(full, allFull.tracked)));
  const myClips = clipCount(m, all.tracked);
  const allClips = clipCount(full, allFull.tracked);
  const rangeMin = sum(Object.values(totals(m, r.tracked)));
  const rangeAll = sum(Object.values(totals(full, r.tracked)));
  // clip rate against every other game: clips per hour here over clips per hour overall
  const rate = mine > 0 && everything > 0 && allClips > 0 ? myClips / mine / (allClips / everything) : null;
  const mates = game ? together(m, all.tracked).slice(0, 5) : [];
  const withP = person ? together(base, rangeOf(base, "all", 0).tracked).find((x) => x.id === person) : undefined;
  const color = info?.color ?? "var(--pt-people)";
  return (
    <section className="pt-lens" style={{ ["--c" as string]: color }}>
      <div className="pt-lens-glow" />
      <div className="pt-lens-who">
        {info ? <GameIcon g={info} size={64} radius={16} /> : null}
        {!info && p ? <Avatar p={p} size={64} /> : null}
        <div>
          <span className="pt-lens-kicker">
            {info && p ? (
              <>
                with <Avatar p={p} size={16} /> {p.name}
              </>
            ) : info ? (
              "Game"
            ) : (
              "Playing with"
            )}
          </span>
          <h2>{info?.name ?? p?.name}</h2>
          <span className="pt-lens-line">
            {info ? (
              <>
                {fmt(mine)} all time
                {m.firstPlayed.get(game!) ? `, first played ${dlong(new Date(m.firstPlayed.get(game!)!))}` : ""}
                {m.lastPlayed.get(game!) ? `, last played ${ago(Date.now() - m.lastPlayed.get(game!)!)}` : ""}
              </>
            ) : withP ? (
              <>
                {fmt(withP.call)} in calls together, {fmt(withP.minutes)} of it playing
                {withP.clips ? `, ${withP.clips} clips` : ""}
              </>
            ) : (
              "No calls with them on record yet"
            )}
          </span>
        </div>
      </div>
      <div className="pt-lens-stats">
        {info && rangeAll > 0 ? (
          <div>
            <b>{Math.round((rangeMin / rangeAll) * 100)}%</b>
            <span>of play {r.unit}</span>
          </div>
        ) : null}
        {info && rate != null ? (
          <div>
            <b>{rate >= 1 ? `${rate.toFixed(1)}x` : `${Math.round(rate * 100)}%`}</b>
            <span>{rate >= 1 ? "your usual clip rate" : "of your usual clip rate"}</span>
          </div>
        ) : null}
        {info ? (
          <div>
            <b>{myClips}</b>
            <span>clips since tracking</span>
          </div>
        ) : null}
        {mates.length ? (
          <div className="pt-lens-mates">
            <span>Usually with</span>
            <span>
              {mates.map((x) => (
                <button key={x.id} type="button" title={m.people.get(x.id)?.name} onClick={() => onPerson(x.id)}>
                  <Avatar p={m.people.get(x.id)} size={24} />
                </button>
              ))}
            </span>
          </div>
        ) : null}
      </div>
      <div className="pt-lens-actions">
        {info && (
          <>
            <button type="button" className="pt-chip" onClick={() => onClips(info.id)}>
              <Clapperboard size={13} />
              Clips
            </button>
            <button type="button" className="pt-chip" onClick={() => onHide(info.id)}>
              <EyeOff size={13} />
              Hide
            </button>
          </>
        )}
        {game && (
          <button type="button" className="pt-chip close" onClick={onClearGame} aria-label="Show all games">
            <X size={13} />
            {person ? "Game" : "All games"}
          </button>
        )}
        {person && (
          <button type="button" className="pt-chip close" onClick={onClearPerson} aria-label="Everyone">
            <X size={13} />
            {game ? "Person" : "Everyone"}
          </button>
        )}
      </div>
    </section>
  );
}
