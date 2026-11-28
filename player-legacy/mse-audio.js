'use strict';
// multi-track playback straight from the clip: each audio stream's aac frames out of the mp4
// (mp4.js), wrapped as adts and handed to its <audio> through MediaSource. replaces an ffmpeg
// stream copy per track into .clip_metadata/audio_tracks_v3: five spawns and ~0.55 s of cpu per
// clip at launch, and a second copy of every clip's audio on disk (2.3 GB on a 2,300 clip
// library). a 60 s track is ~1.4 MB and is playable in ~90 ms
const path = require('path');
const mp4 = require('./mp4');

// chromium keeps ~12 MB per audio SourceBuffer and evicts past that; a whole 192k track stays
// under it to ~4 min. longer clips keep the extracted files
const MAX_SECONDS = 240;
const STREAMABLE = new Set(['.mp4', '.m4v', '.mov']);

/** whether a clip's tracks can go this way; pure, main's warmer asks it too */
function canStream(clipPath, audioTracks, duration) {
  return STREAMABLE.has(path.extname(String(clipPath)).toLowerCase())
    && Number(duration) > 0 && Number(duration) <= MAX_SECONDS
    && Array.isArray(audioTracks) && audioTracks.length > 1
    && audioTracks.every((t) => t && t.codec === 'aac');
}

/** adts frames for a whole track; null for aac adts can't carry (object types past 4) */
function adts(track, frames) {
  const asc = track.description;
  if (!asc || asc.length < 2) return null;
  const aot = asc[0] >> 3;
  if (aot < 1 || aot > 4) return null;
  const freq = ((asc[0] & 7) << 1) | (asc[1] >> 7);
  const channels = (asc[1] >> 3) & 15;
  if (freq === 15) return null;
  let total = 0;
  for (let s = 0; s < track.count; s++) total += track.sizes[s] + 7;
  const out = new Uint8Array(total);
  let p = 0;
  for (let s = 0; s < track.count; s++) {
    const n = track.sizes[s];
    const len = n + 7;
    const at = frames.at[s];
    out[p] = 0xff;
    out[p + 1] = 0xf1;
    out[p + 2] = ((aot - 1) << 6) | (freq << 2) | (channels >> 2);
    out[p + 3] = ((channels & 3) << 6) | (len >> 11);
    out[p + 4] = (len >> 3) & 0xff;
    out[p + 5] = ((len & 7) << 5) | 0x1f;
    out[p + 6] = 0xfc;
    out.set(frames.data.subarray(at, at + n), p + 7);
    p += len;
  }
  return out;
}

function sourceUrl(bytes, start) {
  const ms = new MediaSource();
  const url = URL.createObjectURL(ms);
  ms.addEventListener('sourceopen', () => {
    // the element holds the MediaSource now, the url has done its job
    URL.revokeObjectURL(url);
    const sb = ms.addSourceBuffer('audio/aac');
    // adts carries no timestamps: the first frame sits at the track's own start, a delayed track
    // later, aac priming before 0 is cut by the append window
    sb.appendWindowStart = 0;
    sb.timestampOffset = start;
    sb.addEventListener('updateend', () => {
      if (ms.readyState === 'open') ms.endOfStream();
    }, { once: true });
    sb.appendBuffer(bytes);
  }, { once: true });
  return url;
}

/**
 * MediaSource urls for the given streams of one clip, in that order, or null when any of them
 * can't go this way (the caller extracts then)
 * @param {string} clipPath
 * @param {number[]} streamIndexes
 * @returns {Promise<string[] | null>}
 */
async function trackUrls(clipPath, streamIndexes) {
  if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported('audio/aac')) return null;
  const fh = await mp4.open(clipPath);
  let picked;
  let frames;
  try {
    const tracks = await mp4.readTracks(fh);
    picked = streamIndexes.map((i) => tracks[i]);
    if (picked.some((t) => !t || t.kind !== 'audio' || !String(t.codec).startsWith('mp4a.40.') || t.count === 0)) return null;
    frames = await mp4.readFrames(fh, picked.map((t) => ({ track: t, from: 0, to: t.count })));
  } finally {
    await fh.close();
  }
  const streams = picked.map((t, i) => adts(t, frames[i]));
  if (streams.some((b) => !b)) return null;
  return streams.map((bytes, i) => sourceUrl(bytes, picked[i].times[0]));
}

module.exports = { canStream, trackUrls, MAX_SECONDS };
