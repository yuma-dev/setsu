import { useState, type ReactNode } from "react";
import { ArrowDown, ChevronRight, Clapperboard, Flame, Moon, Trophy, Users } from "lucide-react";
import Toggle from "../ui/Toggle";
import type { Tracking } from "./tracking";
import { Avatar, Faces, GameIcon } from "./charts";
import {
  ago,
  clock,
  dayAt,
  dlong,
  dstr,
  fmt,
  LATE,
  noGames,
  sortByTime,
  highlights,
  playedOn,
  sum,
  type GameStat,
  type Highlight,
  type Mode,
  type Model,
  type Range,
  type Record_,
  type Together,
} from "./model";

export function Panel({ title, aside, className = "", children }: { title: string; aside?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={`pt-panel ${className}`}>
      <header>
        <h3>{title}</h3>
        {aside ? <div className="pt-panel-aside">{aside}</div> : null}
      </header>
      {children}
    </section>
  );
}

type SortKey = "minutes" | "share" | "sessions" | "avg" | "clips" | "rate" | "last";

const COLS: { k: SortKey; label: string; title?: string }[] = [
  { k: "minutes", label: "Played" },
  { k: "sessions", label: "Sessions" },
  { k: "avg", label: "Avg session" },
  { k: "clips", label: "Clips" },
  { k: "rate", label: "Clip every", title: "Play time per clip saved" },
  { k: "last", label: "Last played" },
];

export function GamesTable({
  m,
  stats,
  focus,
  lens,
  onHover,
  onGame,
  onClips,
  unit,
}: {
  m: Model;
  stats: GameStat[];
  focus: string | null;
  lens: string | null;
  onHover: (g: string | null) => void;
  onGame: (g: string) => void;
  onClips: (g: string) => void;
  unit: string;
}) {
  const [sort, setSort] = useState<SortKey>("minutes");
  const [all, setAll] = useState(false);
  const total = sum(stats.map((s) => s.minutes)) || 1;
  const top = Math.max(1, ...stats.map((s) => s.minutes));
  const val = (s: GameStat): number => {
    switch (sort) {
      case "sessions":
        return s.sessions;
      case "avg":
        return s.sessions ? s.minutes / s.sessions : 0;
      case "clips":
        return s.clips;
      // most clips per minute first, games without clips last
      case "rate":
        return s.clips ? s.clips / Math.max(1, s.minutes) : -1;
      case "last":
        return s.last.getTime();
      default:
        return s.minutes;
    }
  };
  const list = [...stats].sort((a, b) => val(b) - val(a));
  const shown = all ? list : list.slice(0, 8);
  return (
    <Panel title="Games" aside={`${stats.length} ${unit}`} className="pt-games">
      {!stats.length ? (
        <div className="pt-none">Nothing played {unit}.</div>
      ) : (
        <div className="pt-table">
          <div className="pt-tr pt-th">
            <span>Game</span>
            {COLS.map((c) => (
              <button key={c.k} type="button" title={c.title} className={sort === c.k ? "on" : ""} onClick={() => setSort(c.k)}>
                {c.label}
                {sort === c.k ? <ArrowDown size={11} /> : null}
              </button>
            ))}
            <span />
          </div>
          {shown.map((s) => {
            const info = m.games.get(s.g);
            return (
              <div
                key={s.g}
                className={`pt-tr${focus && focus !== s.g ? " dim" : ""}${lens === s.g ? " on" : ""}`}
                onMouseEnter={() => onHover(s.g)}
                onMouseLeave={() => onHover(null)}
                onClick={() => onGame(s.g)}
              >
                <span className="pt-td-game">
                  <GameIcon g={info} size={28} radius={8} />
                  <span>
                    <b>{info?.name}</b>
                    <span className="pt-meter">
                      <i style={{ width: `${(s.minutes / top) * 100}%`, background: info?.color }} />
                    </span>
                  </span>
                </span>
                <span className="pt-td-num">
                  {fmt(s.minutes)}
                  <small>{Math.round((s.minutes / total) * 100)}%</small>
                </span>
                <span className="pt-td-num">{s.sessions}</span>
                <span className="pt-td-num">{s.sessions ? fmt(s.minutes / s.sessions) : "-"}</span>
                <span className="pt-td-num">{s.clips || <em>0</em>}</span>
                <span className="pt-td-num">{s.clips && s.minutes ? fmt(s.minutes / s.clips) : <em>-</em>}</span>
                <span className="pt-td-num pt-td-dim">{s.minutes ? ago(m.today.getTime() - s.last.getTime()) : "-"}</span>
                <span className="pt-td-act">
                  <button
                    type="button"
                    title={`Show ${info?.name} clips`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClips(s.g);
                    }}
                  >
                    <Clapperboard size={13} />
                  </button>
                  <ChevronRight size={14} className="pt-chev" />
                </span>
              </div>
            );
          })}
          {list.length > 8 ? (
            <button type="button" className="pt-more" onClick={() => setAll((v) => !v)}>
              {all ? "Show fewer" : `Show all ${list.length} games`}
            </button>
          ) : null}
        </div>
      )}
    </Panel>
  );
}

export function People({
  m,
  list,
  lens,
  onPerson,
  unit,
}: {
  m: Model;
  list: Together[];
  lens: string | null;
  onPerson: (id: string) => void;
  unit: string;
}) {
  const hasTime = list.some((x) => x.minutes > 0 || x.call > 0);
  const top = Math.max(1, ...list.map((x) => (hasTime ? x.minutes || x.call : x.clips)));
  const shown = list.slice(0, 7);
  return (
    <Panel title="Played with" aside={<Users size={13} />} className="pt-people">
      {!shown.length ? (
        <div className="pt-none">
          {m.people.size ? `Nobody in a call with you ${unit}.` : "Connect Discord in Setsu Recorder and the people in your calls show up here."}
        </div>
      ) : (
        <>
          {shown.map((x) => {
            const p = m.people.get(x.id);
            const games = sortByTime(x.games).slice(0, 3);
            const v = hasTime ? x.minutes || x.call : x.clips;
            return (
              <button key={x.id} type="button" className={`pt-person${lens === x.id ? " on" : ""}`} onClick={() => onPerson(x.id)}>
                <Avatar p={p} size={32} />
                <span className="pt-person-mid">
                  <span className="pt-person-name">
                    <b>{p?.name}</b>
                    <span>
                      {hasTime ? (x.minutes ? `${fmt(x.minutes)} playing` : `${fmt(x.call)} in calls`) : ""}
                      {hasTime && x.clips ? ", " : ""}
                      {x.clips ? `${x.clips} clip${x.clips === 1 ? "" : "s"}` : ""}
                    </span>
                  </span>
                  <span className="pt-meter">
                    {hasTime && games.length ? (
                      games.map((g) => <i key={g} style={{ width: `${(x.games[g] / top) * 100}%`, background: m.games.get(g)?.color }} />)
                    ) : (
                      <i style={{ width: `${(v / top) * 100}%`, background: "var(--pt-people)" }} />
                    )}
                  </span>
                </span>
                <span className="pt-person-games">
                  {games.map((g) => (
                    <GameIcon key={g} g={m.games.get(g)} size={18} radius={5} />
                  ))}
                </span>
              </button>
            );
          })}
          {!m.callsFirst ? <div className="pt-foot">From the people saved with each clip. Time together starts counting from this update on.</div> : null}
        </>
      )}
    </Panel>
  );
}

export function Highlights({ m, mode, r, onGame }: { m: Model; mode: Mode; r: Range; onGame: (g: string) => void }) {
  const list = highlights(m, mode, r);
  return (
    <Panel title="Highlights" aside={r.unit} className="pt-hls">
      {list.length ? (
        list.map((h, i) => {
          const color = h.g ? m.games.get(h.g)?.color : "#b49cff";
          return (
            <div key={i} className={`pt-hl${h.g ? " go" : ""}`} onClick={() => h.g && onGame(h.g)}>
              {h.g ? (
                <GameIcon g={m.games.get(h.g)} size={32} radius={9} />
              ) : (
                <span className="pt-hl-ic">
                  <Moon size={15} />
                </span>
              )}
              <div className="pt-hl-text">
                <div className="pt-hl-kicker">{h.kicker}</div>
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
    </Panel>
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
        <i style={{ width: `${(pr / mx) * 100}%`, background: "rgba(255,255,255,0.18)" }} />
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
            <i style={{ width: `${(x.r / rates[0].r) * 100}%`, background: m.games.get(x.g)?.color }} />
            <span>{x.r.toFixed(1)}/h</span>
          </div>
        ))}
      </div>
    );
  }
  return null;
}

export function Records({ m, list, onDay, unit }: { m: Model; list: Record_[]; onDay: (d: Date) => void; unit: string }) {
  return (
    <Panel title="Records" aside={<Trophy size={13} />} className="pt-records">
      {!list.length ? (
        <div className="pt-none">No records {unit} yet.</div>
      ) : (
        <div className="pt-rec-grid">
          {list.map((x) => {
            const info = x.g ? m.games.get(x.g) : undefined;
            return (
              <button key={x.key} type="button" className="pt-rec" onClick={() => x.date && onDay(x.date)} style={{ ["--c" as string]: info?.color ?? "var(--pt-accent)" }}>
                <span className="pt-rec-label">
                  {x.key === "streak" ? <Flame size={12} /> : x.key === "late" ? <Moon size={12} /> : null}
                  {x.label}
                </span>
                <b>{x.value}</b>
                <span className="pt-rec-sub">
                  {info ? <GameIcon g={info} size={14} radius={4} /> : null}
                  {x.sub}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

export function Sessions({ m, r, onGame }: { m: Model; r: Range; onGame: (g: string) => void }) {
  const d = dayAt(m, r.dates[0]);
  const list = [...d.games].reverse();
  return (
    <Panel title="Sessions" aside={list.length || ""} className="pt-sessions">
      {list.length === 0 && <div className="pt-none">{noGames(m, r).replace("today", "this day")}</div>}
      {list.map((s, i) => {
        const n = d.clips.filter((c) => c.g === s.g && c.t >= s.s && c.t <= s.e).length;
        const info = m.games.get(s.g);
        const who = [...new Set(d.calls.filter((c) => c.s < s.e && c.e > s.s).flatMap((c) => c.who))];
        return (
          <div key={i} className="pt-ses" onClick={() => onGame(s.g)} style={{ ["--c" as string]: info?.color }}>
            <GameIcon g={info} size={30} radius={8} />
            <div className="pt-ses-mid">
              <div className="pt-ses-name">{info?.name}</div>
              <div className="pt-ses-when">
                {clock(s.s)} to {s.live ? "now" : clock(s.e)}
                {n ? `, ${n} clip${n > 1 ? "s" : ""}` : ""}
                {s.away >= 10 ? `, tabbed out ${fmt(s.away)}` : ""}
              </div>
            </div>
            <Faces m={m} ids={who} size={20} />
            <span className="pt-ses-len">
              {s.live && <span className="pt-live-dot" />}
              {fmt(s.e - s.s)}
            </span>
          </div>
        );
      })}
    </Panel>
  );
}

/** what the gear in the header opens: the recorder switch, hidden games and deleting history */
export function TrackingMenu({
  enabled,
  onEnabled,
  running,
  supported,
  onStart,
  games,
  hidden,
  onHidden,
  onDelete,
  hasData,
  since,
  gamesSince,
}: Tracking) {
  const [confirm, setConfirm] = useState(false);
  const nHidden = games.filter((g) => hidden.has(g.id)).length;
  return (
    <div className="pt-menu">
      <div className="pt-menu-row">
        <div>
          <b>Track playtime</b>
          <span>Notes which game is in front and who is in your call. Stays on this PC.</span>
        </div>
        <Toggle checked={enabled !== false} disabled={enabled === null} onChange={onEnabled} aria-label="Track playtime" />
      </div>
      <div className="pt-menu-row pt-menu-rec">
        <div>
          <b>
            <i className={running ? "on" : running === false ? "off" : ""} />
            Setsu Recorder {!supported ? "can't run here" : running ? "is running" : running === false ? "is not running" : ""}
          </b>
          <span>Playtime is logged by the recorder, so it only counts while the recorder runs. It does not have to be recording clips.</span>
        </div>
        {running === false && supported ? (
          <button type="button" className="btn" onClick={onStart}>
            Start
          </button>
        ) : null}
      </div>
      <div className="pt-menu-head">
        <b>Games</b>
        <span>{nHidden ? `${nHidden} hidden` : "all shown"}</span>
      </div>
      <div className="pt-menu-games">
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
      <div className="pt-menu-row pt-menu-danger">
        {confirm ? (
          <>
            <div>
              <b className="pt-danger">Delete all playtime history?</b>
              <span>Your clips are not touched. This cannot be undone.</span>
            </div>
            <span className="pt-btns">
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
            </span>
          </>
        ) : (
          <>
            <div>
              <b>Delete history</b>
              <span>
                {!since || !hasData
                  ? "Nothing stored"
                  : gamesSince && gamesSince.getTime() !== since.getTime()
                    ? `PC time since ${dlong(since)}, games since ${dlong(gamesSince)}`
                    : `Everything since ${dlong(since)}`}
              </span>
            </div>
            <button type="button" className="btn btn-danger" disabled={!hasData} onClick={() => setConfirm(true)}>
              Delete
            </button>
          </>
        )}
      </div>
    </div>
  );
}
