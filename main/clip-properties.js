'use strict';
// file facts behind the grid's right-click menu and the clip properties panel, so nobody has to
// open Explorer's properties dialog for size, dates or what the recorder wrote
const path = require('path');
const fs = require('fs').promises;
const { shell, nativeImage } = require('electron');
const fileClipboard = require('../utils/file-clipboard');
const logger = require('../utils/logger');
const mp4 = require('../player-legacy/mp4');
const media = require('./clip-media');
const { metadataSafeName } = require('./library-fs');
const { mapLimit } = require('../utils/pool');

let deps = null;

const num = (v) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : null);

function fpsOf(stream) {
  for (const raw of [stream?.avg_frame_rate, stream?.r_frame_rate]) {
    const [n, d] = String(raw || '').split('/').map(Number);
    if (n > 0 && d > 0) return n / d;
  }
  return null;
}

// same naming the player's track list uses (ffmpeg.js buildAudioTracksFromStreams)
function trackName(title, handler, ordinal) {
  const t = (title || '').trim();
  const h = (handler || '').trim();
  return t || (h && !/^sound\s*handler$/i.test(h) ? h : '') || `Track ${ordinal + 1}`;
}

async function clipPath(name) {
  const { clipLocation } = await deps.getSettings();
  if (!clipLocation || typeof name !== 'string' || !name) throw new Error('No clip folder set');
  const full = path.resolve(clipLocation, name);
  // names come from the renderer, keep them inside the library
  if (!full.startsWith(path.resolve(clipLocation) + path.sep)) throw new Error('Clip outside the library');
  return { location: clipLocation, full };
}

async function readDate(location, name) {
  try {
    const raw = await fs.readFile(path.join(location, '.clip_metadata', `${metadataSafeName(name)}.date`), 'utf8');
    const t = new Date(raw.trim()).getTime();
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

// moov read is a few ms; detail (bitrates, pixel format, channel layout) needs a real ffprobe
async function probe(file, detail) {
  if (!detail && ['.mp4', '.m4v', '.mov'].includes(path.extname(file).toLowerCase())) {
    const p = await mp4.probe(file).catch(() => null);
    if (p) {
      const v = p.streams.find((s) => s.codec_type === 'video');
      return {
        duration: p.duration,
        video: v ? { codec: v.codec_name || null, width: num(v.width), height: num(v.height), fps: fpsOf(v), bitRate: null, pixFmt: null } : null,
        audio: p.streams
          .filter((s) => s.codec_type === 'audio')
          .map((s, i) => ({
            name: trackName(s.tags?.title, s.tags?.handler_name, i),
            codec: s.codec_name || null,
            channels: num(s.channels),
            layout: null,
            sampleRate: num(s.sample_rate),
            bitRate: null,
            language: s.tags?.language || null,
            isDefault: Boolean(s.disposition?.default),
          })),
      };
    }
  }
  const m = await media.probeMedia(file);
  return {
    duration: m.duration,
    video: m.video ? { codec: m.video.codec, width: m.video.width, height: m.video.height, fps: m.video.fps || null, bitRate: m.video.bitRate, pixFmt: m.video.pixFmt } : null,
    audio: m.audio.map((a, i) => ({
      name: trackName(a.title, a.handler, i),
      codec: a.codec,
      channels: a.channels,
      layout: a.layout,
      sampleRate: a.sampleRate,
      bitRate: a.bitRate,
      language: a.language,
      isDefault: a.isDefault,
    })),
  };
}

/** one clip: path, size, dates and streams. detail spends an ffprobe spawn on bitrates */
async function properties(name, detail = false) {
  const { location, full } = await clipPath(name);
  const [st, recordedAt] = await Promise.all([fs.stat(full), readDate(location, name)]);
  let streams = null;
  try {
    streams = await probe(full, Boolean(detail));
  } catch (error) {
    logger.warn(`[clip-properties] probe failed for ${name}: ${error.message}`);
  }
  const duration = streams?.duration || null;
  return {
    path: full,
    folder: path.dirname(full),
    fileName: path.basename(full),
    size: st.size,
    createdAt: st.birthtimeMs || st.ctimeMs,
    modifiedAt: st.mtimeMs,
    recordedAt,
    duration,
    // whole-file average, what Explorer calls total bitrate
    bitRate: duration ? Math.round((st.size * 8) / duration) : null,
    video: streams?.video ?? null,
    audio: streams?.audio ?? [],
  };
}

/** size and cached duration per clip for the bulk menu header; never probes */
async function stats(names) {
  const list = Array.isArray(names) ? names.filter((n) => typeof n === 'string').slice(0, 5000) : [];
  const { clipLocation } = await deps.getSettings();
  if (!clipLocation) return { size: 0, duration: 0, missingDurations: list.length };
  let size = 0;
  let duration = 0;
  let missingDurations = 0;
  await mapLimit(list, 16, async (name) => {
    const full = path.join(clipLocation, name);
    const scanned = deps.scanStat(clipLocation, name);
    if (scanned) size += scanned.size || 0;
    else {
      try {
        size += (await fs.stat(full)).size;
      } catch {
        /* gone since the scan */
      }
    }
    const meta = await deps.thumbnails.getThumbnailMetadata(deps.thumbnails.generateThumbnailPath(full)).catch(() => null);
    if (Number.isFinite(meta?.duration) && meta.duration > 0) duration += meta.duration;
    else missingDurations++;
  });
  return { size, duration, missingDurations };
}

async function openExternal(name) {
  const { full } = await clipPath(name);
  // openPath resolves to an error string, empty on success
  const error = await shell.openPath(full);
  return error ? { success: false, error } : { success: true };
}

// the clips themselves, as Explorer copies them, ready to paste into Discord or a folder
async function copyFiles(names) {
  const list = Array.isArray(names) ? names : [names];
  const paths = await Promise.all(list.map(async (n) => (await clipPath(n)).full));
  await fileClipboard.copyFiles(paths);
  return { success: await fileClipboard.holdsFiles(paths) };
}

// startDrag throws without an icon, and the drag image is the only feedback windows gives
const FALLBACK_ICON = path.join(__dirname, '..', 'assets', 'logo.png');
function dragIcon(fullPath) {
  let img = nativeImage.createFromPath(deps.thumbnails.generateThumbnailPath(fullPath));
  if (img.isEmpty()) img = nativeImage.createFromPath(FALLBACK_ICON);
  if (img.isEmpty()) return null;
  return img.resize({ width: Math.min(160, img.getSize().width), quality: 'good' });
}

// a real os drag, so Discord, Explorer and anything else that takes dropped files get the clips
async function startDrag(sender, names) {
  try {
    const list = (Array.isArray(names) ? names : [names]).filter((n) => typeof n === 'string').slice(0, 500);
    if (!list.length) return;
    const files = await Promise.all(list.map(async (n) => (await clipPath(n)).full));
    const icon = dragIcon(files[0]);
    if (!icon || sender.isDestroyed()) return;
    sender.startDrag({ file: files[0], files, icon });
  } catch (err) {
    logger.warn('clip drag failed', err?.message || err);
  }
}

async function paths(names) {
  const list = Array.isArray(names) ? names : [];
  return Promise.all(list.map(async (n) => (await clipPath(n)).full));
}

function init(d) {
  deps = d;
  const { ipcMain } = d;
  ipcMain.handle('clip-properties', (_e, name, detail) => properties(name, detail));
  ipcMain.handle('clip-stats', (_e, names) => stats(names));
  ipcMain.handle('clip-open-external', (_e, name) => openExternal(name));
  ipcMain.handle('clip-copy-file', (_e, names) => copyFiles(names));
  ipcMain.handle('clip-paths', (_e, names) => paths(names));
  ipcMain.on('clip-start-drag', (e, names) => void startDrag(e.sender, names));
}

module.exports = { init, dragIcon };
