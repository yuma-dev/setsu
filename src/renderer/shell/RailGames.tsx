import { useMemo } from "react";
import { gameIconSrc, getGameOfClip, markArtDead, useGamesVersion, useLibraryGames } from "../library/games";
import { usePlaytime, weeklyPlay } from "../playtime/store";
import { useSettings } from "../settings/SettingsContext";
import type { UseLibraryFilter } from "../library/useLibraryFilter";
import type { LocalClip } from "../library/types";

const WEEK = 7 * 86_400_000;
const WEEKS = 8;

interface Activity {
  newest: number;
  /** clips per week, oldest first, the last bar is this week */
  weeks: number[];
}

/** playtime behind the clip bars, both in clips: play is scaled by the library's clips per hour */
interface Ghost {
  /** per week, null before playtime history starts */
  bars: (number | null)[];
  minutes: number;
  last: number;
}

function age(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return "now";
  if (h < 24) return `${Math.floor(h)}h`;
  const d = h / 24;
  if (d < 14) return `${Math.floor(d)}d`;
  if (d < 63) return `${Math.floor(d / 7)}w`;
  if (d < 365) return `${Math.floor(d / 30.4)}mo`;
  return `${Math.floor(d / 365)}y`;
}

function ago(ms: number): string {
  const d = Math.floor(ms / 86_400_000);
  if (d < 1) return "today";
  if (d === 1) return "yesterday";
  if (d < 60) return `${d} days ago`;
  const m = Math.floor(d / 30.4);
  return m < 24 ? `${m} months ago` : `${Math.floor(d / 365)} years ago`;
}

/** games the library's clips are from, most clipped first; a click filters the grid to one */
export default function RailGames({ filter, clips }: { filter: UseLibraryFilter; clips: LocalClip[] }) {
  const games = useLibraryGames();
  const version = useGamesVersion();

  // one pass over the library per clip list or game map change, not per render
  const activity = useMemo(() => {
    const byClip = getGameOfClip();
    const now = Date.now();
    const out = new Map<string, Activity>();
    for (const c of clips) {
      const id = byClip.get(c.originalName);
      if (!id) continue;
      let a = out.get(id);
      if (!a) out.set(id, (a = { newest: 0, weeks: new Array<number>(WEEKS).fill(0) }));
      if (c.createdAt > a.newest) a.newest = c.createdAt;
      const w = Math.floor((now - c.createdAt) / WEEK);
      if (w >= 0 && w < WEEKS) a.weeks[WEEKS - 1 - w]++;
    }
    return out;
    // version: the game map behind getGameOfClip changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clips, version]);

  // the rail is up from boot, the first read waits for the library to settle
  const { data } = usePlaytime(5 * 60_000, 8000);
  const { settings } = useSettings();
  const hidden = settings.playtimeHidden as string[] | undefined;
  const ghosts = useMemo(() => {
    const out = new Map<string, Ghost>();
    if (!data || !data.games.length) return out;
    const now = Date.now();
    const skip = new Set(hidden ?? []);
    const play = weeklyPlay(data, now, WEEKS);
    const since = data.gamesSince ?? Math.min(...data.games.map((g) => g.s));
    const tracked = Array.from({ length: WEEKS }, (_, i) => now - (WEEKS - 1 - i) * WEEK > since);
    let hours = 0;
    let clipsIn = 0;
    for (const [id, mins] of play) {
      if (skip.has(id)) continue;
      const a = activity.get(id);
      mins.forEach((v, i) => {
        if (!tracked[i]) return;
        hours += v / 60;
        if (v > 0) clipsIn += a?.weeks[i] ?? 0;
      });
    }
    const rate = hours > 0 && clipsIn > 0 ? clipsIn / hours : 0;
    const last = new Map<string, number>();
    for (const g of data.games) last.set(g.id, Math.max(last.get(g.id) ?? 0, g.e));
    for (const [id, mins] of play) {
      if (skip.has(id)) continue;
      // no clips anywhere to set a rate: play gets the row's clip peak, or 4 bars worth
      const peakClips = Math.max(1, ...(activity.get(id)?.weeks ?? [1]));
      const peakMin = Math.max(1, ...mins);
      out.set(id, {
        bars: mins.map((v, i) => (tracked[i] ? (rate ? (v / 60) * rate : (v / peakMin) * peakClips) : null)),
        minutes: mins.reduce((x, y) => x + y, 0),
        last: last.get(id) ?? 0,
      });
    }
    return out;
  }, [data, activity, hidden]);

  if (games.length === 0) return null;
  const now = Date.now();

  return (
    <div className="rail-section rail-section-fixed rail-games">
      <div className="rail-section-head">
        <span className="rail-section-title">Games</span>
        <span className="rail-section-count">({games.length})</span>
      </div>
      {/* four rows tall, the rest scrolls under a fade like the tag list */}
      <div className={`rail-games-wrap${games.length > 4 ? " more" : ""}`}>
        <div className="rail-collections rail-games-list">
          {games.map((g) => {
            const src = gameIconSrc(g);
            const isActive = filter.game === g.id;
            const a = activity.get(g.id);
            const gh = ghosts.get(g.id);
            const peak = Math.max(1, ...(a?.weeks ?? []), ...(gh?.bars.map((b) => b ?? 0) ?? []));
            const bar = (v: number) => `${Math.max(2, Math.round((v / peak) * 11))}px`;
            const played = gh && gh.minutes >= 1 ? `, ${Math.round(gh.minutes / 6) / 10}h played in ${WEEKS} weeks` : "";
            const tip = a?.newest ? `${g.name}, last clip ${ago(now - a.newest)}${played}` : `${g.name}${played}`;
            return (
              <button
                key={g.id}
                type="button"
                data-rail-tip={tip}
                title={tip}
                className={`rail-collection${isActive ? " active" : ""}`}
                onClick={() => filter.setGame(isActive ? null : g.id)}
              >
                {src ? (
                  <img className="rail-game-icon" src={src} alt="" loading="lazy" draggable={false} onError={() => markArtDead(src)} />
                ) : (
                  <span className="rail-game-icon blank" aria-hidden="true" />
                )}
                <span className="rail-label">{g.name}</span>
                {a?.newest ? (
                  <span className="rail-game-age r-label" aria-hidden="true">
                    {age(now - a.newest)}
                  </span>
                ) : null}
                {(a && a.weeks.some(Boolean)) || gh?.minutes ? (
                  <span className="rail-game-strip r-label" aria-hidden="true">
                    {Array.from({ length: WEEKS }, (_, i) => {
                      const n = a?.weeks[i] ?? 0;
                      const p = gh?.bars[i] ?? 0;
                      return (
                        <span key={i}>
                          {p > 0 ? <b style={{ height: bar(p) }} /> : null}
                          {n ? <i style={{ height: bar(n) }} /> : null}
                          {p > 0 ? <u style={{ bottom: `calc(${bar(p)} - 1.5px)` }} /> : null}
                        </span>
                      );
                    })}
                  </span>
                ) : null}
                <span className="rail-collection-count r-label">{g.count}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
