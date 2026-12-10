import { useMemo } from "react";
import { gameIconSrc, getGameOfClip, markArtDead, useGamesVersion, useLibraryGames } from "../library/games";
import type { UseLibraryFilter } from "../library/useLibraryFilter";
import type { LocalClip } from "../library/types";

const WEEK = 7 * 86_400_000;
const WEEKS = 8;

interface Activity {
  newest: number;
  /** clips per week, oldest first, the last bar is this week */
  weeks: number[];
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
            const peak = a ? Math.max(1, ...a.weeks) : 1;
            const tip = a?.newest ? `${g.name}, last clip ${ago(now - a.newest)}` : g.name;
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
                {a && a.weeks.some(Boolean) ? (
                  <span className="rail-game-strip r-label" aria-hidden="true">
                    {a.weeks.map((n, i) => (
                      <i key={i} className={n ? undefined : "none"} style={n ? { height: `${Math.max(3, Math.round((n / peak) * 11))}px` } : undefined} />
                    ))}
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
