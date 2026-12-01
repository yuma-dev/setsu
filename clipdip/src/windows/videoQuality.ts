// quality presets + size estimates for the recorder. numbers measured Dec 2026 on a lossless
// Rocket League 1080p60 capture with the recorder's own NVENC settings (p4, low latency).
// mirrored in src/renderer/settings/sections/clipdip/videoQuality.ts (ClipLib); the cap tiers mirror
// max_bps_for_quality in crates/core/src/config.rs and the AV1 factor crates/encoder/src/encoder.rs

export type PresetId = "space" | "balanced" | "high" | "max";

// qp is the H.264 0-51 scale for both codecs, the encoder picks the AV1 CQ with the same picture.
// id names the compare loops in assets/quality-compare
export const QUALITY_PRESETS: { id: PresetId; qp: number; label: string; desc: string; recommended?: boolean }[] = [
  { id: "space", qp: 31, label: "Space saver", desc: "Smallest files. Busy moments look soft up close." },
  { id: "balanced", qp: 29, label: "Balanced", desc: "Small files. A little softer in busy scenes." },
  { id: "high", qp: 27, label: "High quality", desc: "Looks like the game in normal viewing.", recommended: true },
  { id: "max", qp: 23, label: "Maximum", desc: "Almost identical to the game. Good for editing." },
];

// qp null = match clips, no quality boost. recordings use the clip preset's limit x1.5
export const RECORDING_PRESETS: { qp: number | null; label: string; desc: string }[] = [
  { qp: null, label: "Same as clips", desc: "Recordings look exactly like your clips." },
  { qp: 22, label: "High", desc: "A bit sharper than clips, about twice the size." },
  { qp: 19, label: "Studio", desc: "Very clean, made for YouTube uploads. 2 to 3 times the size of clips." },
  { qp: 16, label: "Near-lossless", desc: "As close to the game as it gets. Very large files." },
];

const HIGH_RATES: [number, string][] = [
  [120, "Very smooth"],
  [144, "High refresh"],
  [165, "High refresh"],
  [240, "Extreme"],
  [360, "Extreme"],
];

/**
 * snap points for the frame rate picker. 30 and 60 always, most games run at one of those; then
 * the usual high rates below the screen's own, and the screen's rate itself. recording faster than
 * the screen shows only repeats frames. no known rate (old recorder build): a plain list
 */
export function fpsChoices(screenHz: number | null | undefined): { fps: number; word: string }[] {
  const out = [
    { fps: 30, word: "Basic" },
    { fps: 60, word: "Smooth" },
  ];
  if (!screenHz) return [...out, { fps: 120, word: "Very smooth" }, { fps: 144, word: "High refresh" }];
  // a 164 Hz screen shouldn't get 165 next to its own 164
  for (const [fps, word] of HIGH_RATES) if (fps < screenHz - 2) out.push({ fps, word });
  const own = out.find((c) => Math.abs(c.fps - screenHz) <= 2);
  if (own) own.word = "Your screen";
  else out.push({ fps: screenHz, word: "Your screen" });
  return out;
}

// clip length snap points; any other value still works through the custom slider
export const LENGTH_CHOICES = [15, 30, 60, 120, 180, 300];

export const fmtLength = (s: number) => (s < 60 ? `${s} s` : s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`);

/** file size relative to 60 fps at the same quality; 120 measured 1.85x */
export const fpsSizeFactor = (fps: number) => Math.pow(Math.max(1, fps) / 60, 0.9);

export const DEFAULT_QP = 27;
export const DEFAULT_RECORDING_QP = 19;

export type Codec = "av1" | "h264";

// H.264 Rocket League 1080p60, uncapped: 56.6 Mbps at QP 20, x0.88 per QP step (fits 16-30 within 3%)
const BUSY_H264_BPS_AT_20 = 56_600_000;
const BUSY_STEP = 0.88;
// AV1 at the matched CQ: 0.74-0.86x H.264 across the presets
const AV1_SIZE = 0.78;
// calm games (PEAK, slow camera) came out ~0.5x Rocket League at the same setting
const CALM_SIZE = 0.5;
// the encoder gives AV1 75% of the H.264-sized cap
const AV1_CAP = 0.75;
const REF_PIXEL_RATE = 2560 * 1440 * 60;

/** Auto cap, 1440p60 H.264 reference. Same tiers as max_bps_for_quality. */
export function autoCapRef(qp: number): number {
  if (qp >= 30) return 40_000_000;
  if (qp >= 28) return 50_000_000;
  if (qp >= 25) return 65_000_000;
  if (qp >= 21) return 110_000_000;
  return 150_000_000;
}

/** Reference cap -> real cap at this resolution/fps, H.264. Same clamp as the pipeline. */
export function capScale(width: number, height: number, fps: number): number {
  return Math.min(4, Math.max(0.25, (width * height * Math.max(1, fps)) / REF_PIXEL_RATE));
}

export interface EstimateInput {
  qp: number;
  /** null = VBR at this average */
  vbrBps: number | null;
  /** undefined = auto, 0 = off, n = reference bps */
  capRef: number | undefined;
  width: number;
  height: number;
  fps: number;
  codec: Codec;
  audioTracks: number;
  audioBps: number;
}

export interface Estimate {
  /** MB per minute, calm and busy games, audio included */
  calm: number;
  busy: number;
  /** real cap in bps for this codec, 0 = none */
  capBps: number;
  /** busy games would run into the cap */
  capped: boolean;
}

export function estimate(i: EstimateInput): Estimate {
  const audio = i.audioTracks * i.audioBps;
  const mbMin = (bps: number) => ((bps + audio) * 60) / 8 / 1_000_000;
  if (i.vbrBps !== null) {
    return { calm: mbMin(i.vbrBps), busy: mbMin(i.vbrBps), capBps: 0, capped: false };
  }
  const ref = i.capRef === undefined ? autoCapRef(i.qp) : i.capRef;
  const capBps = ref === 0 ? 0 : ref * capScale(i.width, i.height, i.fps) * (i.codec === "av1" ? AV1_CAP : 1);
  // size follows pixels; per-frame cost drops with fps (120 fps measured 1.85x of 60)
  const scale = ((i.width * i.height) / (1920 * 1080)) * fpsSizeFactor(i.fps);
  const busy =
    BUSY_H264_BPS_AT_20 * Math.pow(BUSY_STEP, i.qp - 20) * scale * (i.codec === "av1" ? AV1_SIZE : 1);
  const limit = (bps: number) => (capBps ? Math.min(bps, capBps) : bps);
  return { calm: mbMin(limit(busy * CALM_SIZE)), busy: mbMin(limit(busy)), capBps, capped: capBps > 0 && busy > capBps };
}

/** "75 to 140 MB", or one number when calm and busy round the same */
export function fmtRange(a: number, b: number): string {
  const lo = fmtMb(a);
  const hi = fmtMb(b);
  if (lo === hi) return lo;
  const unit = lo.slice(-3);
  return unit === hi.slice(-3) ? `${lo.slice(0, -3)} to ${hi}` : `${lo} to ${hi}`;
}

export function fmtMb(mb: number): string {
  if (mb >= 1000) return `${(mb / 1000).toFixed(1)} GB`;
  return `${mb >= 100 ? Math.round(mb / 5) * 5 : Math.round(mb)} MB`;
}
