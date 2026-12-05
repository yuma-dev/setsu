import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { groupClips, type ClipGroupData } from "./grouping";
import ClipGroup, { type GridLayoutHint } from "./ClipGroup";
import { ObserveContext, type ObserveFn } from "./visibility";
import { isBootHeld, onBootRelease } from "../boot/bootHold";
import { trackPointer, rehoverUnderPointer } from "./rehover";
import { ClipGlow } from "./ClipGlow";
import { LibraryHover } from "./hoverController";
import { HoverContext } from "./hoverContext";
import { SelectionContext, type SelectionApi } from "./selectionContext";
import { RenameContext, type RenameFn } from "./renameContext";
import { FavoriteContext, type FavoriteFn } from "./favoriteContext";
import ContextMenuHost, { type ClipAction, type ContextMenuHandle } from "./ContextMenuHost";
import { publishSelection, useSelectionStore } from "./selectionStore";
import SelectionBar from "./SelectionBar";
import Scrubber from "./Scrubber";
import { useMarquee } from "./marquee";
import { startCardDrag } from "./dragExport";
import { useToast } from "../ui/Toast";
import { useStreamedSlice } from "../ui/useStreamedSlice";
import { setClipRevealer } from "./lastOpened";
import type { LocalClip } from "./types";

interface ClipGridProps {
  clips: LocalClip[];
  shuffled?: boolean;
  thumbnails: Map<string, string | null>;
  grayscaleIcons: boolean;
  showNewIndicators: boolean;
  previewVolume: number;
  clipLocation: string;
  removeClips: (names: string[]) => void;
  restoreClips: (clips: LocalClip[]) => void;
  renameClip: RenameFn;
  markClipsWatched: (names: string[]) => void;
  markClipsNew: (names: string[]) => void;
  setClipTags: (originalName: string, tags: string[]) => void;
  setFavorite: FavoriteFn;
  globalTags: string[];
  addGlobalTag: (tag: string) => void;
}

const COLLAPSE_KEY = "clip-library:collapsed-groups";

function loadCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function ClipGrid({
  clips,
  shuffled = false,
  thumbnails,
  grayscaleIcons,
  showNewIndicators,
  previewVolume,
  clipLocation,
  removeClips,
  restoreClips,
  renameClip,
  markClipsWatched,
  markClipsNew,
  setClipTags,
  setFavorite,
  globalTags,
  addGlobalTag,
}: ClipGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const glowCanvasRef = useRef<HTMLCanvasElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const selectedRef = useRef<Set<string>>(new Set());
  const anchorRef = useRef<string | null>(null);
  // a drag that ends over the card can still deliver its click, which would open the player
  const draggedRef = useRef(false);
  // Live clip list for the context menu (selectionApi is memoized without it).
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const thumbsRef = useRef(thumbnails);
  thumbsRef.current = thumbnails;
  const thumbnailFor = useCallback((name: string) => thumbsRef.current.get(name) ?? null, []);
  const menuHostRef = useRef<ContextMenuHandle>(null);
  const [hover, setHover] = useState<LibraryHover | null>(null);
  // Columns + row height of the grid, for content-visibility-skipped groups'
  // intrinsic size. Measured after mount and on resize.
  const [layoutHint, setLayoutHint] = useState<GridLayoutHint | null>(null);
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    let raf = 0;
    // the grid grows 16 px a frame while groups stream in at boot; measuring on every one of those
    // was ~630 forced layouts (0.6 s). only width and the measured card's own size change the hint
    let width = -1;
    let card: HTMLElement | null = null;
    const measure = () => {
      raf = 0;
      const content = grid.querySelector<HTMLElement>(".clip-group-content");
      const first = content?.querySelector<HTMLElement>(".clip-item") ?? null;
      if (!content || !first) return;
      if (first !== card) {
        if (card) ro.unobserve(card);
        card = first;
        ro.observe(card);
      }
      const cols = getComputedStyle(content).gridTemplateColumns.split(" ").filter(Boolean).length;
      const gap = parseFloat(getComputedStyle(content).rowGap) || 16;
      const rowH = card.offsetHeight + gap;
      if (cols > 0 && rowH > 0) {
        setLayoutHint((prev) => (prev && prev.cols === cols && prev.rowH === rowH ? prev : { cols, rowH }));
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    const ro = new ResizeObserver((entries) => {
      let changed = !card || !card.isConnected;
      for (const e of entries) {
        if (e.target !== grid) changed = true;
        else if (Math.round(e.contentRect.width) !== width) {
          width = Math.round(e.contentRect.width);
          changed = true;
        }
      }
      if (changed) schedule();
    });
    schedule();
    ro.observe(grid);
    return () => {
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const toast = useToast();

  // Shared visibility observer, created lazily on first observe. Boot intro
  // holds entries rather than dropping them (a lost first report would leave
  // cards un-culled all session: 1,000 painted offscreen cards cost 47ms compositing, 79ms scroll frames).
  const pendingCullRef = useRef<Map<HTMLElement, boolean>>(new Map());
  const observe = useCallback<ObserveFn>((el) => {
    if (!observerRef.current) {
      const apply = (target: HTMLElement, offscreen: boolean) => target.classList.toggle("cv-offscreen", offscreen);
      observerRef.current = new IntersectionObserver(
        (entries) => {
          if (isBootHeld()) {
            for (const entry of entries) pendingCullRef.current.set(entry.target as HTMLElement, !entry.isIntersecting);
            onBootRelease(() => {
              // A thousand toggles in one frame were a 130 ms frame right
              // after the intro; a slice per frame keeps it invisible.
              const pending = [...pendingCullRef.current];
              pendingCullRef.current = new Map();
              const step = () => {
                for (const [target, offscreen] of pending.splice(0, 120)) apply(target, offscreen);
                if (pending.length) requestAnimationFrame(step);
              };
              step();
            });
            return;
          }
          for (const entry of entries) apply(entry.target as HTMLElement, !entry.isIntersecting);
        },
        // Three screens of lead: at 12,000px/s wheel speed, rows un-cull a
        // dozen frames before showing so layout/paint don't land on the frame they appear in.
        { root: scrollRef.current, rootMargin: "3000px 0px" },
      );
    }
    observerRef.current.observe(el);
    return () => {
      observerRef.current?.unobserve(el);
      pendingCullRef.current.delete(el as HTMLElement);
    };
  }, []);

  // Glow + hover-preview controllers.
  useEffect(() => {
    if (!gridRef.current || !glowCanvasRef.current) return;
    const glow = new ClipGlow(glowCanvasRef.current, gridRef.current);
    const controller = new LibraryHover(glow, clipLocation);
    setHover(controller);
    return () => controller.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    hover?.setClipLocation(clipLocation);
  }, [hover, clipLocation]);

  // No hover while scrolling: :hover's transform+shadow promote a layer per
  // card, re-running compositing (47ms/card, 79ms scroll frames). Pointer events are off during
  // scroll, back 120ms after the last event.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    trackPointer();
    let timer = 0;
    let active = false;
    const stop = () => {
      timer = 0;
      active = false;
      scroller.classList.remove("is-scrolling");
      rehoverUnderPointer();
    };
    const bump = () => {
      if (!active) {
        active = true;
        scroller.classList.add("is-scrolling");
        hover?.leave();
      }
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(stop, 120);
    };
    scroller.addEventListener("scroll", bump, { passive: true });
    scroller.addEventListener("wheel", bump, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", bump);
      scroller.removeEventListener("wheel", bump);
      if (timer) window.clearTimeout(timer);
      scroller.classList.remove("is-scrolling");
    };
  }, [hover]);
  useEffect(() => {
    hover?.setPreviewVolume(previewVolume);
  }, [hover, previewVolume]);
  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
    };
  }, []);

  // Selection: imperative class toggles, no re-render. the store only feeds the selection bar
  const publish = useCallback(() => {
    const sel = selectedRef.current;
    publishSelection(sel.size ? orderedNamesRef.current.filter((n) => sel.has(n)) : []);
  }, []);
  const clearSelection = useCallback(() => {
    gridRef.current?.querySelectorAll(".clip-item.selected").forEach((el) => el.classList.remove("selected"));
    selectedRef.current.clear();
    anchorRef.current = null;
    publish();
  }, [publish]);
  const selectAll = useCallback(() => {
    const names = orderedNamesRef.current;
    if (names.length === 0) return;
    selectedRef.current = new Set(names);
    anchorRef.current = names[0];
    gridRef.current?.querySelectorAll<HTMLElement>(".clip-item").forEach((n) => n.classList.add("selected"));
    publish();
  }, [publish]);
  useEffect(() => {
    useSelectionStore.setState({ clear: clearSelection });
    return () => {
      publishSelection([]);
      useSelectionStore.setState({ clear: () => undefined });
    };
  }, [clearSelection]);

  // explorer-style keys on the selection, else the keyboard ring's card, else the card under the
  // pointer. off while typing, while a dialog, menu or the player is up, and on other routes
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const grid = gridRef.current;
      if (!grid || grid.closest(".route-host.hidden")) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      if (document.body.classList.contains("player-open")) return;
      if (document.querySelector("[role='dialog'], .popover")) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (e.key === "Escape") {
        if (selectedRef.current.size) clearSelection();
        return;
      }
      if (ctrl && !e.shiftKey && !e.altKey && key === "a") {
        e.preventDefault();
        selectAll();
        return;
      }
      let action: ClipAction | null = null;
      if (e.key === "F2" && !ctrl && !e.altKey) action = "rename";
      else if (e.key === "Delete" && !ctrl && !e.altKey) action = "delete";
      else if (e.key === "Enter" && e.altKey && !ctrl) action = "properties";
      else if (ctrl && !e.shiftKey && !e.altKey && key === "c") {
        // copying text someone selected on the page wins
        if (window.getSelection()?.toString()) return;
        action = "copy";
      } else if (key === "f" && !ctrl && !e.altKey && !e.shiftKey) action = "favorite";
      if (!action) return;
      const byName = new Map(clipsRef.current.map((c) => [c.originalName, c]));
      let names: string[];
      if (selectedRef.current.size) names = orderedNamesRef.current.filter((n) => selectedRef.current.has(n));
      else {
        const card = grid.querySelector<HTMLElement>(".clip-item.grid-focused") ?? grid.querySelector<HTMLElement>(".clip-item:hover");
        names = card?.dataset.originalName ? [card.dataset.originalName] : [];
      }
      const targets = names.map((n) => byName.get(n)).filter((c): c is LocalClip => Boolean(c));
      if (targets.length === 0) return;
      e.preventDefault();
      menuHostRef.current?.run(action, targets);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clearSelection, selectAll]);

  const selectionApi = useMemo<SelectionApi>(
    () => ({
      isSelected: (name) => selectedRef.current.has(name),
      onCardClick: (e, clip) => {
        if (draggedRef.current) {
          draggedRef.current = false;
          return;
        }
        const el = e.currentTarget as HTMLElement;
        const name = clip.originalName;
        if (e.ctrlKey || e.metaKey) {
          if (selectedRef.current.has(name)) {
            selectedRef.current.delete(name);
            el.classList.remove("selected");
          } else {
            selectedRef.current.add(name);
            el.classList.add("selected");
            anchorRef.current = name;
          }
          publish();
        } else if (e.shiftKey) {
          const grid = gridRef.current;
          if (!grid) return;
          // Range comes from DATA, not the DOM: streaming-in cards aren't
          // mounted yet and would be silently skipped; unmounted ones pick up selection on mount (ClipCard).
          const names = orderedNamesRef.current;
          const to = names.indexOf(name);
          const from = anchorRef.current ? names.indexOf(anchorRef.current) : to;
          grid.querySelectorAll(".clip-item.selected").forEach((n) => n.classList.remove("selected"));
          selectedRef.current.clear();
          if (to >= 0 && from >= 0) {
            const [s, en] = from <= to ? [from, to] : [to, from];
            for (let i = s; i <= en; i++) selectedRef.current.add(names[i]);
            grid.querySelectorAll<HTMLElement>(".clip-item").forEach((n) => {
              if (selectedRef.current.has(n.dataset.originalName ?? "")) n.classList.add("selected");
            });
          } else {
            el.classList.add("selected");
            selectedRef.current.add(name);
          }
          if (!anchorRef.current) anchorRef.current = name;
          publish();
        } else if (selectedRef.current.size > 0) {
          clearSelection();
        } else if (window.legacyPlayer) {
          void window.legacyPlayer.openClip(clip.originalName, clip.customName);
        } else {
          toast.show("Player is still loading…");
        }
      },
      onCardContextMenu: (e, clip) => {
        e.preventDefault();
        // Right-click inside a multi-selection targets it all (bulk menu); any other card targets
        // just itself.
        const sel = selectedRef.current;
        const selection =
          sel.size > 1 && sel.has(clip.originalName)
            ? clipsRef.current.filter((c) => sel.has(c.originalName))
            : undefined;
        menuHostRef.current?.open(e.clientX, e.clientY, clip, selection);
      },
      onCardDragStart: (e, clip) => {
        // chromium's own drag would carry the card's html; main starts an os file drag once the export is ready
        e.preventDefault();
        draggedRef.current = true;
        window.addEventListener("pointerdown", () => (draggedRef.current = false), { capture: true, once: true });
        const sel = selectedRef.current;
        const names = sel.has(clip.originalName) && sel.size > 1 ? orderedNamesRef.current.filter((n) => sel.has(n)) : [clip.originalName];
        const byName = new Map(clipsRef.current.map((c) => [c.originalName, c]));
        startCardDrag(e, names.map((n) => byName.get(n)).filter((c): c is LocalClip => Boolean(c)), toast);
      },
    }),
    [clearSelection, publish, toast],
  );

  const clipsFor = useCallback((names: string[]) => {
    const byName = new Map(clipsRef.current.map((c) => [c.originalName, c]));
    return names.map((n) => byName.get(n)).filter((c): c is LocalClip => Boolean(c));
  }, []);
  const runOn = useCallback((action: ClipAction, list: LocalClip[]) => menuHostRef.current?.run(action, list), []);
  const openMenuAt = useCallback((anchor: HTMLElement, list: LocalClip[], panel?: "tags" | "game") => {
    if (list.length === 0) return;
    const r = anchor.getBoundingClientRect();
    menuHostRef.current?.open(r.left, r.top, list[0], list, panel, true);
  }, []);

  const handleDeleted = useCallback(
    (name: string) => {
      if (selectedRef.current.delete(name)) publish();
      removeClips([name]);
    },
    [removeClips, publish],
  );

  // Stabilize: groupClips builds fresh arrays every run even if unchanged;
  // reuse the previous group object when clips are ref-identical so memo(ClipGroup) skips it.
  const prevGroupsRef = useRef<Map<string, ClipGroupData>>(new Map());
  const groups = useMemo(() => {
    const fresh = shuffled ? (clips.length ? [{ name: "Shuffled clips", clips }] : []) : groupClips(clips, Date.now());
    const prev = prevGroupsRef.current;
    return fresh.map((g) => {
      const old = prev.get(g.name);
      if (
        old &&
        old.clips.length === g.clips.length &&
        old.clips.every((c, i) => c === g.clips[i])
      ) {
        return old;
      }
      return g;
    });
  }, [clips, shuffled]);
  // Commit-phase write: a concurrent render that gets discarded must not
  // poison the identity baseline the next render stabilizes against.
  useEffect(() => {
    prevGroupsRef.current = new Map(groups.map((g) => [g.name, g]));
  }, [groups]);

  // Stream the groups too: mounting all ~25 at once is still a ~600-card
  // commit (700ms first frame, 2026-07-08 trace); a few fill the viewport, rest stream in below the fold.
  const shownGroups = useStreamedSlice(groups, true, { initial: 2, perFrame: 3 }) ?? groups;

  // Display-ordered names across expanded groups, source of truth for
  // shift-click ranges; kept in a ref so selectionApi/context stay stable.
  const orderedNamesRef = useRef<string[]>([]);
  useEffect(() => {
    orderedNamesRef.current = groups
      .filter((g) => !collapsed[g.name])
      .flatMap((g) => g.clips.map((c) => c.originalName));
  }, [groups, collapsed]);

  useMarquee({ scrollRef, gridRef, selectedRef, anchorRef, orderedNamesRef, publish, clearSelection });

  // Header updates urgently for instant click feedback; ClipGroup defers the
  // card mount. Persist outside the updater, off the click's critical path.
  const toggle = useCallback((name: string) => {
    setCollapsed((prev) => ({ ...prev, [name]: !prev[name] }));
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed));
    } catch {
      /* ignore */
    }
  }, [collapsed]);

  // player close: scroll to the clip it ended on, only when that card isn't fully on screen
  const revealRef = useRef({ groups, collapsed, layoutHint });
  useEffect(() => {
    revealRef.current = { groups, collapsed, layoutHint };
  }, [groups, collapsed, layoutHint]);
  useEffect(
    () =>
      setClipRevealer((name) => {
        const scroller = scrollRef.current;
        const grid = gridRef.current;
        if (!scroller || !grid) return;
        const view = scroller.getBoundingClientRect();
        const card = grid.querySelector<HTMLElement>(`.clip-item[data-original-name="${CSS.escape(name)}"]`);
        if (card) {
          const r = card.getBoundingClientRect();
          if (r.top >= view.top && r.bottom <= view.bottom) return;
          const partly = r.bottom > view.top && r.top < view.bottom;
          const near = r.bottom > view.top - view.height && r.top < view.bottom + view.height;
          if (near) card.scrollIntoView({ block: partly ? "nearest" : "center", behavior: "smooth" });
          else glideTo(scroller, name, scroller.scrollTop + r.top - view.top - (view.height - r.height) / 2);
          return;
        }
        // not mounted: a windowed row of a virtualized group, placed from the group's row layout
        const { groups: list, collapsed: closed, layoutHint: hint } = revealRef.current;
        const group = list.find((g) => g.clips.some((c) => c.originalName === name));
        if (!group || closed[group.name] || !hint) return;
        const content = grid.querySelector<HTMLElement>(`.clip-group[data-group="${CSS.escape(group.name)}"] .clip-group-virtual`);
        if (!content) return;
        const index = group.clips.findIndex((c) => c.originalName === name);
        // 24 is VirtualClipCards' base padding
        const top = content.getBoundingClientRect().top - view.top + scroller.scrollTop + 24 + Math.floor(index / hint.cols) * hint.rowH;
        glideTo(scroller, name, top - (scroller.clientHeight - hint.rowH) / 2);
      }),
    [],
  );

  return (
    <ObserveContext.Provider value={observe}>
      <HoverContext.Provider value={hover}>
        <RenameContext.Provider value={renameClip}>
          <FavoriteContext.Provider value={setFavorite}>
          <SelectionContext.Provider value={selectionApi}>
            <div className="clip-scroll" ref={scrollRef}>
              <div className="clip-grid" ref={gridRef}>
                <div className="clip-glow-wrap" aria-hidden="true">
                  <canvas className="clip-glow-canvas" ref={glowCanvasRef} width={16} height={9} />
                </div>
                {shownGroups.map((group) => (
                  <ClipGroup
                    key={group.name}
                    group={group}
                    thumbnails={thumbnails}
                    grayscaleIcons={grayscaleIcons}
                    showNewIndicators={showNewIndicators}
                    layoutHint={layoutHint}
                    collapsed={Boolean(collapsed[group.name])}
                    onToggle={toggle}
                  />
                ))}
                {groups.length === 0 ? (
                  <div className="clip-empty">
                    <span className="clip-empty-mark dia" aria-hidden="true">
                      ◇
                    </span>
                    <p className="clip-empty-title">No clips match</p>
                    <p className="clip-empty-sub">Try a different search or clear your tag filters.</p>
                  </div>
                ) : null}
              </div>
            </div>
            <Scrubber scrollRef={scrollRef} gridRef={gridRef} groups={groups} collapsed={collapsed} layoutHint={layoutHint} shuffled={shuffled} />
            <ContextMenuHost
              ref={menuHostRef}
              onDeleted={handleDeleted}
              onRestored={restoreClips}
              setClipTags={setClipTags}
              setFavorite={setFavorite}
              markClipsWatched={markClipsWatched}
              markClipsNew={markClipsNew}
              thumbnailFor={thumbnailFor}
              globalTags={globalTags}
              addGlobalTag={addGlobalTag}
            />
            <SelectionBar clipsFor={clipsFor} run={runOn} openMenu={openMenuAt} />
          </SelectionContext.Provider>
          </FavoriteContext.Provider>
        </RenameContext.Provider>
      </HoverContext.Provider>
    </ObserveContext.Provider>
  );
}

// far reveal: jump to most of a screen short of the card, then scroll the rest smoothly. smooth the
// whole way would un-cull every row it passes, a plain jump showed no travel at all
function glideTo(scroller: HTMLElement, name: string, top: number): void {
  const find = () => scroller.querySelector<HTMLElement>(`.clip-item[data-original-name="${CSS.escape(name)}"]`);
  scroller.scrollTo({ top: top - scroller.clientHeight * 0.6 * Math.sign(top - scroller.scrollTop) });
  // two frames: culled cards near the target un-cull at their real height and windowed rows mount,
  // either can move the card from where top was measured
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const card = find();
      if (card) card.scrollIntoView({ block: "center", behavior: "smooth" });
      else scroller.scrollTo({ top, behavior: "smooth" });
      // a row that mounted or un-culled during the glide can still leave it off screen
      scroller.addEventListener(
        "scrollend",
        () => {
          const c = find();
          if (!c) return;
          const view = scroller.getBoundingClientRect();
          const r = c.getBoundingClientRect();
          if (r.top < view.top || r.bottom > view.bottom) c.scrollIntoView({ block: "center", behavior: "smooth" });
        },
        { once: true },
      );
    }),
  );
}

export default memo(ClipGrid);
