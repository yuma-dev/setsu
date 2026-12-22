// the export view's half of an export: the shape and look graph, the setsu ending, gif, split
// tracks. ffmpeg.js runs the encode, this only builds filter strings and finds files
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app } = require('electron');

// the ending's parts, rendered from the tiktok-export project (agents notes): the outro starts on
// white, so the clip's last 0.8 s blows out to white and the two butt together. its sound starts
// 1.75 s before the outro, under the blow out, while the clip's own sound fades over 0.7 s
const ENDING_S = 5;
const ENDING_SOUND_LEAD = 1.75;
const BLOWOUT_S = 0.8;
const WHITE_S = 0.35;
const CLIP_FADE_S = 0.7;

const LOOKS = new Set(['orig', 'crop', 'blur', 'stack', 'framed']);
const QUALITY_PRESET = {
  small: 'compact',
  balanced: 'balanced',
  high: 'quality_first',
  max: 'max_quality'
};
const AV1_CRF = { small: 40, balanced: 34, high: 30, max: 24 };

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

function endingDir() {
  // packaged: resources/endings (extraResources), dev: assets/endings in the repo
  const packed = process.resourcesPath && path.join(process.resourcesPath, 'endings');
  if (packed && fs.existsSync(packed)) return packed;
  return path.join(__dirname, '..', 'assets', 'endings');
}

/** the ending picture closest to the shape, cropped to it later, and the sound */
function endingFiles(outW, outH) {
  const dir = endingDir();
  const video = path.join(dir, outW / outH < 1 ? 'ending-916.mp4' : 'ending-169.mp4');
  const sound = path.join(dir, 'ending-sound.m4a');
  if (!fs.existsSync(video) || !fs.existsSync(sound)) return null;
  return { video, sound };
}

/** what the renderer sent, checked and filled in. null when it isn't a view export */
function normalizeView(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const outW = even(Math.min(4096, Math.max(16, Number(raw.outW) || 0)));
  const outH = even(Math.min(4096, Math.max(16, Number(raw.outH) || 0)));
  if (!(outW > 16 && outH > 16)) return null;
  const gif = raw.format === 'gif';
  const quality = QUALITY_PRESET[raw.quality] ? raw.quality : 'balanced';
  return {
    look: LOOKS.has(raw.look) ? raw.look : 'orig',
    aim: Math.max(0, Math.min(1, Number(raw.aim) / 100 || 0.5)),
    outW,
    outH,
    gif,
    fps: gif ? (Number(raw.gifFps) === 30 ? 30 : 15) : (Number(raw.fps) === 30 ? 30 : 60),
    quality,
    discord: Boolean(raw.discord) && !gif,
    codec: !gif && raw.codec === 'av1' ? 'av1' : 'h264',
    split: Boolean(raw.split) && !gif,
    ending: Boolean(raw.ending),
    card: raw.card && typeof raw.card === 'object' ? raw.card : null,
    title: typeof raw.title === 'string' ? raw.title : ''
  };
}

/** the export preset whose tuning matches the view's quality pick */
function presetFor(view) {
  return view.discord ? 'discord_quality' : QUALITY_PRESET[view.quality];
}

function av1Crf(view) {
  return AV1_CRF[view.quality] || 34;
}

/** framed: the card comes from the renderer as a png with the clip's slot cut out, written next to
 * the output so it goes with the temp folder */
async function writeCard(view, dir) {
  const c = view.card;
  if (view.look !== 'framed' || !c || typeof c.png !== 'string') return null;
  const slot = c.slot || {};
  const s = {
    x: Math.round(Number(slot.x) || 0),
    y: Math.round(Number(slot.y) || 0),
    w: even(Number(slot.w) || 0),
    h: even(Number(slot.h) || 0)
  };
  if (!(s.w > 2 && s.h > 2)) return null;
  const strip = (d) => Buffer.from(d.replace(/^data:image\/png;base64,/, ''), 'base64');
  const card = path.join(dir, 'card.png');
  await fs.promises.writeFile(card, strip(c.png));
  return { card, slot: s };
}

/** the blurred fill behind blur and stack: a small cover copy scaled back up is the blur, the
 * multiply matches the preview's brightness(0.55) */
function blurFill(src, out, W, H) {
  const bw = even(W / 8);
  const bh = even(H / 8);
  return `[${src}]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=4:2,scale=${W}:${H}:flags=bicubic,colorchannelmixer=rr=0.55:gg=0.55:bb=0.55,eq=saturation=1.3[${out}]`;
}

/** a crop of the source at the target ratio, aim 0..1 along the axis that has room */
function cropTo(srcW, srcH, ratio, aim) {
  if (srcW / srcH > ratio) {
    const cw = Math.min(srcW, even(srcH * ratio));
    return `crop=${cw}:${srcH}:${Math.round((srcW - cw) * aim)}:0`;
  }
  const ch = Math.min(srcH, even(srcW / ratio));
  return `crop=${srcW}:${ch}:0:${Math.round((srcH - ch) * aim)}`;
}

/**
 * video graph from [inLabel] (the clip with its layers, source size) to [outLabel]: trim to the
 * clip's length, shape and look, frame rate, then the ending or the gif palette
 */
function buildViewVideo({ inLabel, outLabel, view, srcW, srcH, outDur, cardInput, cardFiles, endingInput }) {
  const W = view.outW;
  const H = view.outH;
  const ratio = W / H;
  const parts = [];
  const trim = `trim=duration=${outDur.toFixed(4)},setpts=PTS-STARTPTS`;
  parts.push(`[${inLabel}]${trim}[vt]`);

  let look = view.look;
  // stack only works when the shape is taller than the source by enough to hold a zoom under it
  const bandH = even(W / (srcW / srcH));
  const t0 = Math.round(H * 0.05);
  const seam = Math.max(2, Math.round(W * 0.004));
  const zoomTop = t0 + bandH + seam;
  if (look === 'stack' && H - zoomTop < H * 0.2) look = 'blur';
  if (look === 'framed' && !cardFiles) look = 'blur';

  if (look === 'orig') {
    parts.push(`[vt]scale=${W}:${H}:flags=lanczos[vs]`);
  } else if (look === 'crop') {
    parts.push(`[vt]${cropTo(srcW, srcH, ratio, view.aim)},scale=${W}:${H}:flags=lanczos[vs]`);
  } else if (look === 'blur') {
    parts.push('[vt]split=2[b0][f0]', blurFill('b0', 'bg', W, H));
    parts.push(`[f0]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[fg]`);
    parts.push('[bg][fg]overlay=(W-w)/2:(H-h)/2[vs]');
  } else if (look === 'stack') {
    const zoomH = even(H - zoomTop);
    parts.push('[vt]split=3[b0][s1][s2]', blurFill('b0', 'bg', W, H));
    parts.push(`[s1]scale=${W}:${bandH}:flags=lanczos[top]`);
    parts.push(`[s2]${cropTo(srcW, srcH, W / zoomH, view.aim)},scale=${W}:${zoomH}:flags=lanczos[zoom]`);
    parts.push(`[bg][top]overlay=0:${t0}[l1]`);
    parts.push(`[l1][zoom]overlay=0:${H - zoomH},drawbox=x=0:y=${t0 + bandH}:w=${W}:h=${seam}:color=0x050608:t=fill[vs]`);
  } else {
    // the clip padded out to the card, the card on top with its slot cut out. a single png frame
    // repeats for the whole overlay, a looped png input decoded it again every frame (4x slower)
    const s = cardFiles.slot;
    parts.push(`[vt]scale=${s.w}:${s.h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${s.w}:${s.h},pad=${W}:${H}:${s.x}:${s.y}:color=black[vp]`);
    parts.push(`[${cardInput}:v]scale=${W}:${H},format=rgba[cd]`);
    parts.push('[vp][cd]overlay=0:0[vs]');
  }

  // same rate, size and format on both sides of the ending's concat. yuv for gifs too, eq only takes yuv
  const norm = `fps=${view.fps},format=yuv420p,setsar=1,settb=AVTB`;
  let last = 'vs';
  if (endingInput != null) {
    const t0b = Math.max(0, outDur - BLOWOUT_S);
    const tw = Math.max(0, outDur - WHITE_S);
    // overexpose and wash out, then white: the outro's first frame
    const ramp = `min(1,max(0,(t-${t0b.toFixed(3)})/${(BLOWOUT_S - 0.05).toFixed(3)}))`;
    parts.push(
      `[vs]${norm},eq=brightness='0.45*${ramp}':saturation='1-0.5*${ramp}':eval=frame,` +
      `fade=t=out:st=${tw.toFixed(3)}:d=${WHITE_S}:color=white[vb]`
    );
    parts.push(`[${endingInput}:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},${norm}[ve]`);
    parts.push('[vb][ve]concat=n=2:v=1:a=0[vc]');
    last = 'vc';
  } else {
    parts.push(`[vs]${norm}[vn]`);
    last = 'vn';
  }

  if (view.gif) {
    parts.push(`[${last}]split[p0][p1]`, '[p0]palettegen=stats_mode=diff[pal]', `[p1][pal]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle[${outLabel}]`);
  } else {
    parts.push(`[${last}]null[${outLabel}]`);
  }
  return parts.join(';');
}

/** the clip's sound [inLabel] under the ending: faded out, padded to the full length, the ending
 * sound mixed in from 1.75 s before the outro */
function endingAudio({ inLabel, outLabel, outDur, soundInput, withSound = true, tag = 'e' }) {
  const total = outDur + ENDING_S;
  const fmt = 'aformat=sample_rates=48000:channel_layouts=stereo';
  const fadeAt = Math.max(0, outDur - CLIP_FADE_S);
  const clip = `[${inLabel}]atrim=duration=${outDur.toFixed(4)},asetpts=N/SR/TB,${fmt},afade=t=out:st=${fadeAt.toFixed(3)}:d=${CLIP_FADE_S},apad=whole_dur=${total.toFixed(4)}`;
  if (!withSound) return `${clip}[${outLabel}]`;
  const delay = Math.max(0, Math.round((outDur - ENDING_SOUND_LEAD) * 1000));
  return [
    `${clip}[${tag}c]`,
    `[${soundInput}:a]${fmt},adelay=${delay}:all=1,apad=whole_dur=${total.toFixed(4)}[${tag}s]`,
    `[${tag}c][${tag}s]amix=inputs=2:normalize=0:duration=first[${outLabel}]`
  ].join(';');
}

/** silence the length of the clip, for a clip whose every track is off but still gets an ending */
function silentBed(outLabel, outDur) {
  return `anullsrc=r=48000:cl=stereo,atrim=duration=${outDur.toFixed(4)}[${outLabel}]`;
}

/** where Export saves: the folder the renderer remembers, else Videos/Setsu exports */
function exportFolder(dir) {
  if (typeof dir === 'string' && dir && path.isAbsolute(dir)) return dir;
  let base;
  try {
    base = app.getPath('videos');
  } catch {
    base = os.homedir();
  }
  return path.join(base, 'Setsu exports');
}

const safeName = (s) => String(s || 'clip').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'clip';

/** "name.mp4", or "name 2.mp4" and up when that is taken */
async function freePath(dir, name, ext) {
  await fs.promises.mkdir(dir, { recursive: true });
  const base = safeName(name);
  for (let i = 1; i < 1000; i++) {
    const p = path.join(dir, `${base}${i > 1 ? ` ${i}` : ''}.${ext}`);
    try {
      await fs.promises.access(p);
    } catch {
      return p;
    }
  }
  return path.join(dir, `${base} ${Date.now()}.${ext}`);
}

module.exports = {
  ENDING_S,
  normalizeView,
  presetFor,
  av1Crf,
  endingFiles,
  writeCard,
  buildViewVideo,
  endingAudio,
  silentBed,
  exportFolder,
  freePath,
  safeName
};
