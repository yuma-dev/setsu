import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { useObserve } from "./visibility";
import { useHover } from "./hoverContext";
import { useSelection } from "./selectionContext";
import { onRenameRequest, useRename } from "./renameContext";
import { useFavorite } from "./favoriteContext";
import { useWatchedMark, type WatchedMark } from "./lastOpened";
import { NewTabLabel, NewTabLine } from "./NewTab";
import { absoluteTime, relativeTime } from "./time";
import { getCachedGameIcon, loadGameIcon, watchGameIcon, type GameIcon } from "./gameIcon";
import ParticipantAvatars from "./ParticipantAvatars";
import { learnThumbColor, thumbColor } from "./thumbColors";
import { listIconUrl } from "./games";
import { Layers2, Star } from "lucide-react";
import { useHasOverlap } from "../storage/overlaps";
import Tooltip from "../ui/Tooltip";
import type { LocalClip } from "./types";
import fallbackUrl from "../../../assets/fallback-image.jpg";

interface ClipCardProps {
  clip: LocalClip;
  thumbnailPath: string | null;
  grayscaleIcons: boolean;
  showNewIndicators: boolean;
  mediaOverlay?: ReactNode;
  nameEditor?: ReactNode;
}

function ClipCard({ clip, thumbnailPath, grayscaleIcons, showNewIndicators, mediaOverlay, nameEditor }: ClipCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const observe = useObserve();
  const hover = useHover();
  const selection = useSelection();
  const rename = useRename();
  const setFavorite = useFavorite();
  const overlaps = useHasOverlap(clip.originalName);
  const watched = useWatchedMark(clip.originalName);
  const isNew = showNewIndicators && Boolean(clip.isNewSinceLastSession);
  const [errored, setErrored] = useState(false);
  const [editing, setEditing] = useState(false);
  const [icon, setIcon] = useState<GameIcon | null>(() => getCachedGameIcon(clip.originalName) ?? null);
  const editRef = useRef<HTMLInputElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const mountedAt = useRef(performance.now());

  useEffect(() => {
    if (editing && editRef.current) {
      editRef.current.focus();
      editRef.current.select();
    }
  }, [editing]);

  useEffect(() => (rename && !nameEditor ? onRenameRequest(clip.originalName, () => setEditing(true)) : undefined), [rename, nameEditor, clip.originalName]);

  // Register with the shared visibility observer (toggles .cv-offscreen), and
  // re-apply the selected class if this card (re)mounts while selected.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (selection?.isSelected(clip.originalName)) el.classList.add("selected");
    return observe ? observe(el) : undefined;
  }, [observe, selection, clip.originalName]);

  // Resolve the game/application icon (cached + deduped at module scope).
  useEffect(() => {
    if (icon) return;
    let alive = true;
    void loadGameIcon(clip.originalName).then((res) => {
      // Most clips resolve to "no icon", skip the state update/re-render unless there's something to show.
      if (alive && (res.path || res.title || res.discord || res.game)) setIcon(res);
    });
    return () => {
      alive = false;
    };
  }, [clip.originalName, icon]);

  // the library backfill can name this clip's game after the icon was cached
  useEffect(
    () =>
      watchGameIcon(clip.originalName, () => {
        void loadGameIcon(clip.originalName).then(setIcon);
      }),
    [clip.originalName],
  );

  // no image until there is one: the card's colour (or the neutral block) stands in, never a loading gif
  const src = errored ? fallbackUrl : thumbnailPath ? `file://${thumbnailPath}` : null;
  const ph = thumbColor(clip.originalName);

  // a load that landed before this effect still has to show the image
  useEffect(() => {
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth) img.classList.add("ph-in");
  }, []);
  // the exe icon clipdip saved, else the matched game's art (backfilled clips have no exe icon)
  const iconSrc = icon?.path ? `file://${icon.path}` : listIconUrl(icon?.game?.icon_url);
  const visibleTags = clip.tags.slice(0, 3);
  const extraTags = clip.tags.slice(3);

  return (
    <div
      className={`clip-item${isNew ? " is-new" : ""}`}
      ref={ref}
      data-original-name={clip.originalName}
      onMouseEnter={() => {
        if (ref.current && hover) hover.enter(ref.current, clip);
      }}
      onMouseLeave={() => {
        if (hover) hover.leave();
      }}
      onClick={(e) => selection?.onCardClick(e, clip)}
      onContextMenu={(e) => selection?.onCardContextMenu(e, clip)}
      draggable={Boolean(selection) && !editing}
      onDragStart={(e) => selection?.onCardDragStart(e, clip)}
      style={ph ? ({ "--ph": ph } as React.CSSProperties) : undefined}
    >
      <div className="clip-item-media-container">
        {src ? (
        <img
          key={src}
          src={src}
          alt={clip.customName}
          draggable={false}
          loading="lazy"
          decoding="async"
          ref={imgRef}
          onLoad={(e) => {
            const img = e.currentTarget;
            // cached thumbnails on a remount just appear; only one that kept you waiting fades in
            if (!img.classList.contains("ph-in") && performance.now() - mountedAt.current > 80) img.classList.add("ph-fade");
            img.classList.add("ph-in");
            learnThumbColor(clip.originalName, img);
          }}
          onError={() => {
            if (thumbnailPath && !errored) setErrored(true);
          }}
        />
        ) : null}
        {/* Imperative hover-preview <video> mounts here (display:contents). */}
        <div className="clip-preview-mount" />
        {mediaOverlay}
        {icon?.discord ? (
          <ParticipantAvatars discord={icon.discord} clipCreatedAt={clip.createdAt} />
        ) : null}
        {overlaps ? (
          <span className="clip-overlap-mark" title="Shares footage with another save. Right-click to merge them.">
            <Layers2 size={12} strokeWidth={2.2} />
            <span>Overlap</span>
          </span>
        ) : null}
        {setFavorite ? (
          <button
            type="button"
            className={`clip-fav${clip.isFavorite ? " on" : ""}`}
            aria-label={clip.isFavorite ? "Remove from favorites" : "Add to favorites"}
            aria-pressed={Boolean(clip.isFavorite)}
            title={clip.isFavorite ? "Remove from favorites" : "Add to favorites"}
            onClick={(e) => {
              // the card's own click would open the player or change the selection
              e.stopPropagation();
              setFavorite([clip.originalName], !clip.isFavorite);
            }}
          >
            <Star size={14} strokeWidth={2.2} fill={clip.isFavorite ? "currentColor" : "none"} />
          </button>
        ) : null}
        {isNew ? <NewTabLine /> : null}
      </div>
      {isNew ? <NewTabLabel /> : null}

      <div className="clip-foot">
        <div className="clip-info">
          {nameEditor ?? (editing ? (
            <input
              ref={editRef}
              className="clip-name clip-name-edit"
              defaultValue={clip.customName}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.currentTarget.value = clip.customName; // revert so blur skips the save
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                const value = e.currentTarget.value.trim();
                setEditing(false);
                if (rename && value && value !== clip.customName) {
                  void rename(clip.originalName, value);
                }
              }}
            />
          ) : (
            <p
              className="clip-name"
              title={clip.customName}
              onClick={(e) => {
                // Click the title to rename; don't open the player.
                e.stopPropagation();
                if (rename) setEditing(true);
              }}
            >
              {clip.customName}
            </p>
          ))}

          <div className="clip-meta-row">
            <span className="clip-time" title={absoluteTime(clip.createdAt)}>
              {relativeTime(clip.createdAt)}
            </span>
            {visibleTags.map((tag) => (
              <span className="tag" key={tag} title={tag}>
                {tag}
              </span>
            ))}
            {extraTags.length > 0 ? (
              <Tooltip label={extraTags.join(", ")}>
                <span className="tag more-tags">+{extraTags.length}</span>
              </Tooltip>
            ) : null}
            {watched ? <WatchedChip mark={watched} /> : null}
          </div>
        </div>

        {iconSrc ? (
          <span className="clip-game" title={icon?.game?.name ?? icon?.title ?? undefined}>
            <img
              className={grayscaleIcons ? "grayscale" : undefined}
              src={iconSrc}
              alt=""
              draggable={false}
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}

function clock(sec: number): string {
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** where the last closed clip stopped, the pie is the share watched */
function WatchedChip({ mark }: { mark: WatchedMark }) {
  const pct = Math.min(100, (mark.at / mark.duration) * 100);
  // only the close that set it plays the entrance, a windowed row remounting later shows it settled
  const fresh = performance.now() - mark.since < 2500;
  return (
    <span className={`clip-watched${fresh ? " fresh" : ""}`} title={`Stopped at ${clock(mark.at)} of ${clock(mark.duration)}`}>
      <svg className="clip-watched-pie" viewBox="0 0 12 12" aria-hidden="true">
        <circle cx="6" cy="6" r="4.5" pathLength={100} />
        <circle cx="6" cy="6" r="4.5" pathLength={100} strokeDasharray={`${pct} 100`} />
      </svg>
      Watched {clock(mark.at)}
    </span>
  );
}

export default memo(ClipCard);
