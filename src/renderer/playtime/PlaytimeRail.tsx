import { useMemo } from "react";
import { gameIconSrc, listIconUrl, markArtDead, useLibraryGames } from "../library/games";
import { useSettings } from "../settings/SettingsContext";
import { setView, usePlaytime, useView } from "./store";
import { hrs } from "./model";

/** the rail on the Playtime route: games by time played and people by time in calls, a click focuses the page */
export default function PlaytimeRail() {
  const { data } = usePlaytime(60_000);
  const view = useView();
  const lib = useLibraryGames();
  const { settings } = useSettings();
  const hidden = useMemo(() => new Set<string>((settings.playtimeHidden as string[] | undefined) ?? []), [settings.playtimeHidden]);

  const { games, people } = useMemo(() => {
    const g = new Map<string, { id: string; name: string; icon: string | null; min: number }>();
    for (const s of data?.games ?? []) {
      if (hidden.has(s.id)) continue;
      const cur = g.get(s.id);
      g.set(s.id, { id: s.id, name: s.name, icon: s.icon ?? cur?.icon ?? null, min: (cur?.min ?? 0) + (s.e - s.s) / 60_000 });
    }
    const p = new Map<string, { id: string; name: string; avatar: string | null; min: number }>();
    for (const c of data?.calls ?? []) {
      for (const x of c.who) p.set(x.id, { id: x.id, name: x.name, avatar: x.avatar, min: (p.get(x.id)?.min ?? 0) + (c.e - c.s) / 60_000 });
    }
    const sorted = [...p.values()].sort((a, b) => b.min - a.min);
    // the user is in every call, the top entry is always them
    return { games: [...g.values()].sort((a, b) => b.min - a.min), people: sorted.slice(1, 9) };
  }, [data, hidden]);

  return (
    <>
      <div className="rail-section rail-section-fixed rail-games rail-pt">
        <div className="rail-section-head">
          <span className="rail-section-title">Games</span>
          <span className="rail-section-count">({games.length})</span>
          {view.game ? (
            <button type="button" className="rail-pt-clear r-label" onClick={() => setView({ game: null })}>
              All
            </button>
          ) : null}
        </div>
        <div className={`rail-games-wrap${games.length > 9 ? " more" : ""}`}>
          <div className="rail-collections rail-games-list">
            {games.map((g) => {
              const libGame = lib.find((x) => x.id === g.id);
              const src = listIconUrl(g.icon) ?? (libGame ? gameIconSrc(libGame) : null);
              const on = view.game === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  data-rail-tip={g.name}
                  className={`rail-collection${on ? " active" : ""}`}
                  onClick={() => setView({ game: on ? null : g.id })}
                >
                  {src ? <img className="rail-game-icon" src={src} alt="" loading="lazy" draggable={false} onError={() => markArtDead(src)} /> :<span className="rail-game-icon blank" aria-hidden="true" />}
                  <span className="rail-label">{g.name}</span>
                  <span className="rail-collection-count r-label">{hrs(g.min)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {people.length > 0 && (
        <div className="rail-section rail-section-fixed rail-pt">
          <div className="rail-section-head">
            <span className="rail-section-title">People</span>
            {view.person ? (
              <button type="button" className="rail-pt-clear r-label" onClick={() => setView({ person: null })}>
                All
              </button>
            ) : null}
          </div>
          <div className="rail-collections">
            {people.map((p) => {
              const on = view.person === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  data-rail-tip={p.name}
                  className={`rail-collection${on ? " active" : ""}`}
                  onClick={() => setView({ person: on ? null : p.id })}
                >
                  {p.avatar ? <img className="rail-game-icon rail-pt-avatar" src={p.avatar} alt="" loading="lazy" draggable={false} /> : <span className="rail-game-icon blank rail-pt-avatar" aria-hidden="true" />}
                  <span className="rail-label">{p.name}</span>
                  <span className="rail-collection-count r-label">{hrs(p.min)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
