// Ambient types for the window.clips IPC facade exposed by preload.js: typed
// seam between the React renderer and the unchanged Electron main process.
// Method names are camelCase wrappers over kebab-case IPC channels.

// mirror of clipdip's TOML config (clipdip crates/core/src/config.rs); every
// field is serde-defaulted on the Rust side, so partial objects are fine

/** Mode-tagged enum table; replaced whole on patch, never merged. */
export type ClipdipRateControl =
  | { mode: "constant_qp"; qp: number }
  | { mode: "vbr"; avg_bps: number };

export type ClipdipRecordingQuality =
  | { mode: "match_clips" }
  | { mode: "constant_qp"; qp: number };

/** Kind-tagged audio source entry; fallbacks is an ordered list of device ids
 *  tried when the entry above doesn't start ("default" = system default).
 *  device_name rides along with a pin so the engine can find the endpoint again
 *  after windows hands it a new id (usb port change, driver reinstall). */
export type ClipdipAudioSource =
  | { kind: "system_loopback"; device_id?: string; device_name?: string; fallbacks?: string[] }
  | { kind: "microphone"; device_id?: string; device_name?: string; fallbacks?: string[] }
  | { kind: "process_loopback"; process_name?: string };

export interface ClipdipConfig {
  replay_seconds?: number;
  video?: {
    output_index?: number;
    capture_backend?: "auto" | "wgc" | "dxgi";
    fps?: number;
    bitrate_bps?: number;
    include_cursor?: boolean;
    gop_seconds?: number;
    codec?: "prefer_av1" | "force_h264" | "force_av1";
    /** Bitrate ceiling override: absent = automatic per quality tier, 0 = uncapped, n = bps at the
     *  1440p60 H.264 reference (scaled to the real setup). null in a patch removes it (back to auto). */
    quality_cap_bps?: number | null;
    rate_control?: ClipdipRateControl;
    recording_quality?: ClipdipRecordingQuality;
  };
  audio?: {
    sources?: ClipdipAudioSource[];
    include_mix?: boolean;
  };
  output?: {
    directory?: string;
    filename_stem?: string;
    ffmpeg_path?: string | null;
    keep_sidecars?: boolean;
    audio_bitrate_bps?: number;
  };
  hotkey?: {
    save_clip?: string;
    rename_clip?: string;
    toggle_recording?: string;
  };
  notifications?: {
    enabled?: boolean;
    sound?: boolean;
    corner?: "top_left" | "top_right" | "bottom_left" | "bottom_right";
    auto_dismiss_secs?: number;
    health_alerts?: boolean;
  };
  metadata?: {
    enabled?: boolean;
    capture_icon?: boolean;
    ignored_processes?: string[];
  };
  /** enabled: call roster on save; presence: detected game as Discord rich presence;
   * live: per extension settings for live game details (see LiveExtension) */
  discord?: {
    enabled?: boolean;
    presence?: boolean;
    presence_hidden?: string[];
    live?: Record<string, Record<string, unknown>>;
    competing?: boolean;
  };
  telemetry?: { enabled?: boolean };
  playtime?: { enabled?: boolean };
  profile?: { report_interval_ms?: number };
  [key: string]: unknown;
}

/** Where a clip's playback volume comes from; gain fields only when source is normalized. */
/** main/experiments.js list() */
export interface ExperimentItem {
  id: string;
  title: string;
  description: string;
  stage: "alpha" | "beta" | "tweak";
  since: string;
  recorder: boolean;
  /** the user's choice */
  on: boolean;
  /** what runs this session */
  active: boolean;
  restartNeeded: boolean;
  struck: { at: string; reason: string; by: string; detail?: string; version: string; revision: number } | null;
  retry: boolean;
  killed: { reason: string } | null;
  everOn: boolean;
}

export interface ExperimentsState {
  /** SETSU_EXPERIMENTS is set, toggles do nothing */
  forced: boolean;
  items: ExperimentItem[];
}

export interface ExperimentNotice {
  id: string;
  title: string;
  kind: "struck" | "remote";
  reason: string;
  at: string;
}

export interface VolumeDetail {
  volume: number;
  source: "custom" | "normalized" | "default";
  measured: boolean;
  gain?: number;
  gainDb?: number;
  lufs?: number;
  /** headroom cap kept the clip under target so its peaks stay below -1 dBTP */
  capped?: boolean;
  /** per-track matching: track ordinal to gain */
  trackGains?: Record<number, number> | null;
}

export interface AnalysisProgress {
  running: boolean;
  /** workers hold while a clip plays or an export runs */
  paused: boolean;
  pending: number;
  total: number;
  done: number;
  /** from the recent pace; null until a few clips have finished */
  etaSeconds: number | null;
}

export interface LoudnessEntry {
  name: string;
  lufs: number;
  peak: number | null;
}

/** one audio stream's level envelope, `rate` windows per second, dBFS (-90 is silence) */
/** what ExportView sends to main/export-view.js */
export interface ExportClipOptions {
  clipName: string;
  start: number;
  end: number;
  volume: number;
  speed: number;
  audioMix: unknown[] | null;
  destination: "clipboard" | "file";
  view: {
    look: "orig" | "crop" | "blur" | "stack" | "framed";
    /** 0..100 along the axis the crop can move */
    aim: number;
    outW: number;
    outH: number;
    format: "mp4" | "gif";
    quality: "small" | "balanced" | "high" | "max";
    discord: boolean;
    fps: number;
    codec: "h264" | "av1";
    gifFps: number;
    split: boolean;
    ending: boolean;
    title: string;
    /** framed only: the card as a png data url at output size with the slot cut out */
    card?: { png: string; slot: { x: number; y: number; w: number; h: number } } | null;
  };
}

export interface WaveformTrack {
  ordinal: number;
  streamIndex: number;
  peak: number[];
  rms: number[];
}

/** a thing on the clip's timeline; times are clip seconds, x/y the centre in % of the frame */
export type LayerAnim = "none" | "fade" | "pop" | "zoom" | "slide" | "drop" | "side" | "wipe" | "type";
export type TextStyle = "clean" | "outline" | "box" | "loud";
interface LayerBase {
  id: string;
  start: number;
  end: number;
}
export interface VolumeLayer extends LayerBase {
  kind: "volume";
  /** audio track ordinal, or every track */
  track: "all" | number;
  /** 0..4, 1 = unchanged */
  level: number;
  /** seconds of ramp at each end */
  fade: number;
}
interface VisualBase extends LayerBase {
  x: number;
  y: number;
  ain: LayerAnim;
  aout: LayerAnim;
  /** seconds the show and hide animations take, 0.35 when unset */
  din?: number;
  dout?: number;
  /** 0..1, 1 when unset */
  opacity?: number;
}
export interface TextLayer extends VisualBase {
  kind: "text";
  text: string;
  style: TextStyle;
  color: string;
  /** font size in % of the frame width */
  size: number;
  /** details, each in em of the font size; unset means what the style gives */
  outline?: number;
  shadow?: number;
  boxOpacity?: number;
  spacing?: number;
  /** set on lines the subtitle generator made, so a new run can replace them */
  source?: "subtitles";
  /** audio track ordinal a subtitle line was heard on, for colouring by track */
  speaker?: number;
  /** png the export burns in, rendered at refW px frame width; null until rendered */
  raster: { file: string; w: number; h: number; refW: number; key: string } | null;
}
interface MediaBase extends VisualBase {
  /** width in % of the frame width */
  w: number;
  /** local file in the clip's layers_media folder, null while a gif downloads */
  file: string | null;
  /** width / height */
  aspect: number;
}
export interface GifLayer extends MediaBase {
  kind: "gif";
  gif: { id: string; title: string; url: string };
}
export interface ImageLayer extends MediaBase {
  kind: "image";
}
/** punch-in on a spot of the frame; blur boxes zoom with it, text and media when follow says so */
export interface ZoomLayer extends LayerBase {
  kind: "zoom";
  /** centre of the zoomed view, % of the frame */
  x: number;
  y: number;
  /** 1.1..4 */
  scale: number;
  /** seconds the move in and the move out take */
  ease: number;
  /** sorted by t; unset or empty means x/y/scale hold for the whole layer */
  keys?: ZoomKey[];  /** which layers on top zoom with the video; unset means text and media do, subtitles stay put */
  follow?: ZoomFollow[];
}
export type ZoomFollow = "text" | "subtitles" | "media";
/** the zoom's view t seconds after the layer's start; between keys it eases like the move in */
export interface ZoomKey {
  t: number;
  x: number;
  y: number;
  scale: number;
}
/** slow motion or fast forward for a part, on top of the clip's own speed */
export interface SpeedLayer extends LayerBase {
  kind: "speed";
  /** 0.25..4 */
  rate: number;
  /** false leaves sound layers at normal speed through this part */
  sounds?: boolean;
  /** how the sound is retimed: tape (absent) lets the pitch follow the speed like a record, keep
   * holds it (rubberband in the export) */
  pitch?: "tape" | "keep";
}
export type BlurMode = "blur" | "pixelate";
/** hides a box of the frame, in source pixels so it follows a zoom */
export interface BlurLayer extends LayerBase {
  kind: "blur";
  /** centre and size, % of the frame */
  x: number;
  y: number;
  w: number;
  h: number;
  mode: BlurMode;
  /** 0..1 */
  strength: number;
}
/** an audio file played from start; speed layers change its tempo unless they are set not to */
export interface SoundLayer extends LayerBase {
  kind: "sound";
  /** local file in the clip's layers_media folder */
  file: string | null;
  name: string;
  /** 0..2 */
  level: number;
  /** seconds of fade at each end */
  fade: number;
  /** length of the file in seconds, 0 until known */
  duration: number;
}
export type Layer = VolumeLayer | TextLayer | GifLayer | ImageLayer | ZoomLayer | SpeedLayer | BlurLayer | SoundLayer;
export type VisualLayer = TextLayer | GifLayer | ImageLayer;
export type LayerKind = Layer["kind"];

export interface KlipyGif {
  id: string;
  title: string;
  /** small animated webp for the picker */
  preview: string;
  /** gif the layer downloads */
  url: string;
  width: number;
  height: number;
}

export interface ClipWaveform {
  rate: number;
  tracks: WaveformTrack[];
}

export interface LoudnessSummary {
  enabled: boolean;
  /** null means auto (library median) */
  targetLufs: number | null;
  effectiveTarget: number;
  median: number | null;
  headroomDbtp: number;
  maxGainDb: number;
  /** boosts stop here, cuts go to maxGainDb */
  maxBoostDb: number;
  /** clips under this are never raised */
  quietLufs: number;
  measured: number;
  entries: LoudnessEntry[];
  scan: AnalysisProgress;
}

/** WASAPI endpoint from `clipdip --list-audio-devices`. */
export interface AudioDeviceInfo {
  /** Stable WASAPI device ID; pin it via audio.sources[].device_id. */
  id: string;
  friendly_name: string;
  flow: "Render" | "Capture";
  /** System default endpoint for its flow. */
  is_default: boolean;
}

/** Display from `clipdip --list-monitors`; index maps to video.output_index. */
export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  is_primary?: boolean;
}

/** Filename template token from `clipdip --filename-variables`. */
export interface FilenameVariable {
  token: string;
  description: string;
  example?: string;
}

/** Live game details extension from `clipdip --live-extensions`. Its settings live in clipdip's
 * config under `discord.live[id]`: `enabled` plus each option's key. */
/** A SET_ACTIVITY payload as clipdip sends it (subset the settings preview renders). */
export interface DiscordActivity {
  /** 0 Playing, 3 Watching, 5 Competing */
  type?: number;
  name?: string;
  details?: string;
  state?: string;
  timestamps?: { start?: number; end?: number };
  assets?: { large_image?: string; large_text?: string; small_image?: string; small_text?: string };
  party?: { id?: string; size?: [number, number] };
  buttons?: Array<{ label: string; url: string }>;
}

export interface LiveExtension {
  id: string;
  name: string;
  /** Discord application ids of the games it covers */
  game_ids: string[];
  /** wide banner art for its settings page */
  art: string | null;
  /** false for card data every game shares (Steam hours), toggled with the game card */
  listed: boolean;
  /** a Steam game, so hours played applies */
  steam_game: boolean;
  /** moments the preview can show, in session order */
  scenarios: Array<{ key: string; label: string }>;
  blurb: string;
  setup: string | null;
  credits: Array<{ project: string; author: string; url: string; license: string }>;
  options: Array<
    | { key: string; label: string; description: string; type: "toggle"; default: boolean }
    | {
        key: string;
        label: string;
        description: string;
        type: "choice";
        default: string;
        choices: Array<{ value: string; label: string }>;
      }
  >;
}

/** Discord RPC connection state (control status response's discord field). */
export type DiscordStatus =
  | { state: "disabled" }
  | { state: "connecting" }
  | { state: "discord_not_running" }
  | { state: "needs_authorization" }
  | { state: "connected"; user: string }
  | { state: "error"; message: string };

/** Control `status` response payload (merged with ok:true). */
export interface LiveStatus {
  pipeline_running: boolean;
  /** Most recent pipeline error; cleared when the pipeline (re)starts. */
  pipeline_error: string | null;
  buffer_stats: {
    measuring: boolean;
    mb_per_minute: number;
    clip_mb: number;
    buffered_secs: number;
  };
  discord: DiscordStatus;
  /** Per-source audio state (status's audio_sources): config wants vs what's actually recording, empty while down. */
  audio_sources?: ClipdipAudioSourceStatus[];
  version: string;
}

/** One audio source's live state, for the settings repair banner. */
export interface ClipdipAudioSourceStatus {
  index: number;
  kind: "system_loopback" | "microphone";
  /** Configured primary device's display name ("System default", a friendly name, or "(disconnected device)"). */
  wanted: string;
  /** Friendly name of the device actually recording; null = silent. */
  using: string | null;
  on_fallback: boolean;
  missing: boolean;
}

/** Generic control-server response; `not_running` when clipdip is down. */
export interface ClipdipControlResult {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

// telemetry wire payloads (preload to main via telemetry-report); context/dims:
// numbers/booleans/enum strings only, never names/paths/ids

export type TelemetryKind =
  | "crash"
  | "error"
  | "silent_failure"
  | "data_loss"
  | "degraded"
  | "custom";

export type TelemetrySeverity = "debug" | "info" | "warning" | "error" | "fatal";

/** Forced to one of these by main; anything else lands as `renderer`. */
export type TelemetrySurface = "renderer" | "player" | "preload" | "worker";

export interface TelemetryWireEvent {
  /** snake_case, 3-64 chars, matches /^[a-z0-9_]{3,64}$/. */
  code: string;
  kind?: TelemetryKind;
  severity?: TelemetrySeverity;
  surface?: TelemetrySurface;
  context?: Record<string, unknown>;
  message?: string;
  /** Grouping key; main coalesces on code + fingerprint. */
  fingerprint?: string;
  coalesceMs?: number;
}

export interface TelemetryWireMetric {
  name: string;
  value: number;
  unit?: "ms" | "bytes" | "count" | "ratio" | "mbps";
  /** Max three keys, enum-ish values; free strings explode cardinality. */
  dims?: Record<string, string | number | boolean>;
}

/** Max 50 events and 100 metrics per message; extras are dropped by main. */
export interface TelemetryReport {
  events?: TelemetryWireEvent[];
  metrics?: TelemetryWireMetric[];
}

// settings > storage (main/storage.js, main/overlaps.js)

export interface StorageSummary {
  location: string;
  /** whole clip folder */
  total: number;
  clips: { bytes: number; count: number };
  metadata: { bytes: number; analysis: number; audioTracks: number; layersMedia: number; other: number };
  icons: number;
  otherFiles: number;
  /** userData/thumbnail-cache, outside the clip folder */
  thumbnails: number;
  speechModel: { bytes: number; installed: boolean };
  disk: { free: number; size: number } | null;
  at: number;
}

export interface StorageRow {
  name: string;
  size: number;
  mtimeMs: number;
  /** null until probed or analyzed */
  duration: number | null;
  trim: { start: number; end: number } | null;
}

/** two saves that share footage; offset = where `later` starts inside `earlier`, seconds */
export interface OverlapPair {
  key: string;
  earlier: string;
  later: string;
  earlierSize: number;
  laterSize: number;
  earlierDuration: number;
  laterDuration: number;
  offset: number;
  overlap: number;
  mergedDuration: number;
  contained: boolean;
  method: "audio" | "timestamp";
  /** audio match strength 0-1, null when only the file times were used */
  confidence: number | null;
}

export interface OverlapState {
  pairs: OverlapPair[];
  scanning: boolean;
  scanned: boolean;
}

export type StorageJobSpec =
  | { kind: "merge" | "keep-longer"; key: string; label?: string }
  | { kind: "delete" | "shrink"; names: string[]; label?: string };

export interface StorageJobProgress {
  id: number;
  kind: StorageJobSpec["kind"];
  state: "queued" | "running" | "done" | "failed";
  progress: number;
  label?: string;
  phase?: string;
  index?: number;
  total?: number;
  name?: string;
  error?: string;
}

export interface StorageJobResult {
  merged?: string;
  kept?: string;
  removed?: string[];
  shrunk?: Array<{ name: string; freed: number; keyframe: number; trimCleared: boolean }>;
  skipped?: Array<{ name: string; reason: string }>;
  failed?: Array<{ name: string; error: string } | string>;
  bytesFreed?: number;
  bytesBefore?: number;
  bytesAfter?: number;
  tags?: string[] | null;
  encoder?: string;
}

type ClipsUnsubscribe = () => void;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ClipsEventCallback = (...args: any[]) => void;

/** game a clip was recorded in, from the recorder or the library backfill */
export interface PlaytimeSpan {
  s: number;
  e: number;
}

export interface PlaytimeGameSpan extends PlaytimeSpan {
  id: string;
  name: string;
  icon: string | null;
  /** ms the game was open but not in front */
  away: number;
  live?: boolean;
}

export interface PlaytimePerson {
  /** discord user id */
  id: string;
  name: string;
  avatar: string | null;
}

/** a stretch of a voice call with one roster, the user included */
export interface PlaytimeCallSpan extends PlaytimeSpan {
  ch: string;
  name: string | null;
  who: PlaytimePerson[];
  live?: boolean;
}

export interface PlaytimeData {
  pc: PlaytimeSpan[];
  games: PlaytimeGameSpan[];
  /** empty before the recorder logged calls; older play only has clip participants to go on */
  calls: PlaytimeCallSpan[];
  /** unix ms where game history starts; pc time imported from the windows event log can go further back */
  gamesSince: number | null;
}

export interface ClipGame {
  /** Discord application id, or steam:<appid> / epic:<id> */
  id: string;
  name: string;
  steam_appid: string | null;
  icon_url?: string | null;
}

/** a game with how many of the library's clips are from it */
export interface LibraryGame {
  id: string;
  name: string;
  /** Discord or Steam art */
  icon_url: string | null;
  /** the exe icon clipdip extracted, used when there's no art */
  iconPath: string | null;
  count: number;
}

/** a Set game picker result */
export interface GameSearchResult {
  id: string;
  name: string;
  icon_url: string | null;
  steam_appid: string | null;
}

/** a game in the recap: Discord art, the exe icon clipdip saved as the fallback */
export interface RecapGameRef {
  name: string;
  icon: string | null;
  iconPath: string | null;
}

export interface RecapFriend {
  id: string;
  name: string;
  user: string;
  clips: number;
  /** day of year of the first clip together */
  first: number;
  games: Array<RecapGameRef & { n: number }>;
  av: string | null;
  color: string;
}

/** days are 0-based days of the recap year */
export interface RecapData {
  year: number;
  /** first day covered, "2025-10-21"; day numbers count from it. missing means Jan 1 of year */
  from?: string;
  /** last day covered, "Oct 19" */
  through: string;
  fps: number;
  /** whoever the recorder sees in nearly every voice clip, null without voice data */
  owner: { id: string; name: string; handle: string; avatar: string | null } | null;
  clips: {
    count: number;
    seconds: number;
    bytes: number;
    named: number;
    trimmed: number;
    /** clips whose length isn't known (no thumbnail metadata yet); their seconds are missing from seconds */
    noDuration?: number;
    activeDays: number;
    streak: { a: number; b: number; len: number } | null;
    /** latest clip of a night, "04:57" */
    latest: { t: string; day: number } | null;
  };
  byHour: number[];
  /** the top games, each with its own colour */
  games: Array<RecapGameRef & { color: string }>;
  /** [day, hour 6-30 (after midnight counts to the night before), game (index, -1 none, 99 other), seconds, friends in voice] */
  pts: Array<[number, number, number, number, number]>;
  friends: RecapFriend[];
  /** clips two friends share, keyed "idA-idB" */
  pairs: Record<string, number>;
  /** first clip with voice participants */
  voiceDay: number | null;
  /** s/e: average kept range as a share of the clip; surv: share of trimmed clips keeping each 60th */
  trims: { n: number; s: number; e: number; surv: number[] };
  act: Record<string, number>;
  exports: Record<string, number>;
  speeds: Record<string, number>;
  watch: {
    sessions: number;
    seconds: number;
    /** the clip watched for real (10 s or more) the most times; sessions counts those watches */
    top: RecapWatchTop | null;
  };
  longestTitle: string | null;
}

/** whether a year has enough for the recap, from main's clip list alone */
export interface RecapEligibility {
  ok: boolean;
  clips: number;
  days: number;
  need: { clips: number; days: number };
}

export interface RecapWatchTop {
  file: string;
  title: string;
  sessions: number;
  seconds: number;
  video: string;
  poster: string | null;
  game: string | null;
  date: string;
  start: number;
  end: number;
  speed: number;
}

export interface ClipVideoStream {
  codec: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  /** bits per second, null without a detail probe */
  bitRate: number | null;
  pixFmt: string | null;
}

export interface ClipAudioStream {
  name: string;
  codec: string | null;
  channels: number | null;
  layout: string | null;
  sampleRate: number | null;
  bitRate: number | null;
  language: string | null;
  isDefault: boolean;
}

export interface ClipProperties {
  path: string;
  folder: string;
  fileName: string;
  size: number;
  /** ms since epoch, file system times */
  createdAt: number;
  modifiedAt: number;
  /** the recorder's .date, null for clips without one */
  recordedAt: number | null;
  /** seconds, null when the probe failed */
  duration: number | null;
  /** whole-file average, bits per second */
  bitRate: number | null;
  video: ClipVideoStream | null;
  audio: ClipAudioStream[];
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface ClipsApi {
  getClips(): Promise<any[]>;
  getNewClipInfo(fileName: string): Promise<any>;
  /** Pass the names from getClips to spare main a second library walk. */
  getNewClipsInfo(knownNames?: string[]): Promise<{ newClips: string[]; totalNewCount?: number }>;
  /** Total disk usage (bytes) of the configured clip folder. Cached ~4 min in main. */
  getClipsFolderSize(): Promise<{ bytes: number }>;
  /** cached two minutes in main unless forced */
  getStorageSummary(force?: boolean): Promise<StorageSummary | null>;
  getStorageRows(): Promise<StorageRow[]>;
  /** probes up to 60 clips that had no cached duration */
  getStorageDurations(names: string[]): Promise<Record<string, number | null>>;
  /** startIfIdle kicks off the first scan when the deferred startup one hasn't run yet */
  getOverlaps(startIfIdle?: boolean): Promise<OverlapState>;
  rescanOverlaps(): Promise<OverlapState>;
  dismissOverlap(key: string): Promise<OverlapState>;
  /** queued in main, one job at a time; progress on onStorageProgress */
  runStorageJob(spec: StorageJobSpec): Promise<StorageJobResult>;
  getStorageJob(): Promise<StorageJobProgress | null>;
  markClipsWatched(clipNames: string[]): Promise<void>;
  /** clips count as new again until next opened */
  markClipsUnwatched(clipNames: string[]): Promise<void>;
  /** detail runs a real ffprobe for bitrates, pixel format and channel layout; the default reads the moov only */
  getClipProperties(clipName: string, detail?: boolean): Promise<ClipProperties>;
  /** summed size and cached durations; missingDurations counts clips never probed */
  getClipStats(clipNames: string[]): Promise<{ size: number; duration: number; missingDurations: number }>;
  openClipExternal(clipName: string): Promise<{ success: boolean; error?: string }>;
  /** puts the file itself on the clipboard, pastes in Explorer like a copied file */
  /** one clip or several, as files Explorer and Discord can paste */
  copyClipFile(clipNames: string | string[]): Promise<{ success: boolean }>;
  /** hands the files to an os drag; call from dragstart after preventDefault */
  startClipDrag(clipNames: string[]): void;
  /** exports each clip as the menu's clipboard export would; main hands the result to the os drag
   * or the parked card of drag `id` (see dragFollow). quiet: the card or a cancel already said it */
  exportForDrag(
    id: string,
    items: { name: string; title: string; start: number; end: number; volume: number; speed: number; audioMix?: unknown }[],
  ): Promise<{ success: true } | { success: false; error: string; quiet?: boolean }>;
  /** the held drag of an export; x and y are the pointer in screen coordinates */
  dragFollow(
    msg:
      | { type: "start"; id: string; count: number; x: number; y: number }
      | { type: "move"; id: string; x: number; y: number }
      | { type: "up"; id: string }
      | { type: "cancel"; id: string },
  ): void;
  getClipPaths(clipNames: string[]): Promise<string[]>;
  deleteClip(clip: any): Promise<any>;
  saveClipListImmediately(): Promise<any>;
  getClipLocation(): Promise<string>;
  setClipLocation(location: string): Promise<any>;
  getGameIcon(game: string): Promise<any>;
  getGameIconsBatch(
    clipNames: string[],
  ): Promise<Record<string, { path: string | null; title: string | null; discord: unknown; game: ClipGame | null } | null>>;
  getClipParticipants(clipNames: string[]): Promise<{
    people: Array<{
      id: string;
      username: string;
      global_name: string | null;
      nick: string | null;
      bot: boolean;
      avatar_url: string | null;
      count: number;
    }>;
    byClip: Record<string, string[]>;
  }>;
  getLibraryGames(clipNames: string[]): Promise<{ games: LibraryGame[]; byClip: Record<string, string> }>;
  /** games clipdip has shown in the Discord status, newest first; last_seen is unix ms */
  getPlayedGames(): Promise<Array<{ id: string; name: string; icon_url: string | null; last_seen: number }>>;
  /** empty query lists `libraryGames` back; otherwise library games rank first */
  searchGames(query: string, libraryGames: LibraryGame[]): Promise<GameSearchResult[]>;
  /** null marks the clips as not a game */
  setClipGame(clipNames: string[], game: GameSearchResult | null): Promise<{ written: number }>;
  /** null when a pass was already running */
  runGameBackfill(): Promise<{ tagged: number; without: number } | { error: string } | null>;

  /** clipdip's playtime log, oldest first, unix ms; `live` marks the game running right now */
  getPlaytime(): Promise<PlaytimeData>;
  deletePlaytime(): Promise<{ success: boolean }>;
  /** dominant hue per icon url, null for black and white art */
  playtimeIconHues(urls: string[]): Promise<Record<string, { h: number; s: number } | null>>;

  getRecap(year: number): Promise<RecapData>;
  /** cheap, cached ten minutes in main; the rail button only shows when ok */
  recapEligible(year: number): Promise<RecapEligibility>;
  /** https urls and file paths to data urls, null where one failed */
  recapInlineImages(srcs: string[]): Promise<Record<string, string | null>>;
  /** card is the exported png as a data url; works signed out too, as an anonymous share */
  shareRecap(input: { year: number; payload: unknown; card: string }): Promise<{ success: boolean; url?: string; anonymous?: boolean; status?: number; error?: string }>;
  recapShareState(year: number): Promise<{ url: string; anonymous: boolean } | null>;
  unshareRecap(year: number): Promise<{ success: boolean; status?: number; error?: string }>;
  openRecapShare(year: number): Promise<void>;
  saveRecapCard(pngDataUrl: string, fileName: string): Promise<{ saved: boolean; path?: string }>;
  copyRecapCard(pngDataUrl: string): Promise<boolean>;
  /** the recap's dev mixer levels, null until saved once */
  loadRecapMix(): Promise<unknown>;
  /** writes recap-mix.json to userData, resolves with its path */
  saveRecapMix(mix: unknown): Promise<string>;

  saveCustomName(originalName: string, customName: string): Promise<{ success: boolean; customName?: string; error?: string }>;
  getClipInfo(clip: any): Promise<any>;
  getTrim(clipName: string): Promise<any>;
  saveTrim(clipName: string, start: number, end: number): Promise<any>;
  deleteTrim(clipName: string): Promise<any>;
  getSpeed(clipName: string): Promise<number>;
  saveSpeed(clipName: string, speed: number): Promise<any>;
  getVolume(clipName: string): Promise<number>;
  saveVolume(clipName: string, volume: number): Promise<any>;
  getLayers(clipName: string): Promise<{ items: Layer[] }>;
  /** keep: media files the undo history still points at, spared from cleanup */
  saveLayers(clipName: string, items: Layer[], keep?: string[]): Promise<{ success: boolean; error?: string }>;
  writeLayerText(clipName: string, id: string, bytes: Uint8Array): Promise<{ file: string }>;
  pickLayerImage(clipName: string): Promise<{ file: string } | null>;
  pickLayerSound(clipName: string): Promise<{ file: string; name: string } | null>;
  /** copies a media file from another clip's layers into this one, for paste */
  copyLayerMedia(clipName: string, file: string): Promise<{ file: string }>;
  downloadLayerGif(clipName: string, gif: { id: string; url: string }): Promise<{ file: string }>;
  searchGifs(query: { q?: string; page?: number }): Promise<{ items: KlipyGif[]; hasNext: boolean; error?: string }>;
  subtitlesStatus(): Promise<{ installed: boolean; cli: boolean; model: boolean }>;
  installSubtitles(): Promise<{ installed: boolean }>;
  /** removes engine and models, for seeing the first run again */
  uninstallSubtitles(): Promise<{ installed: boolean }>;
  /** streams are ffprobe stream indexes, mixed when several; times are clip seconds */
  transcribeSubtitles(request: { clipName: string; streams: number[]; start: number; end: number; language?: string }): Promise<{
    lines: Array<{ start: number; end: number; text: string }>;
    language: string;
  }>;
  getClipTags(clipName: string): Promise<string[]>;
  getClipTagsBatch(clipNames: string[]): Promise<Record<string, string[]>>;
  saveClipTags(clipName: string, tags: string[]): Promise<any>;
  /** writes or removes the empty .favorite marker for each clip */
  setClipsFavorite(clipNames: string[], favorite: boolean): Promise<{ success: boolean; error?: string }>;
  /** Hover-preview start seconds (trim.start or cached-duration midpoint); never probes. */
  getPreviewStartTime(clipName: string): Promise<number>;
  /** Effective volume: the custom .volume file, else the loudness-matched gain, else 1. */
  getVolumeDetail(clipName: string): Promise<VolumeDetail>;
  /** Drops the custom level; resolves to the detail that now applies. */
  resetVolume(clipName: string): Promise<VolumeDetail>;
  getLoudnessSummary(): Promise<LoudnessSummary>;
  /** One-round-trip bundle of everything the player reads on clip open. */
  getClipOpenState(clipName: string): Promise<any>;
  /** Probe and extract audio tracks for a clip at idle so its open is a cache hit. */
  warmClipOpen(clipName: string): Promise<void>;
  /** Per-track level envelope for the timeline; null while it is being measured. */
  getClipWaveform(clipName: string): Promise<ClipWaveform | null>;
  /** queue state plus how many clips already have a sidecar, out of the library size */
  getAnalysisProgress(): Promise<AnalysisProgress & { analyzed: number; libraryTotal: number }>;
  /** drops every analysis and the loudness index, then listens to the whole library again */
  resetAudioAnalysis(): Promise<{ ok: boolean }>;

  extractAudioTracks(...args: any[]): Promise<any>;
  getTrackState(...args: any[]): Promise<any>;
  saveTrackState(...args: any[]): Promise<any>;
  getTrackPreferences(...args: any[]): Promise<any>;
  /** dev builds only: new palette, every saved track color dropped; resolves to the colors */
  devRerollTrackPalette(): Promise<string[]>;
  saveTrackPreferences(...args: any[]): Promise<any>;

  loadGlobalTags(): Promise<any>;
  saveGlobalTags(tags: any): Promise<any>;
  restoreMissingGlobalTags(...args: any[]): Promise<any>;
  removeTagFromAllClips(tag: string): Promise<any>;
  updateTagInAllClips(oldTag: string, newTag: string): Promise<any>;
  getTagPreferences(): Promise<any>;
  saveTagPreferences(prefs: any): Promise<any>;

  getThumbnailPath(...args: any[]): Promise<any>;
  getThumbnailPathsBatch(...args: any[]): Promise<any>;
  /** average thumbnail colour per clip name, "#rrggbb" */
  getThumbColors(): Promise<Record<string, string>>;
  setThumbColors(colors: Record<string, string>): void;
  generateThumbnailsProgressively(...args: any[]): Promise<any>;
  regenerateThumbnailForTrim(...args: any[]): Promise<any>;

  exportVideo(...args: any[]): Promise<any>;
  exportTrimmedVideo(...args: any[]): Promise<any>;
  exportAudio(...args: any[]): Promise<any>;
  /** the export view's copy (destination clipboard) and export (file), see main/export-view.js */
  exportClip(opts: ExportClipOptions): Promise<{ success: boolean; error?: string; path?: string; encoder?: string; size?: number | null }>;
  /** the folder Export saves into: dir when set, else Videos/Setsu exports */
  exportFolder(dir?: string | null): Promise<string>;
  exportPickFolder(current?: string | null): Promise<string | null>;
  exportReveal(filePath: string): Promise<void>;
  openSaveDialog(...args: any[]): Promise<any>;
  revealClip(...args: any[]): Promise<any>;
  openClipFolder(): Promise<{ success: boolean; error?: string }>;
  resetClipCache(...args: any[]): Promise<any>;

  getSettings(): Promise<any>;
  saveSettings(settings: any): Promise<any>;
  getDefaultKeybindings(): Promise<any>;

  openFolderDialog(): Promise<any>;
  openExeDialog(): Promise<string | null>;
  openFolderDialogSteelseries(): Promise<any>;
  showDiagnosticsSaveDialog(...args: any[]): Promise<any>;

  updateDiscordPresence(...args: any[]): Promise<any>;
  /** asset name (logo, art_*, badge_*) to its CDN url on ClipLib's Discord app */
  getDiscordAssets(): Promise<Record<string, string>>;
  toggleDiscordRpc(...args: any[]): Promise<any>;
  clearDiscordPresence(): Promise<any>;

  testShareConnection(...args: any[]): Promise<any>;
  startCliplibAuth(...args: any[]): Promise<any>;
  disconnectCliplibAuth(): Promise<any>;
  shareClip(...args: any[]): Promise<any>;
  getShareUsers(...args: any[]): Promise<any>;
  /** Generic authenticated JSON call against the ClipLib share API (path relative to /api). */
  shareApiRequest(request: {
    method?: string;
    path: string;
    body?: unknown;
    /** 404 is an expected answer, not a failure worth reporting */
    allow404?: boolean;
  }): Promise<{ success: boolean; status?: number; data?: unknown; error?: string }>;
  /** Pick a banner image via the native dialog and upload it to /users/me/banner. */
  shareUploadBanner(): Promise<{
    success: boolean;
    status?: number;
    error?: string;
    canceled?: boolean;
    data?: unknown;
  }>;

  checkForUpdates(): Promise<any>;
  /** Download the latest installer, launch it, and quit (main auto-installs). */
  startUpdate(): Promise<{ success: boolean }>;
  openUpdatePage(url?: string | null): Promise<{ success: boolean; url?: string; error?: string }>;
  getAppVersion(): Promise<string>;

  generateDiagnosticsZip(...args: any[]): Promise<any>;
  uploadSessionLogs(...args: any[]): Promise<any>;
  uploadDiagnosticsBundle(...args: any[]): Promise<any>;
  experimentsList(): Promise<ExperimentsState>;
  experimentsSet(id: string, on: boolean): Promise<ExperimentsState>;
  experimentsNotices(): Promise<ExperimentNotice[]>;
  experimentsRelaunch(): Promise<{ relaunched: boolean }>;
  experimentsRemote(block: unknown): void;
  logWatchSession(...args: any[]): Promise<any>;
  getFfmpegVersion(): Promise<string>;
  getExportAccelerationStatus(): Promise<any>;
  importSteelseriesClips(...args: any[]): Promise<any>;
  quitApp(): Promise<any>;

  // source benchmark runner, handlers exist only in benchmark mode
  benchmarkGetResults(): Promise<any>;
  benchmarkOutputResult(result: any): Promise<boolean>;
  benchmarkOutputMarker(marker: string, payload: any): Promise<boolean>;
  benchmarkOutputComplete(data: any): Promise<boolean>;
  benchmarkQuit(): Promise<boolean>;

  // integrated clipdip binary; its own settings live in its TOML config
  clipdip: {
    getConfig(): Promise<{ exists: boolean; config: ClipdipConfig }>;
    /** Deep-merge patch into the TOML; a debounced --reload follows if running. */
    setConfig(patch: Partial<ClipdipConfig>): Promise<{ success: boolean }>;
    getStatus(): Promise<{
      running: boolean;
      binaryFound: boolean;
      configExists: boolean;
      autostart: boolean;
      /** false when the machine can't run clipdip (non-Windows / no NVIDIA GPU). */
      supported?: boolean;
      unsupportedReason?: string | null;
    }>;
    start(): Promise<{ success: boolean; error?: string; alreadyRunning?: boolean }>;
    stop(): Promise<{ success: boolean; forced?: boolean; alreadyStopped?: boolean }>;
    restart(): Promise<{ success: boolean; error?: string }>;
    setAutostart(enabled: boolean): Promise<{ success: boolean }>;
    setEnabled(enabled: boolean): Promise<{ success: boolean; error?: string }>;

    // stateless CLI queries, spawn the exe, no running instance needed
    listAudioDevices(): Promise<{ ok: boolean; error?: string; devices?: AudioDeviceInfo[] }>;
    listMonitors(): Promise<{ ok: boolean; error?: string; monitors?: MonitorInfo[] }>;
    getFilenameVariables(): Promise<{ ok: boolean; error?: string; variables?: FilenameVariable[] }>;
    previewFilename(template: string): Promise<{ ok: boolean; error?: string; preview?: string }>;
    liveExtensions(): Promise<{
      ok: boolean;
      error?: string;
      extensions?: LiveExtension[];
      games?: Record<string, { name: string; icon_url?: string | null }>;
    }>;
    livePreview(req: {
      id?: string;
      settings?: Record<string, unknown>;
      game?: string;
      icon?: string | null;
      total_clips?: number;
      scenario?: string;
      /** the Steam hours settings when they're on */
      playtime?: Record<string, unknown>;
      /** ranked matches as Competing, the user's toggle */
      competing?: boolean;
    }): Promise<{ ok: boolean; error?: string; activity?: DiscordActivity }>;
    /** several cards from one clipdip process, null where one failed */
    livePreviews(
      reqs: Array<Parameters<ClipsApi["clipdip"]["livePreview"]>[0]>,
    ): Promise<{ ok: boolean; error?: string; activities?: Array<DiscordActivity | null> }>;

    /** Generic control-server call; resolves {ok:false, error:"not_running"}
     * when clipdip isn't up, never rejects. */
    control(cmd: string, args?: Record<string, unknown>): Promise<ClipdipControlResult>;
    getLiveStatus(): Promise<({ ok: true } & LiveStatus) | { ok: false; error: string }>;
    testOverlay(stage: "flow" | "notice" | "rec_on" | "rec_off"): Promise<ClipdipControlResult>;
    discordConnect(): Promise<ClipdipControlResult>;
    discordDisconnect(): Promise<ClipdipControlResult>;
    getTelemetryStatus(): Promise<
      | { ok: true; enabled: boolean; configured: boolean; install_id: string | null }
      | { ok: false; error: string }
    >;
    setTelemetryEnabled(enabled: boolean): Promise<ClipdipControlResult>;
    uploadDiagnostics(note?: string | null): Promise<ClipdipControlResult>;
    openClipsFolder(): Promise<ClipdipControlResult>;
  };

  rendererReady(): void;
  /** Where the launcher drew its logo, in CSS px of the content area (null without the launcher). */
  getBootLogoRect(): Promise<{ x: number; y: number; w: number; h: number } | null>;
  /** Main is about to make the window opaque; set up the reveal animation. */
  onBootReveal(cb: (payload: BootRevealPayload) => void): () => void;
  /** The animation's first frame is composited; main may make the window opaque. */
  bootRevealArmed(): void;
  bootRevealFrames(stats: BootRevealFrames): void;

  /** Post a renderer batch onto the `telemetry-report` channel. Never throws. */
  telemetryReport(payload: TelemetryReport): void;

  onLog(cb: ClipsEventCallback): ClipsUnsubscribe;
  onNewClipAdded(cb: ClipsEventCallback): ClipsUnsubscribe;
  /** a listed clip's file is gone: deleted, renamed or moved outside the app */
  onClipRemoved(cb: (clipName: string) => void): ClipsUnsubscribe;
  /** the library backfill tagged these clips with their game */
  onGameInfoUpdated(cb: (clipNames: string[]) => void): ClipsUnsubscribe;
  onExperimentsChanged(cb: (state: ExperimentsState) => void): ClipsUnsubscribe;
  onAnalysisProgress(cb: (p: AnalysisProgress) => void): ClipsUnsubscribe;
  onAnalysisReady(cb: (p: { clipName: string; waveform: ClipWaveform }) => void): ClipsUnsubscribe;
  onLoudnessMeasured(cb: (p: { clipName: string; gain: number; gainDb: number; lufs: number | null; trackGains?: Record<number, number> | null }) => void): ClipsUnsubscribe;
  onCheckActivityState(cb: ClipsEventCallback): ClipsUnsubscribe;
  onCliplibAuthEvent(cb: ClipsEventCallback): ClipsUnsubscribe;
  /** Navigation deep links (cliplib://settings/<section>) forwarded by main. */
  onCliplibNavigate(cb: ClipsEventCallback): ClipsUnsubscribe;
  onExportProgress(cb: ClipsEventCallback): ClipsUnsubscribe;
  onSubtitlesProgress(cb: (p: { step: "engine" | "unpack" | "model" | "audio" | "transcribe"; progress: number; got?: number; total?: number }) => void): ClipsUnsubscribe;
  onStorageProgress(cb: (p: StorageJobProgress) => void): ClipsUnsubscribe;
  onOverlapsChanged(cb: (s: OverlapState) => void): ClipsUnsubscribe;
  onShowFallbackNotice(cb: ClipsEventCallback): ClipsUnsubscribe;
  onShowDecodeFallbackNotice(cb: ClipsEventCallback): ClipsUnsubscribe;
  onThumbnailValidationStart(cb: ClipsEventCallback): ClipsUnsubscribe;
  onThumbnailProgress(cb: ClipsEventCallback): ClipsUnsubscribe;
  onThumbnailGenerated(cb: ClipsEventCallback): ClipsUnsubscribe;
  onThumbnailGenerationFailed(cb: ClipsEventCallback): ClipsUnsubscribe;
  onThumbnailGenerationComplete(cb: ClipsEventCallback): ClipsUnsubscribe;
  onSteelseriesProgress(cb: ClipsEventCallback): ClipsUnsubscribe;
  onSteelseriesLog(cb: ClipsEventCallback): ClipsUnsubscribe;
  onShowUpdateNotification(cb: ClipsEventCallback): ClipsUnsubscribe;
  /** Fired once after a silent update landed ({version}). */
  onAppUpdated(cb: ClipsEventCallback): ClipsUnsubscribe;
  onDownloadProgress(cb: ClipsEventCallback): ClipsUnsubscribe;
  onUpdateDownloadError(cb: ClipsEventCallback): ClipsUnsubscribe;
  onUpdateDownloadComplete(cb: ClipsEventCallback): ClipsUnsubscribe;
  onShareUploadProgress(cb: ClipsEventCallback): ClipsUnsubscribe;
  onDiagnosticsProgress(cb: ClipsEventCallback): ClipsUnsubscribe;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface LegacyPlayerModule {
  init(elements: Record<string, unknown>, callbacks: Record<string, unknown>): void;
  openClip(originalName: string, customName: string): Promise<void>;
  closePlayer(): Promise<void>;
  getElements(): Record<string, HTMLElement | null>;
  applyAmbientGlowSettings(settings: unknown): void;
  changeSpeed(speed: number): void;
  resetControlsTimeout(): void;
  changeVolume(delta: number): void;
  getActiveAudioTracksManager(): {
    getExportMix(): Array<{ streamIndex: number; ordinal: number; volume: number }>;
    /** shifts every unhidden track by delta, keeping their offsets */
    nudgeAll(delta: number): void;
    /** volume layer automation, a node per track after the mixer's own gain */
    setLayerGain?(ordinal: number, gain: number): void;
  } | null;
  setupAudioContext(): void;
  /** puts the trim back, for undo */
  setTrim?(start: number, end: number): void;
  handleKeyPress(e: KeyboardEvent): void;
  handleKeyRelease(e: KeyboardEvent): void;
  [key: string]: any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

interface MixStatus {
  bundled: boolean;
  bundledVersion: string | null;
  installed: boolean;
  engineRunning: boolean;
  runningVersion: string | null;
  appRunning: boolean;
  autostart: boolean;
  busy: "setup" | "repair" | null;
  /** the installed engine is newer than the one running, a restart picks it up */
  restartPending: boolean;
  /** the service files differ from this build's, only a repair (uac) replaces them */
  serviceOutdated: boolean;
}
interface MixRecorderDevice {
  /** the look id, a mix's or source's id in the mix page */
  id: string;
  name: string;
  kind: "microphone" | "system_loopback";
  color: string | null;
  /** windows has the endpoint right now */
  available: boolean;
  recorded: boolean;
}
interface MixSetupResult {
  ok: boolean;
  cancelled?: boolean;
  restartWindows?: boolean;
  error?: string;
}

declare global {
  interface Window {
    clips: ClipsApi;
    /** set by the preload when the setsu_mix experiment is on, see main/mix/client.cjs */
    setsuMix?: {
      connect: (receive: (event: "online" | "offline" | "model", payload?: unknown) => void) => {
        close(): void;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        call(body: { cmd: string; [key: string]: unknown }): Promise<any>;
      };
      /** exe icon as a png data url, null when windows has none */
      appIcon(path: string): Promise<string | null>;
      /** asks where to save a backup or which one to open, null when cancelled. mic is the name of a mic, for a file with only that one */
      backupFile?(save: boolean, mic?: string): Promise<string | null>;
      /** the volume keys and their overlay, main/mix/overlay-prefs.cjs */
      overlay?: {
        get(): import("../renderer/mix/useOverlay").OverlayPrefs;
        set(patch: Partial<import("../renderer/mix/useOverlay").OverlayPrefs>): import("../renderer/mix/useOverlay").OverlayPrefs;
        watch(on: (prefs: import("../renderer/mix/useOverlay").OverlayPrefs) => void): () => void;
      };
      /** the standalone Setsu Mix window (main/mix/app.cjs) rather than the tab in setsu */
      standalone?: boolean;
      /** the engine exe is in Program Files, setup has run on this pc */
      installed: boolean;
      /** setsu only, main/mix/setsu.js. the standalone window has none of these */
      status?(): Promise<MixStatus>;
      setup?(): Promise<MixSetupResult>;
      repair?(): Promise<MixSetupResult>;
      restartEngine?(): Promise<{ ok: boolean; error?: string }>;
      openApp?(): Promise<{ success: boolean; error?: string }>;
      /** which mix devices the recorder records (main/mix/recorder.js) */
      recorder?: {
        list(): Promise<{ recorder: boolean; devices: MixRecorderDevice[] }>;
        set(id: string, on: boolean): Promise<{ ok: boolean; error?: string }>;
        /** adds these to a recorder that still has its two defaults */
        plan?(ids: string[]): Promise<{ ok: boolean; now: import("../renderer/mix/onboarding/plan").ClipTrack[]; next: (import("../renderer/mix/onboarding/plan").ClipTrack & { available: boolean })[] }>; replace?(ids: string[]): Promise<{ ok: boolean; error?: string }>;
      };
    };
    __benchmarkConfig?: { enabled: boolean; scenarios: string[] };
    __runAudioBenchmark?: (scenario: string, harness: unknown) => Promise<unknown>;
    __benchmarkLastOpenTimings?: {
      clipName: string;
      audioTrackCount: number;
      timings: Record<string, number>;
    };
    legacyPlayer?: LegacyPlayerModule;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    legacyState?: Record<string, any>;
  }
}

export {};

export interface BootRevealPayload {
  animate: boolean;
  /** The launcher's logo, in CSS px of the window's content area, when it drew one. */
  logo: { x: number; y: number; w: number; h: number } | null;
}

export interface BootRevealFrames {
  animated: boolean;
  frames: number;
  p95: number;
  max: number;
  over25: number;
  /** The same statistics for the seconds after the intro (bench only). */
  tail?: { frames: number; p95: number; max: number; over25: number };
}
