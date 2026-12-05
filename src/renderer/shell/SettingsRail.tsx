import { useEffect, useMemo, useRef, useState } from "react";
import { Command } from "cmdk";
import { ArrowLeft, Search, X } from "lucide-react";
import { ALL_SECTIONS, NAV_GROUPS, openSection, useSettingsNav } from "../settings/nav";
import { loadSettingsIndex, searchSettings, type SearchHit } from "../settings/search";
import { useLiveExtensions } from "../settings/sections/discord/useDiscordSettings";
import { routes, type Route } from "../routes";
import { useUnreadCount } from "../messages/useUnread";

/** the rail while settings is open: back, settings search, the sections */
export default function SettingsRail({ back, onBack }: { back: Route; onBack: () => void }) {
  const { section } = useSettingsNav();
  const unread = useUnreadCount();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState("");
  const [indexed, setIndexed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const searching = query.trim().length > 0;
  // the section sources are read on the first search, hits from the hand list show meanwhile
  useEffect(() => {
    if (searching && !indexed) void loadSettingsIndex().then(() => setIndexed(true));
  }, [searching, indexed]);
  // game names only load once someone searches, the list costs a clipdip call
  const { extensions, games } = useLiveExtensions(query.trim().length > 0);
  const liveGames = useMemo(
    () =>
      (extensions ?? [])
        .filter((e) => e.listed)
        .flatMap((e) => [{ id: e.id, name: e.name }, ...e.game_ids.map((g) => ({ id: e.id, name: games[g]?.name ?? "" }))])
        .filter((g, i, all) => g.name && all.findIndex((x) => x.name === g.name) === i),
    [extensions, games],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const hits = useMemo(() => searchSettings(query, liveGames), [query, liveGames, indexed]);
  const keyOf = (h: SearchHit) => `${h.section}:${h.title ?? h.game?.name ?? ""}`;
  // cmdk keeps its own pick; a new query starts on the best hit again
  useEffect(() => setPicked(hits[0] ? keyOf(hits[0]) : ""), [hits]);

  // ctrl+k (or ctrl+f) jumps to the search while settings is open
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "f")) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const pick = (h: SearchHit) => {
    openSection(h.section, h.game ? { game: h.game.id } : h.title ? { title: h.title, query: query.trim() } : undefined);
    setQuery("");
    input.current?.blur();
  };
  const backLabel = routes.find((r) => r.id === back)?.label ?? "Library";

  return (
    <>
      <button type="button" className="rail-item settings-back" data-rail-tip={`Back to ${backLabel}`} onClick={onBack}>
        <span className="r-ico">
          <ArrowLeft size={17} />
        </span>
        <span className="rail-label">{backLabel}</span>
      </button>

      {/* cmdk owns the list keys (arrows, enter, scrolling the pick into view); the ranking is ours */}
      <Command className="settings-cmd" shouldFilter={false} loop value={picked} onValueChange={setPicked} label="Search settings">
      <label className="r-search settings-search" data-rail-tip="Search settings">
        <span className="r-ico">
          <Search size={16} />
        </span>
        <div className="r-search-field">
          <Command.Input
            ref={input}
            className="r-label settings-search-input"
            value={query}
            spellCheck={false}
            placeholder="Search settings"
            onValueChange={setQuery}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              e.preventDefault();
              setQuery("");
            }}
          />
        </div>
        {query ? (
          <button type="button" className="settings-search-clear r-label" aria-label="Clear" onClick={() => setQuery("")}>
            <X size={13} />
          </button>
        ) : (
          <kbd className="settings-search-kbd r-label">Ctrl K</kbd>
        )}
      </label>

      <nav className="rail-nav settings-rail-nav" aria-label="Settings sections">
        {query ? (
          <Command.List className="settings-hits">
            {hits.map((h) => {
              const s = ALL_SECTIONS.find((x) => x.id === h.section)!;
              const Icon = s.icon;
              const groupLabel = NAV_GROUPS.find((g) => g.items.includes(s))?.label;
              const where = `${groupLabel === "Recorder" ? "Recorder " : ""}${s.label}`;
              return (
                <Command.Item key={keyOf(h)} value={keyOf(h)} className="rail-item settings-hit" onSelect={() => pick(h)}>
                  <span className="r-ico">
                    <Icon size={16} />
                  </span>
                  <span className="settings-hit-text r-label">
                    <b>{h.game?.name ?? h.title ?? s.label}</b>
                    <small>{h.game ? "Discord, live game details" : h.description ? <Marked text={h.description} query={query} /> : h.title ? where : s.blurb}</small>
                  </span>
                </Command.Item>
              );
            })}
            <Command.Empty className="settings-hit-empty r-label">Nothing called that</Command.Empty>
          </Command.List>
        ) : (
          NAV_GROUPS.map((group, gi) => (
            <div key={group.label ?? gi} className="settings-rail-group">
              {group.label ? <div className="settings-rail-label r-label">{group.label}</div> : null}
              {group.items.map(({ id, label, icon: Icon }) => {
                const active = section === id;
                return (
                  <button
                    key={id}
                    type="button"
                    data-rail-tip={group.label === "Recorder" ? `Recorder ${label}` : label}
                    className={`rail-item${active ? " active" : ""}`}
                    onClick={() => openSection(id)}
                  >
                    {active ? <span className="rail-item-mark" aria-hidden="true" /> : null}
                    <span className="r-ico">
                      <Icon size={16} />
                      {id === "whatsnew" && unread > 0 ? <span className="rail-unread-dot" aria-label="unread" /> : null}
                    </span>
                    <span className="rail-label">{label}</span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </nav>
      </Command>
    </>
  );
}

/** the description with the searched words marked, cut to start near the first one */
function Marked({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  const at = text.toLowerCase().indexOf(q);
  if (!q || at < 0) return <>{text}</>;
  const from = at > 24 ? text.lastIndexOf(" ", at - 12) + 1 : 0;
  return (
    <>
      {from > 0 ? "..." : ""}
      {text.slice(from, at)}
      <mark>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}
