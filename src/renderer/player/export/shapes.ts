// shapes, looks and the drawing the export view shares between its preview and the framed card.
// the ffmpeg side of the same looks is main/export-view.js, keep the geometry of the two in step

export type RatioId = "orig" | "9:16" | "1:1" | "4:5" | "21:9" | "4:3" | "3:4" | "2:3";
export type Look = "orig" | "crop" | "blur" | "stack" | "framed";
export type Quality = "small" | "balanced" | "high" | "max";

export interface ExportPrefs {
  ratio: RatioId;
  look: Exclude<Look, "orig">;
  format: "mp4" | "gif";
  quality: Quality;
  discord: boolean;
  res: 720 | 1080;
  fps: 30 | 60;
  codec: "h264" | "av1";
  gifW: 480 | 640;
  gifFps: 15 | 30;
  split: boolean;
  /** the setsu ending. on by default, once turned off it stays off */
  ending: boolean;
  /** the button filled at the end, the one used last */
  primary: "copy" | "export";
  /** where Export saves, null for Videos/Setsu exports */
  folder: string | null;
}

export const PREF_DEFAULTS: ExportPrefs = {
  ratio: "orig",
  look: "crop",
  format: "mp4",
  quality: "balanced",
  discord: false,
  res: 1080,
  fps: 60,
  codec: "h264",
  gifW: 480,
  gifFps: 15,
  split: false,
  ending: true,
  primary: "copy",
  folder: null,
};

export const RATIOS: Record<RatioId, { w: number; h: number; label: string; hint: string; strong: string }> = {
  orig: { w: 0, h: 0, label: "Original", strong: "As recorded", hint: "" },
  "9:16": { w: 9, h: 16, label: "9:16", strong: "TikTok, Shorts, Reels", hint: "" },
  "1:1": { w: 1, h: 1, label: "1:1", strong: "Square", hint: ", fits every feed" },
  "4:5": { w: 4, h: 5, label: "4:5", strong: "Instagram and X", hint: " feeds" },
  "21:9": { w: 21, h: 9, label: "21:9", strong: "Ultrawide", hint: ", cinema bars" },
  "4:3": { w: 4, h: 3, label: "4:3", strong: "Old school", hint: " TV shape" },
  "3:4": { w: 3, h: 4, label: "3:4", strong: "Portrait", hint: ", a bit less tall" },
  "2:3": { w: 2, h: 3, label: "2:3", strong: "Tall posts", hint: ", Pinterest" },
};
export const MAIN_RATIOS: RatioId[] = ["orig", "9:16", "1:1", "4:5"];
export const RARE_RATIOS: RatioId[] = ["21:9", "4:3", "3:4", "2:3"];

export const LOOK_LABEL: Record<Exclude<Look, "orig">, string> = { crop: "Crop", blur: "Blur", stack: "Stack", framed: "Framed" };
export const QUALITY_LABEL: Record<Quality, string> = { small: "Small", balanced: "Balanced", high: "High", max: "Max" };
export const QUALITIES: Quality[] = ["small", "balanced", "high", "max"];

export const ENDING_S = 5;

export function ratioOf(id: RatioId, source: number): number {
  return id === "orig" ? source : RATIOS[id].w / RATIOS[id].h;
}

/** stack needs room under the clip for the zoom, so only tall shapes get it */
export function looksFor(id: RatioId, source: number): Array<Exclude<Look, "orig">> {
  if (id === "orig") return [];
  return ratioOf(id, source) <= 0.75 ? ["crop", "blur", "stack", "framed"] : ["crop", "blur", "framed"];
}

export function lookNow(p: ExportPrefs, source: number): Look {
  if (p.ratio === "orig") return "orig";
  return looksFor(p.ratio, source).includes(p.look) ? p.look : "crop";
}

/** crop and stack move with a drag, unless the shape is the clip's own */
export function aimable(look: Look, a: number, source: number): boolean {
  return (look === "crop" || look === "stack") && Math.abs(a - source) > 0.01;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** output pixels. mp4 picks the short side, a gif its width */
export function outSize(p: ExportPrefs, source: number): [number, number] {
  const a = ratioOf(p.ratio, source);
  if (p.format === "gif") return [p.gifW, even(p.gifW / a)];
  return a >= 1 ? [even(p.res * a), p.res] : [p.res, even(p.res / a)];
}

// rough bitrates at 1080p60 for the presets main maps these to, measured on a few clips. the
// size goals cap them (compact 25 MB, balanced 50 MB, quality_first 100 MB)
const KBPS: Record<Quality, number> = { small: 6000, balanced: 10000, high: 14000, max: 20000 };
const CAP_MB: Record<Quality, number> = { small: 25, balanced: 50, high: 100, max: Infinity };

/** what the size line says, a guess and worded like one */
export function sizeText(p: ExportPrefs, source: number, seconds: number): string {
  const [w, h] = outSize(p, source);
  const dur = seconds + (p.ending ? ENDING_S : 0);
  if (p.format === "gif") return `about ${Math.max(1, Math.round((w * h * p.gifFps * dur * 0.2) / 1e6))} MB`;
  if (p.discord) return "under 20 MB";
  const px = Math.pow((w * h) / (1920 * 1080), 0.75);
  const kbps = KBPS[p.quality] * px * (p.fps === 30 ? 0.7 : 1) * (p.codec === "av1" ? 0.6 : 1) + 160;
  const mb = Math.min(CAP_MB[p.quality], (kbps * dur) / 8 / 1000);
  return `about ${Math.max(1, Math.round(mb))} MB`;
}

export interface Src {
  img: CanvasImageSource;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** the part of src that fills a box of aspect a, aim 0..1 along the axis with room */
function cropRect(s: Src, a: number, aim: number): Src {
  const sa = s.w / s.h;
  if (sa > a) {
    const cw = s.h * a;
    return { ...s, x: s.x + (s.w - cw) * aim, w: cw };
  }
  const ch = s.w / a;
  return { ...s, y: s.y + (s.h - ch) * aim, h: ch };
}

const draw = (ctx: CanvasRenderingContext2D, s: Src, x: number, y: number, w: number, h: number) =>
  ctx.drawImage(s.img, s.x, s.y, s.w, s.h, x, y, w, h);

let small: HTMLCanvasElement | null = null;
/** the blurred fill behind blur and stack. a small copy scaled back up is the blur, like the
 * export's boxblur at an eighth; the dark wash matches its 0.55 multiply */
function blurFill(ctx: CanvasRenderingContext2D, s: Src, W: number, H: number) {
  small ??= document.createElement("canvas");
  const bw = Math.max(8, Math.round(W / 16));
  const bh = Math.max(8, Math.round(H / 16));
  if (small.width !== bw || small.height !== bh) {
    small.width = bw;
    small.height = bh;
  }
  const sc = small.getContext("2d");
  if (!sc) return;
  sc.filter = "blur(1.5px) saturate(1.3)";
  draw(sc, cropRect(s, W / H, 0.5), -2, -2, bw + 4, bh + 4);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(small, 0, 0, W, H);
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.fillRect(0, 0, W, H);
}

export interface CardInfo {
  title: string;
  game: string | null;
  date: string;
  font: string;
}

/** the framed card at W x H, returns where the clip goes. drawn without the clip for the export,
 * which puts the video into the slot through a rounded mask */
export function drawCard(ctx: CanvasRenderingContext2D, W: number, H: number, info: CardInfo, source: number) {
  ctx.fillStyle = "#07050f";
  ctx.fillRect(0, 0, W, H);
  const g = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.5);
  g.addColorStop(0, "rgba(120,40,220,0.3)");
  g.addColorStop(0.55, "rgba(61,3,215,0.08)");
  g.addColorStop(1, "rgba(61,3,215,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  const cw = W / 100;
  const ch = H / 100;
  const gameSize = Math.min(3.4 * cw, 4.6 * ch);
  const titleSize = Math.min(7 * cw, 9 * ch);
  const dateSize = Math.min(3 * cw, 3.6 * ch);
  const gap = Math.min(2.2 * cw, 2.6 * ch);
  const sw = Math.min(90 * cw, 58 * ch * source);
  const sh = sw / source;
  const rows = (info.game ? gameSize + gap : 0) + titleSize * 1.15 + gap + sh + gap + dateSize;
  let y = (H - rows) / 2;

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  if (info.game) {
    ctx.fillStyle = "rgba(255,255,255,0.56)";
    ctx.font = `600 ${gameSize}px ${info.font}`;
    ctx.fillText(fit(ctx, info.game, W * 0.85), W / 2, y);
    y += gameSize + gap;
  }
  ctx.fillStyle = "#f4f4f6";
  ctx.font = `800 ${titleSize}px ${info.font}`;
  ctx.fillText(fit(ctx, info.title, W * 0.9), W / 2, y);
  y += titleSize * 1.15 + gap;
  const slot = { x: Math.round((W - sw) / 2), y: Math.round(y), w: Math.round(sw), h: Math.round(sh), r: Math.min(3 * cw, 3 * ch) };
  y += sh + gap;
  ctx.fillStyle = "rgba(255,255,255,0.34)";
  ctx.font = `500 ${dateSize}px ${info.font}`;
  ctx.fillText(info.date, W / 2, y);
  return slot;
}

function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}...`).width > max) t = t.slice(0, -1);
  return `${t.trimEnd()}...`;
}

/** one frame of the preview, the same geometry the export builds in main/export-view.js */
export function drawLook(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  look: Look,
  s: Src,
  aim: number,
  card: CardInfo | null,
): void {
  const sa = s.w / s.h;
  if (look === "orig") {
    draw(ctx, cropRect(s, W / H, 0.5), 0, 0, W, H);
    return;
  }
  if (look === "crop") {
    draw(ctx, cropRect(s, W / H, aim), 0, 0, W, H);
    return;
  }
  if (look === "framed" && card) {
    const slot = drawCard(ctx, W, H, card, sa);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(slot.x, slot.y, slot.w, slot.h, slot.r);
    ctx.clip();
    draw(ctx, cropRect(s, slot.w / slot.h, 0.5), slot.x, slot.y, slot.w, slot.h);
    ctx.restore();
    return;
  }
  const bandH = W / sa;
  const t0 = H * 0.05;
  const seam = Math.max(2, W * 0.004);
  const zoomTop = t0 + bandH + seam;
  blurFill(ctx, s, W, H);
  if (look === "stack" && H - zoomTop >= H * 0.2) {
    const zoomH = H - zoomTop;
    draw(ctx, s, 0, t0, W, bandH);
    draw(ctx, cropRect(s, W / zoomH, aim), 0, H - zoomH, W, zoomH);
    ctx.fillStyle = "#050608";
    ctx.fillRect(0, t0 + bandH, W, seam);
    return;
  }
  // blur, and stack or framed when they can't be drawn
  const fw = Math.min(W, H * sa);
  const fh = fw / sa;
  draw(ctx, s, (W - fw) / 2, (H - fh) / 2, fw, fh);
}

/** the card at output size with the clip's slot cut out, rounded, for main's framed graph. the
 * slot goes even, yuv420p can't place odd offsets */
export function cardPngs(W: number, H: number, info: CardInfo, source: number) {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const raw = drawCard(ctx, W, H, info, source);
  const ev = (n: number) => Math.round(n / 2) * 2;
  const slot = { x: ev(raw.x), y: ev(raw.y), w: ev(raw.w), h: ev(raw.h) };
  // destination-out erases by the fill's alpha, the date's grey would leave the card over the clip
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = "#000";
  ctx.beginPath();
  ctx.roundRect(slot.x, slot.y, slot.w, slot.h, raw.r);
  ctx.fill();
  return { png: c.toDataURL("image/png"), slot };
}
