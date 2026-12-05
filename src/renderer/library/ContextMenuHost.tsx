import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AudioLines,
  Ban,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  Copy,
  ExternalLink,
  Eye,
  FileVideo,
  FolderOpen,
  Gamepad2,
  Info,
  Merge,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Star,
  StarOff,
  Tag,
  Trash2,
  Type,
  Upload,
} from "lucide-react";
import ContextMenu from "../ui/ContextMenu";
import { MenuDivider, MenuItem, MenuList } from "../ui/Menu";
import { useToast } from "../ui/Toast";
import { useConfirm } from "../ui/ConfirmDialog";
import { exportClipToClipboard, exportClipWithFileSelection } from "../player/playerExport";
import { hideExportProgress, showExportProgress } from "../player/exportToast";
import { formatBytes, formatDuration } from "../storage/jobs";
import type { LocalClip } from "./types";
import { mergePair, pairsFor } from "../storage/overlaps";
import { getGameOfClip, getLibraryGames, listIconUrl } from "./games";
import { getCachedGameIcon } from "./gameIcon";
import { relativeTime } from "./time";
import { requestRename } from "./renameContext";
import ClipProperties from "./ClipProperties";
import type { ClipProperties as FileProps, GameSearchResult } from "../../types/clips";

/** what the library's keys can run without opening the menu (ClipGrid's key handler) */
export type ClipAction = "open" | "rename" | "properties" | "copy" | "favorite" | "delete";

export interface ContextMenuHandle {
  /** With `selection` > 1 clip, menu switches to bulk mode: actions apply to all. `panel` opens
   * straight into a submenu, `above` grows it upward from y (the selection bar) */
  open(x: number, y: number, clip: LocalClip, selection?: LocalClip[], panel?: "tags" | "game", above?: boolean): void;
  run(action: ClipAction, targets: LocalClip[]): void;
}

interface ContextMenuHostProps {
  onDeleted: (originalName: string) => void;
  /** a delete undone inside its toast's window */
  onRestored: (clips: LocalClip[]) => void;
  /** Persist + propagate a clip's tag list (drives the "Manage tags" panel). */
  setClipTags: (originalName: string, tags: string[]) => void;
  setFavorite: (names: string[], favorite: boolean) => void;
  markClipsWatched: (names: string[]) => void;
  markClipsNew: (names: string[]) => void;
  /** Assignable global tags, in display order. */
  globalTags: string[];
  /** Create a brand-new global tag. */
  addGlobalTag: (tag: string) => void;
  thumbnailFor: (originalName: string) => string | null;
}

type View = "root" | "tags" | "game" | "export" | "copy";

type Info =
  | { kind: "one"; props: FileProps | null }
  | { kind: "many"; size: number; duration: number | null }
  | null;

function SubmenuItem({
  icon,
  children,
  open,
  onOpen,
}: {
  icon: ReactNode;
  children: ReactNode;
  open: boolean;
  /** `now` for a click, a hover waits for the pointer to settle */
  onOpen: (anchor: HTMLElement, now: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={open}
      className={`menu-item ctx-submenu${open ? " open" : ""}`}
      onClick={(e) => onOpen(e.currentTarget, true)}
      onPointerEnter={(e) => onOpen(e.currentTarget, false)}
    >
      <span className="menu-icon">{icon}</span>
      <span className="menu-label">{children}</span>
      <ChevronRight size={14} className="ctx-submenu-caret" />
    </button>
  );
}

function PanelHead({ children, onBack }: { children: ReactNode; onBack: () => void }) {
  return (
    <button type="button" className="ctx-tags-head" onClick={onBack}>
      <ChevronLeft size={14} />
      <span>{children}</span>
    </button>
  );
}

/** 1440p60, the way people say it */
function shortVideo(p: FileProps | null): string | null {
  const v = p?.video;
  if (!v?.height) return null;
  return `${v.height}p${v.fps ? Math.round(v.fps) : ""}`;
}

function gameName(name: string): string | null {
  const id = getGameOfClip().get(name);
  const fromList = id ? getLibraryGames().find((g) => g.id === id)?.name : undefined;
  return fromList ?? getCachedGameIcon(name)?.game?.name ?? null;
}

/**
 * Isolated context-menu host: own open/position/clip state so opening it does
 * NOT re-render the (2000-card) grid; cards trigger it via the ref handle.
 */
const ContextMenuHost = forwardRef<ContextMenuHandle, ContextMenuHostProps>(function ContextMenuHost(
  { onDeleted, onRestored, setClipTags, setFavorite, markClipsWatched, markClipsNew, globalTags, addGlobalTag, thumbnailFor },
  ref,
) {
  const [state, setState] = useState<{ x: number; y: number; clips: LocalClip[]; above?: boolean } | null>(null);
  const [view, setView] = useState<View>("root");
  // opened straight into a panel (the selection bar): the panel is the whole menu
  const [standalone, setStandalone] = useState(false);
  const [sideAnchor, setSideAnchor] = useState<HTMLElement | null>(null);
  const hoverTimer = useRef(0);
  const [info, setInfo] = useState<Info>(null);
  const openSeq = useRef(0);
  // kept after close so the modal doesn't blank during its exit animation
  const [propsClip, setPropsClip] = useState<LocalClip | null>(null);
  const [propsOpen, setPropsOpen] = useState(false);
  // Seeded on open for instant checkbox feedback, without waiting on the grid.
  const [tagMap, setTagMap] = useState<Map<string, Set<string>>>(new Map());
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [gameQuery, setGameQuery] = useState("");
  const [gameResults, setGameResults] = useState<GameSearchResult[]>([]);
  const gameSearchRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const { confirm } = useConfirm();

  useImperativeHandle(
    ref,
    () => ({
      open: (x, y, clip, selection, panel, above) => {
        const clips = selection && selection.length > 1 ? selection : [clip];
        setState({ x, y, clips, above });
        setView(panel ?? "root");
        setStandalone(Boolean(panel));
        setSideAnchor(null);
        window.clearTimeout(hoverTimer.current);
        if (panel === "tags") requestAnimationFrame(() => searchRef.current?.focus());
        if (panel === "game") requestAnimationFrame(() => gameSearchRef.current?.focus());
        setQuery("");
        setGameQuery("");
        setTagMap(new Map(clips.map((c) => [c.originalName, new Set(c.tags)])));
        // header facts load after the menu is up, a right-click never waits on the disk
        const seq = ++openSeq.current;
        if (clips.length === 1) {
          setInfo({ kind: "one", props: null });
          window.clips
            .getClipProperties(clip.originalName)
            .then((props) => seq === openSeq.current && setInfo({ kind: "one", props }))
            .catch(() => undefined);
        } else {
          setInfo(null);
          window.clips
            .getClipStats(clips.map((c) => c.originalName))
            .then(
              (s) =>
                seq === openSeq.current &&
                setInfo({ kind: "many", size: s.size, duration: s.missingDurations === 0 ? s.duration : null }),
            )
            .catch(() => undefined);
        }
      },
      run: (action, targets) => runRef.current(action, targets),
    }),
    [],
  );

  const close = () => {
    window.clearTimeout(hoverTimer.current);
    setState(null);
  };

  const focusPanel = (v: View) => {
    if (v === "tags") requestAnimationFrame(() => searchRef.current?.focus());
    if (v === "game") requestAnimationFrame(() => gameSearchRef.current?.focus());
  };
  // a click opens at once; a hover waits, longer while another panel is up so a diagonal move
  // toward it across other rows doesn't swap it out
  const openSide = (v: View, anchor: HTMLElement, now: boolean) => {
    window.clearTimeout(hoverTimer.current);
    if (view === v && sideAnchor === anchor) return;
    const show = () => {
      setView(v);
      setSideAnchor(anchor);
      setQuery("");
      setGameQuery("");
      focusPanel(v);
    };
    if (now) show();
    else hoverTimer.current = window.setTimeout(show, view === "root" ? 140 : 260);
  };
  const closeSide = () => {
    setView("root");
    setSideAnchor(null);
  };
  // resting on a plain row closes the panel, after the same grace as switching
  const onRootPointerOver = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest(".ctx-submenu")) return;
    window.clearTimeout(hoverTimer.current);
    if (view !== "root") hoverTimer.current = window.setTimeout(closeSide, 260);
  };
  // panels: a back head only when the panel is the whole menu, beside the root its row names it
  const back = () => (standalone ? close() : closeSide());
  // the handle is created once; the actions it calls close over this render's props
  const runRef = useRef<(action: ClipAction, targets: LocalClip[]) => void>(() => undefined);
  const clips = state?.clips ?? [];
  const clip = clips[0];
  const multi = clips.length > 1;
  const names = () => clips.map((c) => c.originalName);

  // mixed selection adds; remove only once every clip in scope is a favorite
  const allFavorite = clips.length > 0 && clips.every((c) => c.isFavorite);
  const toggleFavorite = (targets = clips) => {
    if (targets.length === 0) return;
    setFavorite(
      targets.map((c) => c.originalName),
      !targets.every((c) => c.isFavorite),
    );
    close();
  };

  // same rule as favorites: mixed selection marks new, watched only once all of them are new
  const allNew = clips.length > 0 && clips.every((c) => c.isNewSinceLastSession);
  const toggleNew = () => {
    if (clips.length === 0) return;
    if (allNew) markClipsWatched(names());
    else markClipsNew(names());
    close();
  };


  const play = (target = clip) => {
    if (!target) return;
    close();
    if (window.legacyPlayer) void window.legacyPlayer.openClip(target.originalName, target.customName);
    else toast.show("Player is still loading...");
  };
  const rename = (target = clip) => {
    if (!target) return;
    const name = target.originalName;
    close();
    // after the menu's own close, or its pointer handling steals the input's focus
    requestAnimationFrame(() => requestRename(name));
  };
  const openProperties = (target = clip) => {
    if (!target) return;
    setPropsClip(target);
    setPropsOpen(true);
    close();
  };

  const revealClip = () => {
    if (clip) window.clips.revealClip(clip.originalName);
    close();
  };
  const openExternal = async () => {
    if (!clip) return;
    const name = clip.originalName;
    close();
    const res = await window.clips.openClipExternal(name).catch(() => null);
    if (!res?.success) toast.show("Couldn't open the file", "error");
  };

  // Clipboard export is single-clip only, so it's offered outside multi-select.
  const exportClip = async () => {
    if (!clip) return;
    close();
    try {
      await exportClipToClipboard(clip.originalName, showExportProgress);
    } catch (err) {
      hideExportProgress();
      const msg = (err as Error)?.message;
      toast.show(msg ? `Export failed: ${msg}` : "Export failed", "error");
    }
  };
  const exportToFile = async (kind: "video" | "audio") => {
    if (!clip) return;
    const own = clip;
    close();
    try {
      await exportClipWithFileSelection(own.originalName, own.customName, kind, showExportProgress);
    } catch (err) {
      hideExportProgress();
      const msg = (err as Error)?.message;
      toast.show(msg ? `Export failed: ${msg}` : "Export failed", "error");
    }
  };

  const copyText = async (text: string, what: string) => {
    close();
    try {
      await navigator.clipboard.writeText(text);
      toast.show(`${what} copied`, "success");
    } catch {
      toast.show(`Couldn't copy the ${what.toLowerCase()}`, "error");
    }
  };
  const copyFiles = async (targets = clips) => {
    if (!targets.length) return;
    const names = targets.map((c) => c.originalName);
    close();
    const res = await window.clips.copyClipFile(names).catch(() => null);
    if (res?.success) {
      toast.show(
        <span className="toast-two">
          <b>{names.length > 1 ? `${names.length} files copied` : "File copied"}</b>
          <small>Paste {names.length > 1 ? "them" : "it"} into Discord or Explorer</small>
        </span>,
        "success",
        3600,
        { thumb: thumbnailFor(names[0]) },
      );
    } else toast.show(names.length > 1 ? "Couldn't copy the files" : "Couldn't copy the file", "error");
  };
  const copyPaths = async (targets = clips) => {
    const list = targets.map((c) => c.originalName);
    const paths = await window.clips.getClipPaths(list).catch(() => null);
    if (!paths) {
      close();
      toast.show("Couldn't copy the path", "error");
      return;
    }
    await copyText(paths.join("\n"), list.length > 1 ? "Paths" : "Path");
  };
  const copyNames = () => copyText(clips.map((c) => c.customName).join("\n"), multi ? "Names" : "Name");

  // the pair sharing the most footage; the rest are listed in Settings > Storage
  const overlap = !multi && clip ? pairsFor(clip.originalName)[0] : undefined;
  const mergeOverlap = async () => {
    if (!overlap || !clip) return;
    const own = clip;
    close();
    await mergePair(overlap, {
      confirm,
      toast,
      removeClips: (names) => names.forEach(onDeleted),
      displayName: (name) => (name === own.originalName ? own.customName : name.replace(/^.*\//, "").replace(/\.[^.]+$/, "")),
    });
  };
  const resetTrim = async () => {
    if (clips.length === 0) return;
    const targets = clips;
    close();
    let failed = 0;
    for (const t of targets) {
      try {
        await window.clips.deleteTrim(t.originalName);
      } catch {
        failed++;
      }
    }
    if (failed === 0) toast.show(multi ? `Trim reset on ${targets.length} clips` : "Trim reset", "success");
    else toast.show(`Failed to reset trim on ${failed} of ${targets.length} clips`, "error");
  };
  const resetCache = async () => {
    if (clips.length === 0) return;
    const targets = clips;
    close();
    let failed = 0;
    for (const t of targets) {
      try {
        await window.clips.resetClipCache(t.originalName);
      } catch {
        failed++;
      }
    }
    if (failed === 0)
      toast.show(multi ? `Cached metadata reset on ${targets.length} clips` : "Cached metadata reset", "success");
    else toast.show(`Failed to reset cache on ${failed} of ${targets.length} clips`, "error");
  };
  // the cards go at once and the files wait out the undo toast; a quit inside that window leaves
  // them on disk. 10+ clips still ask first, ctrl+a then del is one slip away from the whole library
  const deleteClips = async (targets = clips) => {
    if (targets.length === 0) return;
    const many = targets.length > 1;
    close();
    if (targets.length >= 10) {
      const ok = await confirm({
        title: `Delete ${targets.length} clips`,
        message: `Move ${targets.length} clips to the Recycle Bin?`,
        confirmLabel: "Delete",
        danger: true,
      });
      if (!ok) return;
    }
    for (const t of targets) onDeleted(t.originalName);
    const commit = async () => {
      const failed: LocalClip[] = [];
      for (const t of targets) {
        try {
          const res = await window.clips.deleteClip(t.originalName);
          if (res && res.success === false) throw new Error(res.error);
        } catch {
          failed.push(t);
        }
      }
      if (failed.length === 0) return;
      onRestored(failed);
      toast.show(
        many ? `Couldn't delete ${failed.length} of ${targets.length} clips` : "Couldn't delete the clip",
        "error",
        5000,
      );
    };
    toast.show(
      many ? (
        <span className="toast-two">
          <b>{targets.length} clips deleted</b>
          <small>They go to the Recycle Bin</small>
        </span>
      ) : (
        <span className="toast-two">
          <b>Deleted</b>
          <small className="toast-ellipsis">{targets[0].customName}</small>
        </span>
      ),
      "info",
      6000,
      {
        thumb: many ? null : thumbnailFor(targets[0].originalName),
        action: { label: "Undo", onClick: () => onRestored(targets) },
        onClose: (reason) => {
          if (reason !== "action") void commit();
        },
      },
    );
  };

  runRef.current = (action, targets) => {
    if (targets.length === 0) return;
    const one = targets.length === 1 ? targets[0] : null;
    if (action === "open" && one) play(one);
    else if (action === "rename" && one) rename(one);
    else if (action === "properties" && one) openProperties(one);
    else if (action === "copy") void copyFiles(targets);
    else if (action === "favorite") toggleFavorite(targets);
    else if (action === "delete") void deleteClips(targets);
  };

  // game panel: empty query lists the library's own games, typing searches Discord's list too
  useEffect(() => {
    if (view !== "game") return;
    let alive = true;
    const t = window.setTimeout(
      () => {
        window.clips
          .searchGames(gameQuery, getLibraryGames())
          .then((r) => {
            if (alive) setGameResults(Array.isArray(r) ? r : []);
          })
          .catch(() => {
            if (alive) setGameResults([]);
          });
      },
      gameQuery ? 120 : 0,
    );
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [view, gameQuery]);

  // checked only when every clip in scope already has that game
  const currentGame = useMemo(() => {
    if (view !== "game" || clips.length === 0) return null;
    const of = getGameOfClip();
    const first = of.get(clips[0].originalName) ?? null;
    return clips.every((c) => (of.get(c.originalName) ?? null) === first) ? first : null;
  }, [view, clips]);

  const pickGame = async (game: GameSearchResult | null) => {
    const list = names();
    close();
    try {
      await window.clips.setClipGame(list, game);
      const what = multi ? `${list.length} clips` : "Clip";
      toast.show(game ? `${what} set to ${game.name}` : `${what} marked as not a game`, "success");
    } catch {
      toast.show("Failed to set the game", "error");
    }
  };

  // tag panel
  const q = query.trim().toLowerCase();
  const shownTags = useMemo(() => {
    const list = globalTags.filter((t) => t.toLowerCase().includes(q));
    if (!q) return list;
    return [...list].sort((a, b) => a.toLowerCase().indexOf(q) - b.toLowerCase().indexOf(q));
  }, [globalTags, q]);
  const trimmed = query.trim();
  // The "+" button creates only a genuinely new tag (legacy behavior).
  const canCreate =
    trimmed.length > 0 && !globalTags.some((t) => t.toLowerCase() === trimmed.toLowerCase());
  // Enter toggles the closest existing match: exact, else prefix (legacy).
  const closestMatch = () =>
    q ? globalTags.find((t) => t.toLowerCase() === q || t.toLowerCase().startsWith(q)) : undefined;

  /** Checked = every clip in scope carries the tag. */
  const tagChecked = (tag: string) =>
    clips.length > 0 && clips.every((c) => tagMap.get(c.originalName)?.has(tag));

  /** Add the tag everywhere it's missing, or (if all have it) remove it everywhere. */
  const toggleTag = (tag: string) => {
    const allHave = tagChecked(tag);
    const next = new Map(tagMap);
    for (const c of clips) {
      const cur = new Set(tagMap.get(c.originalName) ?? []);
      if (allHave) {
        if (!cur.delete(tag)) continue;
      } else {
        if (cur.has(tag)) continue;
        cur.add(tag);
      }
      next.set(c.originalName, cur);
      setClipTags(c.originalName, [...cur]);
    }
    setTagMap(next);
  };
  const createTag = () => {
    if (!canCreate) return;
    addGlobalTag(trimmed);
    // New tag: nobody has it yet, so toggle = add to every selected clip.
    toggleTag(trimmed);
    setQuery("");
    searchRef.current?.focus();
  };

  const head = () => {
    if (multi) {
      const sum = info?.kind === "many" ? [formatBytes(info.size), info.duration != null ? formatDuration(info.duration) : null] : [];
      return (
        <div className="ctx-head ctx-head-multi">
          <div className="ctx-head-text">
            <strong>{clips.length} clips selected</strong>
            <span>{sum.length ? sum.filter(Boolean).join(" · ") : "..."}</span>
          </div>
        </div>
      );
    }
    if (!clip) return null;
    const props = info?.kind === "one" ? info.props : null;
    const thumb = thumbnailFor(clip.originalName);
    const game = gameName(clip.originalName);
    const facts = props
      ? [formatDuration(props.duration), formatBytes(props.size), shortVideo(props)]
      : null;
    return (
      <div className="ctx-head">
        {thumb ? <img className="ctx-head-thumb" src={`file://${thumb}`} alt="" draggable={false} /> : <span className="ctx-head-thumb" />}
        <div className="ctx-head-text">
          <strong title={clip.customName}>{clip.customName}</strong>
          <span>{facts ? facts.filter(Boolean).join(" · ") : "..."}</span>
          <span title={new Date(clip.createdAt).toLocaleString()}>
            {[game, relativeTime(clip.createdAt)].filter(Boolean).join(" · ")}
          </span>
        </div>
      </div>
    );
  };

  const panel = (view: View) => {
    if (view === "export") {
      return (
        <MenuList>
          <MenuItem icon={<ClipboardCopy size={15} />} onClick={exportClip}>
            Copy video to clipboard
          </MenuItem>
          <MenuItem icon={<FileVideo size={15} />} onClick={() => void exportToFile("video")}>
            Save video as...
          </MenuItem>
          <MenuItem icon={<AudioLines size={15} />} onClick={() => void exportToFile("audio")}>
            Save audio as...
          </MenuItem>
        </MenuList>
      );
    }
    if (view === "copy") {
      return (
        <MenuList>
          <MenuItem icon={<Copy size={15} />} hint="Ctrl C" onClick={() => void copyFiles()}>
            {multi ? "Files" : "File"}
          </MenuItem>
          <MenuItem icon={<FolderOpen size={15} />} onClick={() => void copyPaths()}>
            {multi ? "Paths" : "Path"}
          </MenuItem>
          <MenuItem icon={<Type size={15} />} onClick={() => void copyNames()}>
            {multi ? "Names" : "Name"}
          </MenuItem>
        </MenuList>
      );
    }
    if (view === "game") {
      return (
        <div className="menu ctx-tags">
          {standalone ? <PanelHead onBack={back}>{multi ? `Set game · ${clips.length} clips` : "Set game"}</PanelHead> : null}
          <div className="ctx-tags-search-row">
            <label className="ctx-tags-search">
              <Search size={13} />
              <input
                ref={gameSearchRef}
                value={gameQuery}
                onChange={(e) => setGameQuery(e.target.value)}
                placeholder="Search games…"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    if (gameQuery) setGameQuery("");
                    else back();
                  } else if (e.key === "Enter" && gameResults[0]) {
                    e.preventDefault();
                    void pickGame(gameResults[0]);
                  }
                }}
              />
            </label>
          </div>
          <div className="ctx-tags-list">
            {!gameQuery ? (
              <button type="button" className="ctx-tag-row" onClick={() => void pickGame(null)}>
                <span className="ctx-game-icon none" aria-hidden="true">
                  <Ban size={12} />
                </span>
                <span className="ctx-tag-label">Not a game</span>
              </button>
            ) : null}
            {gameResults.map((g) => {
              const checked = currentGame === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  className={`ctx-tag-row${checked ? " checked" : ""}`}
                  onClick={() => void pickGame(g)}
                  title={g.name}
                >
                  {g.icon_url ? (
                    <img className="ctx-game-icon" src={listIconUrl(g.icon_url) ?? undefined} alt="" loading="lazy" draggable={false} />
                  ) : (
                    <span className="ctx-game-icon" aria-hidden="true" />
                  )}
                  <span className="ctx-tag-label">{g.name}</span>
                  {checked ? <Check size={12} strokeWidth={3} className="ctx-game-check" /> : null}
                </button>
              );
            })}
            {gameResults.length === 0 && gameQuery ? <div className="ctx-tags-empty">No matching games</div> : null}
          </div>
        </div>
      );
    }
    if (view === "tags") {
      return (
        <div className="menu ctx-tags">
          {standalone ? <PanelHead onBack={() => back()}>{multi ? `Manage tags · ${clips.length} clips` : "Manage tags"}</PanelHead> : null}
          <div className="ctx-tags-search-row">
            <label className="ctx-tags-search">
              <Search size={13} />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search tags…"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    // Escape backs out of the panel instead of closing the menu.
                    e.stopPropagation();
                    if (query) setQuery("");
                    else back();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    // Shift+Enter always creates; plain Enter toggles the closest match, else creates.
                    if (e.shiftKey) {
                      createTag();
                      return;
                    }
                    const match = closestMatch();
                    if (match) {
                      toggleTag(match);
                      setQuery("");
                    } else {
                      createTag();
                    }
                  }
                }}
              />
            </label>
            <button
              type="button"
              className="ctx-tags-add"
              title={canCreate ? `Create “${trimmed}”` : "Type a new tag name to create it"}
              aria-label="Create tag"
              disabled={!canCreate}
              onClick={createTag}
            >
              <Plus size={15} strokeWidth={2.5} />
            </button>
          </div>
          <div className="ctx-tags-list">
            {shownTags.map((tag) => {
              const checked = tagChecked(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  className={`ctx-tag-row${checked ? " checked" : ""}`}
                  onClick={() => toggleTag(tag)}
                  title={tag}
                >
                  <span className="ctx-tag-check" aria-hidden="true">
                    {checked ? <Check size={12} strokeWidth={3} /> : null}
                  </span>
                  <span className="ctx-tag-label">{tag}</span>
                </button>
              );
            })}
            {shownTags.length === 0 ? (
              <div className="ctx-tags-empty">
                {trimmed ? "No matching tags — press + to create" : "No tags"}
              </div>
            ) : null}
          </div>
        </div>
      );
    }
    return null;
  };

  const root = () => {
    const sub = (v: View, icon: ReactNode, label: string) => (
      <SubmenuItem icon={icon} open={view === v} onOpen={(el, now) => openSide(v, el, now)}>
        {label}
      </SubmenuItem>
    );
    return (
      <div className="menu ctx-root" role="menu" onPointerOver={onRootPointerOver}>
        {head()}
        <MenuDivider />
        {!multi ? (
          <>
            <MenuItem icon={<Play size={15} />} hint="Enter" onClick={() => play()}>
              Open
            </MenuItem>
            <MenuItem icon={<Pencil size={15} />} hint="F2" onClick={() => rename()}>
              Rename
            </MenuItem>
            <MenuItem icon={<Info size={15} />} hint="Alt Enter" onClick={() => openProperties()}>
              Properties
            </MenuItem>
            <MenuDivider />
            {sub("export", <Upload size={15} />, "Export")}
          </>
        ) : null}
        {sub("copy", <Copy size={15} />, "Copy")}
        <MenuDivider />
        {sub("tags", <Tag size={15} />, "Manage tags")}
        {sub("game", <Gamepad2 size={15} />, "Set game")}
        <MenuItem icon={allFavorite ? <StarOff size={15} /> : <Star size={15} />} hint="F" onClick={() => toggleFavorite()}>
          {allFavorite ? "Remove from favorites" : "Add to favorites"}
        </MenuItem>
        <MenuItem icon={allNew ? <Eye size={15} /> : <Sparkles size={15} />} onClick={toggleNew}>
          {allNew ? "Mark as watched" : "Mark as new"}
        </MenuItem>
        <MenuDivider />
        {!multi ? (
          <>
            <MenuItem icon={<ExternalLink size={15} />} onClick={() => void openExternal()}>
              Open with default app
            </MenuItem>
            <MenuItem icon={<FolderOpen size={15} />} onClick={revealClip}>
              Reveal in Explorer
            </MenuItem>
            <MenuDivider />
          </>
        ) : null}
        {overlap ? (
          <MenuItem icon={<Merge size={15} />} onClick={mergeOverlap}>
            Merge with overlapping save
          </MenuItem>
        ) : null}
        <MenuItem icon={<Scissors size={15} />} onClick={resetTrim}>
          Reset trim
        </MenuItem>
        <MenuItem icon={<RotateCcw size={15} />} onClick={resetCache}>
          Reset cached metadata
        </MenuItem>
        <MenuDivider />
        <MenuItem icon={<Trash2 size={15} />} danger hint="Del" onClick={() => void deleteClips()}>
          {multi ? `Delete ${clips.length} clips` : "Delete"}
        </MenuItem>
      </div>
    );
  };

  return (
    <>
      <ContextMenu
        open={state !== null}
        x={state?.x ?? 0}
        y={state?.y ?? 0}
        above={state?.above}
        onClose={close}
        side={!standalone && view !== "root" && sideAnchor ? { anchor: sideAnchor, id: view, content: panel(view) } : null}
        onSideEnter={() => window.clearTimeout(hoverTimer.current)}
      >
        {standalone ? panel(view) : root()}
      </ContextMenu>
      <ClipProperties
        open={propsOpen}
        clip={propsClip}
        thumbnail={propsClip ? thumbnailFor(propsClip.originalName) : null}
        onClose={() => setPropsOpen(false)}
      />
    </>
  );
});

export default ContextMenuHost;
