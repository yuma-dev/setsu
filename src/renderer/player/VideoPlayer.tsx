import ExportProgress from './ExportProgress';
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight, Download, Maximize, Sparkle, Trash2, Upload } from "lucide-react";
import type { LocalClip } from "../library/types";
import type { ClipWaveform, Layer } from "../../types/clips";
import { getActionFromEvent, initKeybindings } from "./keybindings";
import {
  exportAudio,
  exportAudioWithFileSelection,
  exportVideoWithFileSelection,
  type ProgressFn,
} from "./playerExport";
import { hideExportProgress, showExportProgress } from "./exportToast";
import { revealClip } from "../library/lastOpened";
import { stageOpen, stageRelease } from "../library/stageLight";
import { useConfirm } from "../ui/ConfirmDialog";
import { useToast } from "../ui/Toast";
import { useProfile } from "../shell/useProfile";
import { useSettings } from "../settings/SettingsContext";
import {
  initDiscordPresence,
  updateDiscordPresence,
  updateDiscordPresenceBasedOnState,
  updateDiscordPresenceForClip,
  markEditing,
  setPresenceLibrary,
} from "./discordPresence";
import { initGamepad } from "./gamepad";
import {
  disableGridNavigation,
  enableGridNavigation,
  getVisibleCards,
  initGridKeyboardNavigation,
  moveGridSelection,
  openCurrentGridSelection,
  type GridDirection,
} from "../library/gridNavigation";
import ShareModal from "./ShareModal";
import ExportView, { isExportViewBusy, type ExportViewHandle } from "./export/ExportView";
import SpeedDrum from "./SpeedDrum";
import FavoriteStar from "./FavoriteStar";
import { installChromeVisibility } from "./chromeVisibility";
import { useLiveGlow } from "./useLiveGlow";
import Timeline from "./Timeline";
import type { TrackView } from "./Waveform";
import AddLayer from "./layers/AddLayer";
import LayerInspector from "./layers/LayerInspector";
import LayerStage from "./layers/LayerStage";
import LayerTags from "./layers/LayerTags";
import { installLayerAudio } from "./layers/audio";
import { installLayerKeys } from "./layers/keys";
import { installSpeedLayers, setClipPitch } from "./layers/speed";
import { installZoom } from "./layers/fx";
import { installSoundLayers } from "./layers/sound";
import { closeClip, getLayers, loadClip, select, subscribe as subscribeLayers, useLayers } from "./layers/store";
import "./layers/layers.css";
import { fingerprint, reportEvent } from "../telemetry";
import "./player.css";

// only these alert codes get reported (message carries clip names/ffmpeg errors); trim-reset
// success alert isn't an error
const ALERT_CODES: Array<[string, string]> = [
  ["Failed to export clip", "export_failed"],
  ["Error opening clip", "open_failed"],
  ["Clip not found", "open_missing"],
  ["Error saving trim", "trim_save_failed"],
  ["Error resetting trim times", "trim_reset_failed"],
];

const alertCodeFor = (message: string): string | null =>
  ALERT_CODES.find(([prefix]) => message.startsWith(prefix))?.[1] ?? null;

const getPlayerVideo = () => document.getElementById("video-player") as HTMLVideoElement | null;

interface VideoPlayerProps {
  clipLocation: string;
  /** display order; drives prev/next navigation */
  clips: LocalClip[];
  /** persists + propagates a title change */
  renameClip: (originalName: string, newName: string) => Promise<boolean>;
  /** called after a successful disk delete */
  removeClips: (names: string[]) => void;
  /** clears the "new" highlight + persists watched state on open */
  markClipsWatched: (names: string[]) => void;
  /** unfiltered library; `clips` drops a clip unstarred inside the Favorites collection */
  allClips: LocalClip[];
  setFavorite: (names: string[], favorite: boolean) => void;
}

/** what react keeps per opened clip, taken from legacy's clip-open-state event */
interface OpenSession {
  originalName: string;
  thumbnailPath: string | null;
  waveform: ClipWaveform | null;
}

/** renders the legacy #player-overlay DOM; window.legacyPlayer.init() drives it imperatively
 * (React never re-renders it). card clicks call legacyPlayer.openClip() */
function VideoPlayer({ clipLocation, clips, renameClip, removeClips, markClipsWatched, allClips, setFavorite }: VideoPlayerProps) {
  const initedRef = useRef(false);
  const { confirm } = useConfirm();
  const toast = useToast();
  const { connected: shareConnected } = useProfile();
  const { settings } = useSettings();
  const [shareOpen, setShareOpen] = useState(false);
  // the export view (export/ExportView.tsx); the ref is how keys and the gamepad reach it
  const [exportOpen, setExportOpen] = useState(false);
  const exportOpenRef = useRef(false);
  exportOpenRef.current = exportOpen;
  const exportViewRef = useRef<ExportViewHandle | null>(null);
  const [session, setSession] = useState<OpenSession | null>(null);
  // body.player-open mirrored into state; legacy toggles it on open and every close path
  const [isOpen, setIsOpen] = useState(false);
  const [tracks, setTracks] = useState<TrackView[] | null>(null);
  const [masterVolume, setMasterVolume] = useState(1);
  const [trackFocus, setTrackFocus] = useState<number | null>(null);
  // rows of layer tags above the timeline, the popover hangs above them
  const [tagsHeight, setTagsHeight] = useState(0);
  const { items: layers, sel: layerSel } = useLayers();
  const selLayer = layers.find((l) => l.id === layerSel) ?? null;
  // a selected per-track volume layer dims the other bands, same as hovering its mixer row
  const layerFocus = selLayer?.kind === "volume" && selLayer.track !== "all" ? selLayer.track : null;
  // click-to-toggle glyph; the counter restarts the animation, playing picks the glyph
  const [flash, setFlash] = useState({ n: 0, playing: false });
  // width / height of the loaded video; the frame takes this shape inside the stage
  const [aspect, setAspect] = useState(16 / 9);
  const glowWideRef = useRef<HTMLCanvasElement | null>(null);
  const glowFrameRef = useRef<HTMLCanvasElement | null>(null);
  const glowCanvases = [glowFrameRef, glowWideRef];
  // where the last mousedown landed; only a press and release both on the backdrop close
  const backdropPressRef = useRef(false);
  // avoids stale closures in the once-only init callbacks
  const renameRef = useRef(renameClip);
  renameRef.current = renameClip;
  // avoids stale closures in the openClip wrapper
  const markWatchedRef = useRef(markClipsWatched);
  markWatchedRef.current = markClipsWatched;
  // the legacy keybinding callback is bound once, so it reads the live list through this
  const toggleFavoriteRef = useRef(() => {});
  toggleFavoriteRef.current = () => {
    const name = window.legacyState?.currentClip?.originalName as string | undefined;
    if (!name) return;
    setFavorite([name], !allClips.find((c) => c.originalName === name)?.isFavorite);
  };
  // debounced title save timer; also cleared by legacy's flush-on-close
  const titleTimerRef = useRef<number | undefined>(undefined);
  // hover-preview scrub video
  const tempVideoRef = useRef<HTMLVideoElement | null>(null);
  // only active playing time counts (lastPlay set on play, folded into activeMs on pause/log);
  // feeds the recap log via log-watch-session
  const watchRef = useRef<{ activeMs: number; lastPlay: number | null }>({ activeMs: 0, lastPlay: null });

  // flushes session for the outgoing clip (legacy calls this on close and right before switching,
  // while state.currentClip still points at it); sessions <=1s dropped as noise
  const logCurrentWatchSession = useCallback(() => {
    const w = watchRef.current;
    if (w.lastPlay != null) {
      w.activeMs += Date.now() - w.lastPlay;
      w.lastPlay = null;
    }
    const durationSeconds = Math.round(w.activeMs / 1000);
    w.activeMs = 0;
    const clip = window.legacyState?.currentClip;
    if (!clip || durationSeconds <= 1) return;
    const titleInput = document.getElementById("clip-title") as HTMLInputElement | null;
    void window.clips.logWatchSession({
      originalName: clip.originalName,
      customName: titleInput?.value || clip.customName,
      durationSeconds,
    });
  }, []);

  // prev (-1) / next (+1); reads live legacy state so it never captures a stale list
  const navigate = useCallback((direction: number) => {
    const state = window.legacyState;
    const player = window.legacyPlayer;
    if (!state || !player) return;
    const list = (state.currentClipList ?? []) as LocalClip[];
    const current = state.currentClip;
    if (!current || list.length === 0) return;
    const index = list.findIndex((c) => c.originalName === current.originalName);
    const nextIndex = index + direction;
    if (nextIndex >= 0 && nextIndex < list.length) {
      const next = list[nextIndex];
      void player.openClip(next.originalName, next.customName);
    }
  }, []);

  // disables prev/next at list ends, matches legacy
  const updateNavButtons = useCallback(() => {
    const state = window.legacyState;
    if (!state) return;
    const list = (state.currentClipList ?? []) as LocalClip[];
    const current = state.currentClip;
    const index = current ? list.findIndex((c) => c.originalName === current.originalName) : -1;
    const prev = document.getElementById("prev-video") as HTMLButtonElement | null;
    const next = document.getElementById("next-video") as HTMLButtonElement | null;
    if (prev) prev.disabled = index <= 0;
    if (next) next.disabled = index < 0 || index >= list.length - 1;
  }, []);

  useEffect(() => {
    setPresenceLibrary(allClips);
  }, [allClips]);

  // a layer change on the open clip is editing; loading or closing a clip swaps `clip`, which isn't
  useEffect(() => {
    let prev = getLayers();
    const off = subscribeLayers(() => {
      const next = getLayers();
      if (next.clip && next.clip === prev.clip && next.items !== prev.items) {
        const old = new Set<Layer>(prev.items);
        const changed = next.items.find((l) => !old.has(l)) ?? prev.items.find((l) => !next.items.includes(l));
        const kind = !changed
          ? "effects"
          : changed.kind === "text"
            ? (changed as { source?: string }).source === "subtitles"
              ? "subtitles"
              : "text"
            : changed.kind === "gif" || changed.kind === "image"
              ? "media"
              : "effects";
        markEditing(kind);
      }
      prev = next;
    });
    return () => {
      off();
    };
  }, []);

  useEffect(() => {
    if (window.legacyState) window.legacyState.currentClipList = clips;
    updateNavButtons();
    // grid view: refresh "Browsing clips, Total: N" presence as the list changes (legacy: on load +
    // filter changes)
    if (!window.legacyState?.currentClip) updateDiscordPresenceBasedOnState();
  }, [clips, updateNavButtons]);

  // toast driven by ./exportToast; #export-toast markup below renders once at document level,
  // reused by player + grid context menu
  const runExport = useCallback(
    (fn: (p: ProgressFn) => Promise<void>) => {
      fn(showExportProgress).catch((err) => {
        hideExportProgress();
        toast.show(err?.message ? `Export failed: ${err.message}` : "Export failed", "error");
      });
    },
    [toast],
  );

  const handleDelete = useCallback(async () => {
    const clip = window.legacyState?.currentClip;
    if (!clip) return;
    const ok = await confirm({
      title: "Delete clip",
      message: `Move “${clip.customName}” to the Recycle Bin?`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const originalName = clip.originalName as string;
    try {
      await window.legacyPlayer?.closePlayer();
      const res = await window.clips.deleteClip(originalName);
      if (res && res.success === false) throw new Error(res.error);
      removeClips([originalName]);
      toast.show("Moved to the Recycle Bin", "success");
    } catch (err) {
      toast.show(
        (err as Error)?.message ? `Failed to delete: ${(err as Error).message}` : "Failed to delete clip",
        "error",
      );
    }
  }, [confirm, removeClips, toast]);

  useEffect(() => {
    const player = window.legacyPlayer;
    const state = window.legacyState;
    if (!player || !state || initedRef.current) return;
    initedRef.current = true;

    state.clipLocation = clipLocation;
    window.clips
      .getSettings()
      .then((s) => {
        state.settings = s ?? {};
      })
      .catch(() => {
        state.settings = state.settings ?? {};
      });

    // player keybindings (space/f/,/./[/] etc.) from settings
    void initKeybindings();

    // discord presence: initial "Browsing clips", idle poll, focus re-assert
    initDiscordPresence();

    // grid navigation: arrows/enter on the library grid (player closed)
    initGridKeyboardNavigation();

    // gamepad: 16ms poll, button/stick routing, quit confirm, grid nav
    initGamepad({
      navigateToVideo: (direction) => navigate(direction),
      // no pointer to drive the view with, so a copy with its saved settings
      exportDefault: () => exportViewRef.current?.quickCopy(),
      exportVideo: () => runExport(exportVideoWithFileSelection),
      confirm: (options) => confirm(options),
    });

    const byId = (id: string) => document.getElementById(id);
    // hover-preview scrub video, kept in a ref so both effects share it
    if (!tempVideoRef.current) {
      const tv = document.createElement("video");
      tv.crossOrigin = "anonymous";
      tv.preload = "auto";
      tv.muted = true;
      tv.style.display = "none";
      document.body.appendChild(tv);
      tempVideoRef.current = tv;
    }
    const tempVideo = tempVideoRef.current;

    const elements = {
      videoPlayer: byId("video-player"),
      frameCanvas: byId("frame-canvas"),
      clipTitle: byId("clip-title"),
      progressBarContainer: byId("progress-bar-container"),
      progressBar: byId("progress-bar"),
      trimStart: byId("trim-start"),
      trimEnd: byId("trim-end"),
      playhead: byId("playhead"),
      loadingOverlay: byId("loading-overlay"),
      playerOverlay: byId("player-overlay"),
      videoClickTarget: byId("video-click-target"),
      // the glow samples frames in useLiveGlow, not legacy's AmbientGlowManager
      ambientGlowCanvas: null,
      fullscreenPlayer: byId("fullscreen-player"),
      videoControls: byId("video-controls"),
      volumeButton: byId("volume-button"),
      volumeSlider: byId("volume-slider"),
      volumeContainer: byId("volume-container"),
      audioTracksPanel: byId("audio-tracks-panel"),
      speedButton: byId("speed-button"),
      speedSlider: byId("speed-slider"),
      speedContainer: byId("speed-container"),
      speedText: byId("speed-text"),
      currentTimeDisplay: byId("current-time"),
      totalTimeDisplay: byId("total-time"),
      previewElement: byId("timeline-preview"),
      tempVideo,
    };

    const noop = () => {};
    const callbacks = {
      logCurrentWatchSession,
      initializeVolumeControls: null,
      getCachedClipData: () => null,
      getThumbnailPath: (name: string) => window.clips.getThumbnailPath(name),
      // legacy calls this on open/seek (skips Private clips) and close/edit; gated on
      // enableDiscordRPC inside the module
      updateDiscordPresenceForClip: (clip: { originalName: string; customName: string; tags?: string[] }, isPlaying: boolean) =>
        updateDiscordPresenceForClip(clip, isPlaying),
      showCustomAlert: (msg: unknown) => {
        const text = String(msg);
        const alertCode = alertCodeFor(text);
        if (alertCode) {
          reportEvent("legacy_alert_shown", {
            kind: "error",
            severity: "error",
            surface: "player",
            // per-path fingerprint, so one noisy alert can't hide the others
            fingerprint: fingerprint(`legacy_alert_shown:${alertCode}`),
            context: { alert_code: alertCode },
          });
        }
        // no window.alert/confirm here: on windows electron stops delivering keystrokes to inputs
        // after a native dialog, so titles could not be renamed until a restart
        toast.show(text, alertCode ? "error" : "success", alertCode ? 6000 : 3200);
      },
      showCustomConfirm: (msg: unknown) =>
        confirm({ title: "Reset trim", message: String(msg), confirmLabel: "Reset" }),
      isBenchmarkMode: window.__benchmarkConfig?.enabled === true,
      updateDiscordPresence: (details: string, state?: string | null) =>
        updateDiscordPresence(details, state ?? null),
      markEditing: (kind: "trim") => markEditing(kind),
      getActionFromEvent: (e: KeyboardEvent) => getActionFromEvent(e),
      navigateToVideo: (direction: number) => navigate(direction),
      updateNavigationButtons: () => updateNavButtons(),
      showExportProgress: (current: number, total: number, clipboard?: boolean) =>
        showExportProgress(current, total, Boolean(clipboard)),
      exportAudioWithFileSelection: () => runExport(exportAudioWithFileSelection),
      exportVideoWithFileSelection: () => runExport(exportVideoWithFileSelection),
      exportAudioToClipboard: () => runExport((p) => exportAudio(null, p)),
      exportDefault: () => setExportOpen((o) => !o),
      confirmAndDeleteClip: () => void handleDelete(),
      toggleFavorite: () => toggleFavoriteRef.current(),
      // player re-enables grid nav (library/gridNavigation.ts) on close while a gamepad is
      // connected (player-legacy:1747)
      enableGridNavigation: (startName?: string) => enableGridNavigation(startName),
      disableGridNavigation: () => disableGridNavigation(),
      openCurrentGridSelection: () => openCurrentGridSelection(),
      moveGridSelection: (direction: GridDirection) => moveGridSelection(direction),
      // flush runs on every close/switch (legacy flushPendingClipEdits); unchanged titles skip the
      // write, the redundant save-custom-name IPC showed up in perf traces
      saveTitleChange: (clipName: string, old: string, newName: string) =>
        old === newName ? Promise.resolve(true) : renameRef.current(clipName, newName),
      clearSaveTitleTimeout: () => window.clearTimeout(titleTimerRef.current),
      removeClipTitleEditingListeners: noop,
      updateClipDisplay: noop,
      revealClip: (name: string, at?: number, duration?: number) => revealClip(name, at, duration),
      getVisibleClips: () => getVisibleCards(),
    };

    try {
      player.init(elements, callbacks);

      // mirrors legacy: key handlers bound on document before each open, detached by closePlayer;
      // openClip is the one chokepoint all opens funnel through, addEventListener dedupes repeats
      const rawOpenClip = player.openClip.bind(player);
      player.openClip = (originalName: string, customName: string) => {
        // dev profiler: labels trace "open-clip" instead of "pointerdown:clip-card"; no-op unless HUD is on
        (window as unknown as { __perf?: { interaction(l: string): void } }).__perf?.interaction("open-clip");
        // opening the player marks watched (grid click + prev/next land here); hover previews don't
        markWatchedRef.current([originalName]);
        stageOpen(originalName);
        document.addEventListener("keydown", player.handleKeyPress);
        document.addEventListener("keyup", player.handleKeyRelease);
        return rawOpenClip(originalName, customName);
      };
    } catch (err) {
      console.error("[VideoPlayer] legacy init failed:", err);
      // stays broken after this; console-only logging was why it never surfaced in the field
      reportEvent("player_init_failed", { kind: "crash", severity: "error", surface: "player", error: err });
    }

    // Start hidden; legacy openClip() reveals it.
    const overlay = byId("player-overlay");
    const fs = byId("fullscreen-player");
    if (overlay) overlay.style.display = "none";
    if (fs) fs.style.display = "none";
  }, [clipLocation]);

  useEffect(() => {
    if (window.legacyState) window.legacyState.clipLocation = clipLocation;
  }, [clipLocation]);

  // legacy fires clip-open-state once its batched IPC lands; the waveform can trail it by a
  // measurement when the clip was never warmed
  useEffect(() => {
    const onOpenState = (e: Event) => {
      const { originalName, openState } = (e as CustomEvent<{ originalName: string; openState: Record<string, unknown> }>).detail;
      setSession({
        originalName,
        thumbnailPath: (openState.thumbnailPath as string | null) ?? null,
        waveform: (openState.waveform as ClipWaveform | null) ?? null,
      });
      setTracks(null);
      loadClip(originalName, ((openState.layers as { items?: Layer[] } | null)?.items ?? []) as Layer[]);
    };
    document.addEventListener("clip-open-state", onOpenState);
    const offReady = window.clips.onAnalysisReady(({ clipName, waveform }) => {
      setSession((s) => (s && s.originalName === clipName ? { ...s, waveform } : s));
    });
    // master level, from legacy's slider updates
    const onVolume = (e: Event) => {
      const v = (e as CustomEvent<number>).detail;
      if (Number.isFinite(v)) setMasterVolume(v);
    };
    document.addEventListener("player-volume", onVolume);
    // fired by the mixer on init, colour/hide/mute/level changes and dispose (empty list)
    const onTracks = (e: Event) => {
      const view = (e as CustomEvent<TrackView[]>).detail;
      setTracks(view && view.length > 0 ? view : null);
    };
    document.addEventListener("audio-tracks-changed", onTracks);
    const onFocus = (e: Event) => {
      const ord = (e as CustomEvent<number | null>).detail;
      setTrackFocus(Number.isFinite(ord) ? ord : null);
    };
    document.addEventListener("audio-track-focus", onFocus);
    // open/close both go through body.player-open in legacy
    let wasOpen = document.body.classList.contains("player-open");
    const observer = new MutationObserver(() => {
      const open = document.body.classList.contains("player-open");
      setIsOpen(open);
      if (wasOpen && !open) stageRelease();
      wasOpen = open;
      if (!open) {
        setSession(null);
        setTracks(null);
        if (getLayers().clip) closeClip();
      }
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    return () => {
      document.removeEventListener("clip-open-state", onOpenState);
      document.removeEventListener("player-volume", onVolume);
      document.removeEventListener("audio-tracks-changed", onTracks);
      document.removeEventListener("audio-track-focus", onFocus);
      offReady();
      observer.disconnect();
    };
  }, []);

  useEffect(() => setClipPitch(settings.speedPitch), [settings.speedPitch]);

  // chrome show/hide rules, one place for keys, mouse, open and drags
  useEffect(() => {
    const overlay = document.getElementById("player-overlay");
    const controls = document.getElementById("video-controls");
    const video = document.getElementById("video-player") as HTMLVideoElement | null;
    if (!overlay || !controls || !video) return;
    return installChromeVisibility({
      overlay,
      controls,
      video: () => video,
      isOpen: () => document.body.classList.contains("player-open"),
    });
  }, []);

  // layers: volume automation, speed, zoom and sounds from the playhead, and their keys ahead of
  // the player's
  useEffect(() => installLayerAudio(), []);
  useEffect(() => installSpeedLayers(), []);
  useEffect(() => installZoom(), []);
  useEffect(() => installSoundLayers(), []);
  useEffect(() => installLayerKeys(), []);

  // play/pause drives watch-session active-time + discord presence (ticker while playing, frozen
  // while paused); pause also fires before ended and on switch/close
  useEffect(() => {
    const video = document.getElementById("video-player") as HTMLVideoElement | null;
    if (!video) return;
    const onMeta = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) setAspect(video.videoWidth / video.videoHeight);
    };
    video.addEventListener("loadedmetadata", onMeta);
    const onPlay = () => {
      watchRef.current.lastPlay = Date.now();
      const clip = window.legacyState?.currentClip;
      if (clip) updateDiscordPresenceForClip(clip, true);
    };
    const onPause = () => {
      const w = watchRef.current;
      if (w.lastPlay != null) {
        w.activeMs += Date.now() - w.lastPlay;
        w.lastPlay = null;
      }
      const clip = window.legacyState?.currentClip;
      if (clip) updateDiscordPresenceForClip(clip, false);
    };
    // presence carries the playback position as timestamps, a speed change moves the end
    const onRate = () => {
      const clip = window.legacyState?.currentClip;
      if (clip) updateDiscordPresenceForClip(clip, !video.paused);
    };
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("ratechange", onRate);
    return () => {
      video.removeEventListener("loadedmetadata", onMeta);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("ratechange", onRate);
    };
  }, []);

  // streamed export progress fills the toast bar between the 0%/100% set by the export helpers
  useEffect(() => {
    const unsub = window.clips.onExportProgress((progress: number) => {
      if (isExportViewBusy()) return;
      const pct = Math.max(0, Math.min(100, Number(progress) || 0));
      if (pct < 100) showExportProgress(pct, 100, false);
    });
    return unsub;
  }, [showExportProgress]);

  // hw encode/decode fallback notices; legacy used dismissible .fallback-notice divs, toasts now cover it
  useEffect(() => {
    const offEncode = window.clips.onShowFallbackNotice(() => {
      toast.show(
        "Exporting with software encoding (slower). For faster exports, install the NVIDIA CUDA runtime and update your graphics drivers.",
        "info",
        8000,
      );
    });
    const offDecode = window.clips.onShowDecodeFallbackNotice(
      (payload: { sourceCodec?: string; decodeAttempts?: string[] } | undefined) => {
        const codec = payload?.sourceCodec ? payload.sourceCodec.toUpperCase() : "unknown";
        const attempts = (payload?.decodeAttempts ?? []).filter((a) => a && a !== "none");
        const tried = attempts.length > 0 ? attempts.join(", ") : "hardware decode";
        toast.show(
          `Hardware decode fallback: using software decode for the ${codec} source (tried ${tried}). Export still works, but may be slower.`,
          "info",
          8000,
        );
      },
    );
    return () => {
      offEncode();
      offDecode();
    };
  }, [toast]);

  // escape-to-close is handled by the player's own keybindings; backdrop click is the fallback

  // #clip-title inline editing: debounced save, enter commits, escape cancels, via renameClip
  useEffect(() => {
    const input = document.getElementById("clip-title") as HTMLInputElement | null;
    if (!input) return;
    let original = "";
    const currentName = () =>
      window.legacyState?.currentClip?.originalName as string | undefined;

    const onFocus = () => {
      original = input.value;
    };
    const onInput = () => {
      const name = currentName();
      if (!name) return;
      const value = input.value;
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = window.setTimeout(() => {
        void renameRef.current(name, value);
      }, 300);
    };
    const onBlur = () => {
      const name = currentName();
      if (!name) return;
      window.clearTimeout(titleTimerRef.current);
      void renameRef.current(name, input.value);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        window.clearTimeout(titleTimerRef.current);
        input.value = original;
        input.blur();
      }
      // stop player keybindings (space/arrows/escape) firing while typing a title
      e.stopPropagation();
    };

    input.addEventListener("focus", onFocus);
    input.addEventListener("input", onInput);
    input.addEventListener("blur", onBlur);
    input.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(titleTimerRef.current);
      input.removeEventListener("focus", onFocus);
      input.removeEventListener("input", onInput);
      input.removeEventListener("blur", onBlur);
      input.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // hidden temp <video> tracks the current clip; hover seeks it (throttled) and draws frames into
  // #preview-canvas; legacy updatePreview handles seek+timestamp, we own positioning + the draw
  useEffect(() => {
    const container = document.getElementById("progress-bar-container");
    const preview = document.getElementById("timeline-preview") as HTMLElement | null;
    const canvas = document.getElementById("preview-canvas") as HTMLCanvasElement | null;
    const video = document.getElementById("video-player") as HTMLVideoElement | null;
    const temp = tempVideoRef.current;
    if (!container || !preview || !canvas || !video || !temp) return;

    const onSeeked = () => {
      const ctx = canvas.getContext("2d");
      if (ctx && temp.readyState >= 2) ctx.drawImage(temp, 0, 0, canvas.width, canvas.height);
    };
    temp.addEventListener("seeked", onSeeked);

    // points the temp video at each newly-loaded clip; sizes the canvas once
    const onLoaded = () => {
      if (video.src && temp.src !== video.src) temp.src = video.src;
      canvas.width = 320;
      canvas.height = 180;
      preview.style.display = "none";
    };
    video.addEventListener("loadedmetadata", onLoaded);

    // hover: position horizontally on the cursor + throttled frame seek
    let half = 0;
    let lastSeek = 0;
    let trailing: number | undefined;
    const seekAt = (clientX: number) => {
      // updatePreview only reads e.clientX; the legacy module is loosely typed
      window.legacyPlayer?.updatePreview?.({ clientX }, { skipPosition: true });
    };
    const showAt = (clientX: number) => {
      preview.style.display = "block";
      if (!half) half = preview.offsetWidth / 2 || 100;
      const rect = container.getBoundingClientRect();
      const x = clientX - rect.left;
      preview.style.left = "0px";
      preview.style.transform = `translate3d(${x - half}px, 0, 0)`;

      const now = performance.now();
      window.clearTimeout(trailing);
      trailing = window.setTimeout(() => seekAt(clientX), 90);
      // the throttle is for <video> seeks; the frame engine answers from memory or one gop decode
      if (now - lastSeek >= (window.legacyPlayer?.frameEngineReady?.() ? 0 : 60)) {
        lastSeek = now;
        seekAt(clientX);
      }
    };
    // a trim handle dragged during playback: the preview sits on the handle, which the 0.5 s
    // min gap can hold back from the cursor, and stays up when the cursor leaves the bar
    let trimDragging = false;
    // a press that drags the playhead, or a trim handle while paused, moves the video itself: the
    // preview would only repeat it. hovering, and trim drags while playing, still get it
    let pressed = false;
    const hidePreview = () => {
      preview.style.display = "none";
      window.clearTimeout(trailing);
    };
    const onMove = (e: MouseEvent) => {
      if (!trimDragging && !pressed) showAt(e.clientX);
    };
    const onLeave = () => {
      if (!trimDragging) hidePreview();
    };
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      pressed = true;
      hidePreview();
    };
    const onUp = () => {
      pressed = false;
    };
    const onTrimDrag = (e: Event) => {
      const time = (e as CustomEvent<{ time: number | null }>).detail?.time;
      if (time == null || !video.duration) {
        trimDragging = false;
        hidePreview();
        return;
      }
      trimDragging = true;
      const rect = container.getBoundingClientRect();
      showAt(rect.left + (time / video.duration) * rect.width);
    };
    container.addEventListener("mousemove", onMove);
    container.addEventListener("mouseleave", onLeave);
    container.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    container.addEventListener("trim-drag-preview", onTrimDrag);

    return () => {
      temp.removeEventListener("seeked", onSeeked);
      video.removeEventListener("loadedmetadata", onLoaded);
      container.removeEventListener("mousemove", onMove);
      container.removeEventListener("mouseleave", onLeave);
      container.removeEventListener("mousedown", onDown);
      window.removeEventListener("mouseup", onUp);
      container.removeEventListener("trim-drag-preview", onTrimDrag);
      window.clearTimeout(trailing);
    };
  }, []);

  const glow = settings.ambientGlow;
  useEffect(() => {
    if (!isOpen) setExportOpen(false);
  }, [isOpen]);

  const thumbUrl = session?.thumbnailPath ? `file://${session.thumbnailPath}` : null;
  useLiveGlow(getPlayerVideo, glowCanvases, thumbUrl, glow, isOpen && glow.enabled);
  const glowStyle = {
    "--glow-blur": `${glow.blur}px`,
    "--glow-sat": glow.saturation,
    "--glow-opacity": glow.opacity,
  } as CSSProperties;

  return (
    <>
    <div
      id="player-overlay"
      onMouseDown={(e) => {
        const t = e.target as HTMLElement;
        backdropPressRef.current = t.id === "player-overlay" || t.id === "player-container";
      }}
      onClick={(e) => {
        // a click on the backdrop closes the player, but only when the press started there too: a
        // drag (trim, speed, mixer) released outside the frame lands its click on the backdrop
        const t = e.target as HTMLElement;
        const onBackdrop = t.id === "player-overlay" || t.id === "player-container";
        // with the export view up the backdrop closes the view, the player stays
        if (onBackdrop && backdropPressRef.current) {
          if (exportOpenRef.current) setExportOpen(false);
          else void window.legacyPlayer?.closePlayer();
        }
        backdropPressRef.current = false;
      }}
    >
      {/* ExportView adds .exporting and takes it off once its exit has played */}
      <div id="player-container" style={glowStyle}>
        {/* the playing video bled out behind the frame (useLiveGlow); two layers, a wide slow hue
            drift and a tight one breathing with the frame */}
        {glow.enabled ? <canvas ref={glowWideRef} className="pl-glow pl-glow-wide" aria-hidden="true" /> : null}
        {/* stage is the inset area; the frame takes the video's own aspect inside it so no letterbox
            ever shows as black, the glow fills the rest */}
        <div className="pl-stage" style={{ "--ar": aspect } as CSSProperties}>
        {glow.enabled ? <canvas ref={glowFrameRef} className="pl-glow pl-glow-frame" aria-hidden="true" /> : null}
        {/* same box as the frame, so the chevrons hang just outside its edges whatever its aspect */}
        <div className="pl-frame-box">
          <button
            id="prev-video"
            className="video-nav-button"
            type="button"
            aria-label="Previous"
            onClick={(e) => {
              e.stopPropagation();
              navigate(-1);
            }}
          >
            <ChevronLeft size={18} strokeWidth={2.2} />
          </button>
          <button
            id="next-video"
            className="video-nav-button"
            type="button"
            aria-label="Next"
            onClick={(e) => {
              e.stopPropagation();
              navigate(1);
            }}
          >
            <ChevronRight size={18} strokeWidth={2.2} />
          </button>
        </div>
        <div id="fullscreen-player">
          <div id="video-container">
            <div
              id="video-click-target"
              onClick={() => {
                // legacy's native listener toggled play/pause before this ran, so paused is already the new state
                const video = document.getElementById("video-player") as HTMLVideoElement | null;
                setFlash((f) => ({ n: f.n + 1, playing: !!video && !video.paused }));
                if (getLayers().sel) select(null);
              }}
            />
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <video id="video-player" />
            {/* paused frames from player-legacy/frame-engine.js, over the video while it seeks */}
            <canvas id="frame-canvas" aria-hidden="true" />
            <div id="loading-overlay">
              <div className="loading-spinner" />
            </div>
            {flash.n > 0 ? (
              <div key={flash.n} className="pl-flash" aria-hidden="true">
                <svg width="30" height="30" viewBox="0 0 24 24" fill="#fff">
                  <path d={flash.playing ? "M7 5l12 7-12 7z" : "M7 5h4v14H7zM13 5h4v14h-4z"} />
                </svg>
              </div>
            ) : null}
          </div>
          <LayerStage />
          <div id="video-controls">
            {/* top: title pill left, actions pill right */}
            <div id="top-controls">
              <div className="pl-pill pl-title">
                <input type="text" id="clip-title" placeholder="Clip title" spellCheck={false} />
                <FavoriteStar
                  on={Boolean(session && allClips.find((c) => c.originalName === session.originalName)?.isFavorite)}
                  onToggle={() => toggleFavoriteRef.current()}
                />
              </div>
              <div className="pl-pill pl-actions">
                <button
                  id="export-button"
                  type="button"
                  className={exportOpen ? "on" : undefined}
                  title="Export (Ctrl: copy with your last settings, Shift: audio to clipboard, Ctrl+Shift: audio file)"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (e.ctrlKey && e.shiftKey) runExport(exportAudioWithFileSelection);
                    else if (e.ctrlKey) exportViewRef.current?.quickCopy();
                    else if (e.shiftKey) runExport((p) => exportAudio(null, p));
                    else setExportOpen((o) => !o);
                  }}
                >
                  <Download size={12} />
                  Export
                </button>
                <button
                  id="share-button"
                  className={shareConnected ? undefined : "share-hidden"}
                  type="button"
                  title="Publish to Setsu"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShareOpen(true);
                  }}
                >
                  <Upload size={12} />
                  Post to feed
                </button>
                <button
                  id="delete-button"
                  type="button"
                  aria-label="Delete"
                  title="Delete"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDelete();
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>

            {/* bottom pill: volume, time, timeline, duration, speed, fullscreen */}
            <div id="bottom-controls" className="pl-pill pl-bar">
              <LayerTags tracks={tracks} open={isOpen} onHeight={setTagsHeight} />
              <LayerInspector tracks={tracks} tagsHeight={tagsHeight} />
              <div id="volume-container">
                <div id="audio-tracks-panel" className="hidden" />
                <button
                  id="volume-button"
                  type="button"
                  aria-label="Volume"
                  onWheel={(e) => {
                    // wheel nudges every track together, or the master level on single-track clips
                    const delta = e.deltaY < 0 ? 0.05 : -0.05;
                    const manager = window.legacyPlayer?.getActiveAudioTracksManager?.();
                    if (manager) manager.nudgeAll(delta);
                    else window.legacyPlayer?.changeVolume(delta);
                  }}
                />
                {/* loudness matched: legacy toggles .normalized on the button, the sparkle sits on its corner */}
                <span className="pl-auto-mark" aria-hidden="true">
                  <Sparkle size={10} strokeWidth={2.2} fill="currentColor" />
                </span>
                <input type="range" id="volume-slider" min="0" max="2" step="0.1" defaultValue="1" className="collapsed" />
              </div>
              <div id="current-time">0:00</div>
              <Timeline
                waveform={session?.waveform ?? null}
                tracks={tracks}
                open={isOpen}
                gain={masterVolume}
                focus={trackFocus ?? layerFocus}
                layers={layers}
                selected={selLayer}
              />
              <div id="total-time">0:00</div>
              <AddLayer tracks={tracks} />
              <div id="speed-container">
                {/* legacy writes these two; the drum is what the user sees */}
                <button id="speed-button" type="button" tabIndex={-1} aria-hidden="true">
                  <span id="speed-text">1x</span>
                </button>
                <input type="range" id="speed-slider" min="0.5" max="2" step="0.25" defaultValue="1" className="collapsed" aria-hidden="true" />
                <SpeedDrum />
              </div>
              <button id="fullscreen-button" type="button" aria-label="Fullscreen">
                <Maximize size={14} />
              </button>
            </div>
          </div>
        </div>
        </div>
        <ExportView
          open={exportOpen && isOpen}
          onClose={() => setExportOpen(false)}
          source={aspect}
          clipName={session?.originalName ?? null}
          createdAt={allClips.find((c) => c.originalName === session?.originalName)?.createdAt ?? null}
          waveform={session?.waveform ?? null}
          tracks={tracks}
          handle={exportViewRef}
          thumb={thumbUrl}
          playerOpen={isOpen}
        />
      </div>
    </div>

    {/* legacy markup, positioned fixed at document level (outside the overlay stacking context) so it stays visible */}
    <ExportProgress/>

    <ShareModal open={shareOpen} onClose={() => setShareOpen(false)} />
    </>
  );
}

// DOM is driven imperatively by legacy code after init; memo keeps app-shell state changes from
// re-rendering this large static tree
export default memo(VideoPlayer);
