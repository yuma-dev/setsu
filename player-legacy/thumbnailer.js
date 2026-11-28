'use strict';
// thumbnails decoded on the gpu: the frame's bytes out of the mp4 (mp4.js), one VideoDecoder pass,
// scaled into a 640x360 jpeg. main's queue (main/thumbnails.js) sends the jobs and uses ffmpeg
// whenever this says no. a keyframe costs ~40 ms of cpu across renderer and gpu, where ffmpeg took
// ~130 ms plus a spawn; an exact frame (a trim start) ~45 ms, where ffmpeg decoded for 1.7 s
const fs = require('fs');
const path = require('path');
const { ipcRenderer } = require('electron');
const mp4 = require('./mp4');

const WIDTH = 640;
const HEIGHT = 360;
// decoders at once; jobs past that wait, a launch with new clips sends four
const PARALLEL = 2;
const STREAMABLE = new Set(['.mp4', '.m4v', '.mov']);

const supported = new Map();
async function configFor(track) {
  const config = { codec: track.codec, description: track.description, codedWidth: track.width, codedHeight: track.height, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true };
  if (!supported.has(track.codec)) {
    supported.set(track.codec, VideoDecoder.isConfigSupported(config).then((r) => r.supported === true, () => false));
  }
  return (await supported.get(track.codec)) ? config : null;
}

/** the frame ffmpeg would give: the keyframe at or before `time`, or with exact the first frame at
 * or after it, like an accurate -ss */
function pickFrames(track, time, exact) {
  const pres = track.presTimes;
  let pi;
  if (exact) {
    pi = 0;
    while (pi < track.count - 1 && pres[pi] < time - 1e-4) pi++;
  } else {
    pi = 0;
    while (pi + 1 < track.count && pres[pi + 1] <= time) pi++;
  }
  const target = track.order[pi];
  let key = target;
  while (key > 0 && !track.keys[key]) key--;
  return { key, target, last: exact ? target : key };
}

async function grab(clipPath, time, exact) {
  const fh = await mp4.open(clipPath);
  try {
    const video = (await mp4.readTracks(fh)).find((t) => t && t.kind === 'video');
    if (!video || video.count === 0) return null;
    const config = await configFor(video);
    if (!config) return null;
    const { key, target, last } = pickFrames(video, Math.max(0, Number(time) || 0), exact);
    // b-frames: a frame's references come before it in decode order, so key..target is enough and
    // the flush hands the target out
    const to = last;
    const [{ data, at }] = await mp4.readFrames(fh, [{ track: video, from: key, to: to + 1 }]);
    const want = Math.round(video.times[target] * 1e6);
    let frame = null;
    let failed = null;
    const decoder = new VideoDecoder({
      output: (f) => {
        // keep the target's frame, or the latest one when no timestamp matches
        if (!frame || f.timestamp === want || frame.timestamp !== want) {
          if (frame) frame.close();
          frame = f;
        } else {
          f.close();
        }
      },
      error: (e) => { failed = e; }
    });
    try {
      decoder.configure(config);
      for (let s = key; s <= to; s++) {
        const p = at[s - key];
        decoder.decode(new EncodedVideoChunk({ type: video.keys[s] ? 'key' : 'delta', timestamp: Math.round(video.times[s] * 1e6), data: data.subarray(p, p + video.sizes[s]) }));
      }
      await decoder.flush();
    } finally {
      if (decoder.state !== 'closed') decoder.close();
    }
    if (failed || !frame) {
      if (frame) frame.close();
      return null;
    }
    // stretched to 640x360 like ffmpeg's scale=640:360
    const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
    canvas.getContext('2d').drawImage(frame, 0, 0, WIDTH, HEIGHT);
    frame.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    return Buffer.from(await blob.arrayBuffer());
  } finally {
    await fh.close();
  }
}

let running = 0;
const waiting = [];

async function work(job) {
  let ok = false;
  try {
    if (STREAMABLE.has(path.extname(job.clipPath).toLowerCase()) && typeof VideoDecoder !== 'undefined') {
      const jpeg = await grab(job.clipPath, job.time, job.exact);
      if (jpeg && jpeg.length > 0) {
        await fs.promises.writeFile(job.out, jpeg);
        ok = true;
      }
    }
  } catch (_) {
    ok = false;
  }
  ipcRenderer.send('thumbnailer-done', { id: job.id, ok });
}

function pump() {
  while (running < PARALLEL && waiting.length) {
    running++;
    work(waiting.shift()).finally(() => {
      running--;
      pump();
    });
  }
}

function install() {
  ipcRenderer.on('thumbnailer-job', (_e, job) => {
    waiting.push(job);
    pump();
  });
  ipcRenderer.send('thumbnailer-ready');
}

module.exports = { install, grab };
