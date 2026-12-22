import { lazy, memo, Suspense, useCallback, useMemo, useState } from "react";
import { CircleDashed, Layers, Scissors, Sparkles, Star } from "lucide-react";
import { routes, type Route } from "../routes";
import { useToast } from "../ui/Toast";
import { useProfile } from "./useProfile";
import { useClipsFolderSize, formatBytes } from "./useClipsFolderSize";
import RailTags from "./RailTags";
import RailGames from "./RailGames";
import RailProfile from "./RailProfile";
import RailSearch from "./RailSearch";
import SettingsRail from "./SettingsRail";
import UpdatePill from "./UpdatePill";
import RecapPill from "./RecapPill";
import AnalysisPill from "./AnalysisPill";
import { useUnreadCount } from "../messages/useUnread";
import FeedRailFilters from "../feed/FeedRailFilters";
import PlaytimeRail from "../playtime/PlaytimeRail";
// mix code stays out of the boot bundle
const MixRail = lazy(() => import("../mix/MixRail"));
import type { UseLibraryFilter } from "../library/useLibraryFilter";
import type { Collection } from "../library/filter";
import type { LocalClip } from "../library/types";

interface SidebarProps {
  route: Route;
  /** differs from `route` when an online overlay (a profile page) is open, so Feed stays active */
  activeRoute: Route;
  onNavigate: (route: Route) => void;
  clips: LocalClip[];
  filter: UseLibraryFilter;
  /** hover-to-expand rail */
  dynamic: boolean;
  collapsed: boolean;
  /** where the settings rail's back button goes */
  backRoute?: Route;
}

const COLLECTIONS: { id: Collection; label: string; icon: typeof Layers }[] = [
  { id: "all", label: "All clips", icon: Layers },
  { id: "new", label: "New", icon: Sparkles },
  { id: "favorites", label: "Favorites", icon: Star },
  { id: "untagged", label: "Untagged", icon: CircleDashed },
  { id: "trimmed", label: "Trimmed", icon: Scissors },
];

const WEEK_MS = 7 * 86_400_000;

// 300px primary surface per design handoff
function Sidebar({
  route,
  activeRoute,
  onNavigate,
  clips,
  filter,
  dynamic,
  collapsed,
  backRoute = "library",
}: SidebarProps) {
  const openMix = useCallback(() => onNavigate("mix"), [onNavigate]);
  const toast = useToast();
  const unread = useUnreadCount();
  // feed needs a Setsu login, logged out it isn't in the nav at all
  const { connected, verifying } = useProfile();
  const feedHidden = !connected && !verifying;

  const counts = useMemo(() => {
    const now = Date.now();
    let week = 0;
    let untagged = 0;
    let trimmed = 0;
    let isNew = 0;
    let favorites = 0;
    for (const c of clips) {
      if (now - c.createdAt <= WEEK_MS) week++;
      if (c.tags.length === 0) untagged++;
      if (c.isTrimmed) trimmed++;
      if (c.isNewSinceLastSession) isNew++;
      if (c.isFavorite) favorites++;
    }
    return { total: clips.length, week, untagged, trimmed, isNew, favorites };
  }, [clips]);

  // clip-folder disk usage, lazily fetched and refreshed slowly; nothing depends on it
  const folderBytes = useClipsFolderSize();

  // tooltip is a fixed sibling positioned from the hovered row's rect (rail clips overflow);
  // delegated for every row
  const [tip, setTip] = useState<{ label: string; y: number } | null>(null);
  const onRailOver = useCallback(
    (e: React.MouseEvent) => {
      if (!collapsed) return;
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-rail-tip]");
      if (!el) {
        setTip(null);
        return;
      }
      const label = el.getAttribute("data-rail-tip") ?? "";
      const r = el.getBoundingClientRect();
      const y = r.top + r.height / 2;
      setTip((prev) => (prev && prev.label === label && prev.y === y ? prev : { label, y }));
    },
    [collapsed],
  );

  const collectionCount = (id: Collection) => {
    switch (id) {
      case "new":
        return counts.isNew;
      case "favorites":
        return counts.favorites;
      case "untagged":
        return counts.untagged;
      case "trimmed":
        return counts.trimmed;
      default:
        return counts.total;
    }
  };

  return (
    <>
    <aside
      className={`rail${dynamic ? " dynamic" : ""}${collapsed ? " collapsed" : ""}`}
      onMouseOver={onRailOver}
      onMouseLeave={() => setTip(null)}
    >
      {route === "settings" ? (
        /* settings takes over the rail: its sections replace the app nav, the page gets the width */
        <SettingsRail back={backRoute} onBack={() => onNavigate(backRoute)} />
      ) : (
        <>
          <RailSearch filter={filter} clips={clips} />

          <nav className="rail-nav">
            {routes.map(({ id, label, icon: Icon, disabled }) => {
              if (id === "mix" && !window.setsuMix && !window.mixStudy) return null;
              if (id === "feed" && feedHidden) return null;
              const tip = disabled ? `${label} (soon)` : label;
              const active = activeRoute === id;
              return (
                <button
                  key={id}
                  type="button"
                  data-rail-tip={tip}
                  data-nav={id}
                  className={`rail-item${active ? " active" : ""}${disabled ? " soon" : ""}`}
                  onClick={() => {
                    if (disabled) toast.show(`${label} is coming soon`);
                    else onNavigate(id);
                  }}
                >
                  {active ? <span className="rail-item-mark" aria-hidden="true" /> : null}
                  <span className="r-ico">
                    <Icon size={17} />
                    {id === "settings" && unread > 0 ? <span className="rail-unread-dot" aria-label="unread" /> : null}
                  </span>
                  <span className="rail-label">{label}</span>
                  {id === "library" ? <span className="rail-count-pill r-label">{counts.total}</span> : null}
                  {disabled ? <span className="rail-soon r-label">soon</span> : null}
                </button>
              );
            })}
          </nav>

          <div className="rail-divider" />

          {route === "feed" ? (
            /* feed route: contextual filters replace the library sections */
            <FeedRailFilters />
          ) : route === "mix" ? (
            <div className="rail-fill">
              <Suspense fallback={null}>{window.setsuMix && <MixRail />}</Suspense>
            </div>
          ) : route === "playtime" ? (
            <div className="rail-fill">
              <PlaytimeRail />
            </div>
          ) : (
            <>
              {/* collections stay pinned; only the tag list below scrolls */}
              <div className="rail-section rail-section-fixed">
                <div className="rail-section-head">
                  <span className="rail-section-title">Collections</span>
                </div>
                <div className="rail-collections">
                  {COLLECTIONS.map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      data-rail-tip={label}
                      className={`rail-collection${filter.collection === id ? " active" : ""}`}
                      onClick={() => filter.setCollection(id)}
                    >
                      <span className="r-ico">
                        <Icon size={15} />
                      </span>
                      <span className="rail-label">{label}</span>
                      <span className="rail-collection-count r-label">{collectionCount(id)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <RailGames filter={filter} clips={clips} />

              <RailTags filter={filter} />

              <div className="rail-stats r-extra">
                <div className="rail-stat">
                  <div className="rail-stat-figure">{counts.total}</div>
                  <div className="rail-stat-label">clips</div>
                </div>
                <div className="rail-stat">
                  <div className="rail-stat-figure accent">{counts.week}</div>
                  <div className="rail-stat-label">this week</div>
                </div>
                <div className="rail-stat">
                  <div className="rail-stat-figure">{folderBytes == null ? "—" : formatBytes(folderBytes)}</div>
                  <div className="rail-stat-label">on disk</div>
                </div>
              </div>
            </>
          )}
        </>
      )}

      {/* only renders once __recap() turned it on; after the recap was seen, only in settings */}
      <RecapPill inSettings={route === "settings"} />
      {/* the update while one is available or in flight, a ko-fi link otherwise */}
      <UpdatePill inMix={route === "mix"} openMix={openMix} />
      {/* only renders during the one-time library listen */}
      <AnalysisPill />

      <RailProfile />
    </aside>

    {collapsed && tip ? (
      <div className="rail-fly-tip" style={{ top: tip.y }} role="tooltip">
        {tip.label}
      </div>
    ) : null}
    </>
  );
}

export default memo(Sidebar);
