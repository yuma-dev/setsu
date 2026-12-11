const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const freshClips = require('./fresh-clips');
const fs = require('fs').promises;
const logger = require('../utils/logger');
const telemetry = require('./telemetry');
const { execFile } = require('child_process');
const { ffmpeg, ffprobeAsync } = require('./ffmpeg');
const { ffmpegPath } = require('./ffmpeg-binaries');
const { mapLimit } = require('../utils/pool');
const clipHealth = require('./clip-health');
const libraryFs = require('./library-fs');
const libraryWorker = require('./library-worker');
const mp4 = require('../player-legacy/mp4');
const thumbColors = require('./thumb-colors');

// Concurrent thumbnail validations (fs.access + two small reads each).
const VALIDATE_CONCURRENCY = 16;

const CONCURRENT_GENERATIONS = 4;
const THUMBNAIL_RETRY_ATTEMPTS = 3;
const THUMBNAIL_RETRY_BASE_MS = 1500;
// a clip still being copied in is re-checked at this pace without using up its retries
const BUSY_RECHECK_MS = 3000;
const BUSY_MAX_WAIT_MS = 30 * 60 * 1000;
const FAST_PATH_THRESHOLD = 12;
const EPSILON = 0.001;
const META_CORRUPT_COALESCE_MS = 600000;

let THUMBNAIL_CACHE_DIR = null;
const thumbnailQueue = [];
let isProcessingQueue = false;
let completedThumbnails = 0;
// Count of ffmpeg children currently spawned for thumbnail generation. Nothing
// kills them, so stopQueue can at least report how many it orphaned.
let inFlightGenerations = 0;

// clipName -> promise of the running generation; a second request for the same clip rides along
const generating = new Map();

// an audio-only file probes fine on its duration, then every grab fails with "Output file does not
// contain any stream", ffmpeg's exit -22 (4294967274, EINVAL). nothing to grab, so no retries either
const NO_VIDEO = 'NO_VIDEO_STREAM';
const hasVideo = (streams) => !Array.isArray(streams) || streams.some((s) => s?.codec_type === 'video');

/** seconds, from the moov when it reads (~1 ms), else ffprobe, whose exit code still marks a bad file */
async function probeDuration(clipPath) {
  const probed = await mp4.probe(clipPath).catch(() => null);
  if (probed && probed.duration > 0) {
    if (!hasVideo(probed.streams)) throw Object.assign(new Error('no video stream'), { code: NO_VIDEO });
    return probed.duration;
  }
  const info = await new Promise((resolve, reject) => {
    ffmpeg.ffprobe(clipPath, (err, metadata) => {
      if (err) reject(err);
      else resolve(metadata);
    });
  });
  if (!hasVideo(info.streams)) throw Object.assign(new Error('no video stream'), { code: NO_VIDEO });
  return info.format.duration;
}

function runGrab(args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, args, { windowsHide: true, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`ffmpeg exited with code ${error.code}: ${String(stderr || error.message).trim().slice(-300)}`));
      else resolve();
    });
  });
}

// the window's gpu thumbnailer (player-legacy/thumbnailer.js): main.js hands over its sender. a job
// it can't do, or that takes longer than this, goes to ffmpeg
const GPU_GRAB_TIMEOUT_MS = 8000;
let thumbnailer = null;
const gpuJobs = new Map();
let gpuJobSeq = 0;

function setThumbnailer(sender) {
  thumbnailer = sender;
}

ipcMain.on('thumbnailer-done', (_event, result) => {
  const job = gpuJobs.get(result?.id);
  if (!job) return;
  gpuJobs.delete(result.id);
  clearTimeout(job.timer);
  job.resolve(result.ok === true);
});

function gpuGrab(clipPath, time, out, exact) {
  const sender = thumbnailer;
  if (!sender || sender.isDestroyed()) return Promise.resolve(false);
  return new Promise((resolve) => {
    const id = ++gpuJobSeq;
    const timer = setTimeout(() => {
      gpuJobs.delete(id);
      resolve(false);
    }, GPU_GRAB_TIMEOUT_MS);
    gpuJobs.set(id, { resolve, timer });
    try {
      sender.send('thumbnailer-job', { id, clipPath, time, exact, out });
    } catch (_) {
      clearTimeout(timer);
      gpuJobs.delete(id);
      resolve(false);
    }
  });
}

/**
 * One 640x360 jpeg, from the window's gpu decoder when it can, else ffmpeg. Default is the keyframe
 * at or before startTime; ffmpeg does that on one thread, 0.14 s of cpu on a 1080p60 av1 clip
 * against 1.45 s for an exact seek with every decoder thread. exact is for a trim start, where the
 * frame is the one the user picked.
 */
async function grabFrame(clipPath, startTime, thumbnailPath, exact = false) {
  // a new frame, the card's placeholder colour is relearned from it
  thumbColors.forget(path.basename(clipPath));
  try {
    if (await gpuGrab(clipPath, Math.max(0, Number(startTime) || 0), thumbnailPath, exact)) {
      await fs.access(thumbnailPath);
      return;
    }
  } catch (_) { /* ffmpeg below */ }
  const head = ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-ss', String(Math.max(0, Number(startTime) || 0))];
  const tail = ['-an', '-i', clipPath, '-y', '-vf', 'scale=640:360:flags=fast_bilinear', '-frames:v', '1', thumbnailPath];
  if (!exact) {
    try {
      await fs.rm(thumbnailPath, { force: true });
      await runGrab([...head, '-noaccurate_seek', '-skip_frame', 'nokey', ...tail]);
      // no keyframe left after the seek point exits 0 without a file
      await fs.access(thumbnailPath);
      return;
    } catch (_) { /* exact seek below */ }
  }
  await runGrab([...head, ...tail]);
  await fs.access(thumbnailPath);
}

/**
 * @param {Error} error
 * @returns {number|undefined}
 */
function parseFfmpegExitCode(error) {
  const match = String(error?.message || '').match(/exited with code (-?\d+)/i);
  return match ? Number(match[1]) : undefined;
}

function sendUnreadable(event, clipName) {
  try {
    event.sender.send('thumbnail-generation-failed', { clipName, error: 'unreadable' });
  } catch (_) { /* window gone */ }
}

// must be called after app is ready
async function initThumbnailCache() {
  THUMBNAIL_CACHE_DIR = path.join(app.getPath('userData'), 'thumbnail-cache');
  try {
    await fs.mkdir(THUMBNAIL_CACHE_DIR, { recursive: true });
  } catch (error) {
    // Rethrown below, which rejects createWindow(): no window is ever created
    // and the splash sits there for 30s. Report it before it disappears.
    telemetry.event('thumbnail_cache_init_failed', {
      kind: telemetry.KIND.CRASH,
      severity: telemetry.SEVERITY.FATAL,
      context: { errno: error?.code },
      error
    });
    throw error;
  }
  logger.info(`Thumbnail cache initialized at: ${THUMBNAIL_CACHE_DIR}`);
  return THUMBNAIL_CACHE_DIR;
}

function getCacheDir() {
  return THUMBNAIL_CACHE_DIR;
}

function generateThumbnailPath(clipPath) {
  return freshClips.redirect(path.join(THUMBNAIL_CACHE_DIR, libraryFs.thumbnailFileName(clipPath)));
}

async function saveThumbnailMetadata(thumbnailPath, metadata) {
  const metadataPath = thumbnailPath + '.meta';
  await fs.writeFile(metadataPath, JSON.stringify(metadata));
}

async function getThumbnailMetadata(thumbnailPath) {
  let data = null;
  try {
    const metadataPath = thumbnailPath + '.meta';
    data = await fs.readFile(metadataPath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    // parse failure (vs read failure) means corrupt; callers treat both as missing
    // so the clip re-probes every open and never self-repairs
    if (data !== null) {
      telemetry.event('thumbnail_meta_corrupt', {
        kind: telemetry.KIND.DEGRADED,
        severity: telemetry.SEVERITY.WARNING,
        context: { file_bytes: Buffer.byteLength(data, 'utf8') },
        coalesceMs: META_CORRUPT_COALESCE_MS
      });
    }
    return null;
  }
}

async function validateThumbnail(clipName, thumbnailPath, getTrimData) {
  try {
    try {
      await fs.access(thumbnailPath);
    } catch (error) {
      logger.info(`${clipName}: No thumbnail file exists`);
      return false;
    }

    try {
      const metadata = await getThumbnailMetadata(thumbnailPath);
      if (!metadata) {
        return false;
      }

      const currentTrimData = await getTrimData(clipName);

      if (currentTrimData) {
        const isValid = Math.abs(metadata.startTime - currentTrimData.start) < EPSILON;
        return isValid;
      }

      if (metadata.duration) {
        const expectedStartTime = metadata.duration > 40 ? metadata.duration / 2 : 0;
        const isValid = Math.abs(metadata.startTime - expectedStartTime) < 0.1;
        if (!isValid) {
          logger.info(`${clipName}: Start time mismatch - Metadata: ${metadata.startTime}, Expected: ${expectedStartTime}`);
        }
        return isValid;
      }

      logger.info(`${clipName}: Missing duration in metadata`);
      return false;
    } catch (error) {
      logger.info(`${clipName}: No metadata file exists`);
      return false;
    }
  } catch (error) {
    logger.error(`Error validating thumbnail for ${clipName}:`, error);
    return false;
  }
}

async function processQueue(getSettings, getTrimData) {
  if (isProcessingQueue || thumbnailQueue.length === 0) return;

  isProcessingQueue = true;
  completedThumbnails = 0;

  const settings = await getSettings();

  try {
    while (thumbnailQueue.length > 0) {
      const batch = thumbnailQueue.slice(0, CONCURRENT_GENERATIONS);
      if (batch.length === 0) break;

      const totalToProcess = batch[0].totalToProcess;

      await Promise.all(batch.map(async ({ clipName, event, attempts = 0, busyWaitedMs = 0 }) => {
        const clipPath = path.join(settings.clipLocation, clipName);
        const thumbnailPath = generateThumbnailPath(clipPath);
        const startedAtMs = Date.now();
        let stage = 'probe';
        let clipDuration = null;
        let counted = false;

        try {
          if (await clipHealth.isKnownUnreadable(clipPath)) {
            completedThumbnails++;
            sendUnreadable(event, clipName);
            return;
          }
          const isValid = await validateThumbnail(clipName, thumbnailPath, getTrimData);

          if (!isValid) {
            inFlightGenerations++;
            counted = true;
            const duration = await probeDuration(clipPath);

            const trimData = await getTrimData(clipName);
            clipDuration = Number(duration);
            const startTime = trimData ? trimData.start : (duration > 40 ? duration / 2 : 0);

            stage = 'screenshot';
            await grabFrame(clipPath, startTime, thumbnailPath, !!trimData);

            stage = 'meta_write';
            await saveThumbnailMetadata(thumbnailPath, {
              startTime,
              duration,
              clipName,
              timestamp: Date.now()
            });

            inFlightGenerations--;
            counted = false;
            telemetry.metric('thumbnail_gen_ms', Date.now() - startedAtMs, {
              unit: 'ms',
              dims: { stage: 'queued' }
            });
            // progress only carries the count; without this a card past the fast path kept its
            // placeholder until the next launch
            event.sender.send('thumbnail-generated', { clipName, thumbnailPath });
          }

          completedThumbnails++;

          event.sender.send('thumbnail-progress', {
            current: completedThumbnails,
            total: totalToProcess,
            clipName
          });

        } catch (error) {
          if (counted) inFlightGenerations--;
          if (error?.code === NO_VIDEO) {
            logger.info(`${clipName}: no video stream, no thumbnail`);
            completedThumbnails++;
            sendUnreadable(event, clipName);
            return;
          }
          if (stage === 'probe' && busyWaitedMs < BUSY_MAX_WAIT_MS && await clipHealth.isBeingWritten(clipPath)) {
            // still being copied in, could take minutes on a slow drive
            logger.info(`${clipName}: still being written, thumbnail waits`);
            setTimeout(() => {
              thumbnailQueue.push({ clipName, event, attempts, busyWaitedMs: busyWaitedMs + BUSY_RECHECK_MS, totalToProcess });
              processQueue(getSettings, getTrimData);
            }, BUSY_RECHECK_MS);
            return;
          }
          logger.error('Error processing thumbnail for', clipName, error);
          if (attempts < THUMBNAIL_RETRY_ATTEMPTS) {
            // a clip the recorder is still writing fails every immediate retry; give it a few
            // seconds to land before the next attempt
            const delayMs = THUMBNAIL_RETRY_BASE_MS * 2 ** attempts;
            setTimeout(() => {
              thumbnailQueue.push({ clipName, event, attempts: attempts + 1, totalToProcess });
              processQueue(getSettings, getTrimData);
            }, delayMs);
          } else {
            // Out of retries. Tell the renderer so the card gets an explicit
            // "no thumbnail" state instead of shimmering forever.
            try {
              event.sender.send('thumbnail-generation-failed', {
                clipName,
                error: error.message
              });
            } catch (_) { /* window gone */ }
            // the open probe, analysis and later launches skip it until the file changes. exit 1 only:
            // that is ffprobe saying the file is bad. a spawn error or 0xC0000142 (DLL init failed
            // under load) says nothing about the file and must not shelve a healthy clip
            if (stage === 'probe' && parseFfmpegExitCode(error) === 1) await clipHealth.markUnreadable(clipPath);
            telemetry.event('thumbnail_generation_exhausted', {
              kind: telemetry.KIND.SILENT_FAILURE,
              severity: telemetry.SEVERITY.ERROR,
              context: {
                attempts: attempts + 1,
                stage,
                exit_code: parseFfmpegExitCode(error),
                reason: stage === 'probe' ? clipHealth.probeFailureReason(error) : undefined,
                duration_s: Number.isFinite(clipDuration) ? Math.round(clipDuration) : undefined
              }
            });
          }
        }
      }));

      thumbnailQueue.splice(0, batch.length);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    isProcessingQueue = false;

    if (thumbnailQueue.length === 0) {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send('thumbnail-generation-complete');
      });
    } else if (!isProcessingQueue) {
      // new items were pushed mid-batch, restart the loop
      processQueue(getSettings, getTrimData);
    }
  }
}

async function handleInitialThumbnails(clipNames, event, getSettings, getTrimData) {
  const settings = await getSettings();
  const initialClips = clipNames.slice(0, FAST_PATH_THRESHOLD);
  // clips the fast path could not probe; the caller retries them on the queue
  let droppedClips = [];

  const missingThumbnails = await Promise.all(
    initialClips.map(async clipName => {
      const clipPath = path.join(settings.clipLocation, clipName);
      const thumbnailPath = generateThumbnailPath(clipPath);
      try {
        await fs.access(thumbnailPath);
        return null;
      } catch {
        return clipName;
      }
    })
  );

  // a clip already being generated announces itself when it lands; asking again only forks more ffmpeg
  const clipsNeedingGeneration = missingThumbnails.filter((name) => name && !generating.has(name));
  let release = () => {};
  const claim = new Promise((resolve) => { release = resolve; });
  for (const name of clipsNeedingGeneration) generating.set(name, claim);

  try {
  if (clipsNeedingGeneration.length > 0) {
    logger.info(`Fast-tracking thumbnail generation for ${clipsNeedingGeneration.length} initial clips`);

    const clipData = await Promise.all(
      clipsNeedingGeneration.map(async clipName => {
        const clipPath = path.join(settings.clipLocation, clipName);
        try {
          if (await clipHealth.isKnownUnreadable(clipPath)) return { clipName, unreadable: true };
          const trimData = await getTrimData(clipName);
          if (trimData) {
            return { clipName, startTime: trimData.start, exact: true };
          }

          const duration = await probeDuration(clipPath);
          return {
            clipName,
            startTime: duration > 40 ? duration / 2 : 0,
            duration
          };
        } catch (error) {
          if (error?.code === NO_VIDEO) return { clipName, unreadable: true };
          logger.error(`Error getting data for ${clipName}:`, error);
          return null;
        }
      })
    );

    const validClipData = clipData.filter((d) => d && !d.unreadable);
    for (const d of clipData) if (d?.unreadable) sendUnreadable(event, d.clipName);

    // handed to the caller's queue, which retries and reports thumbnail_generation_exhausted
    // if it fails there too; an event here only doubled that one
    // (clipData keeps clipsNeedingGeneration's order, so the index pairs)
    droppedClips = clipsNeedingGeneration.filter((_, i) => !clipData[i]);
    if (droppedClips.length > 0) {
      logger.warn(`Fast path could not probe ${droppedClips.length} clip(s), queued for retry`);
    }

    await Promise.all(
      validClipData.map(async ({ clipName, startTime, duration, exact }) => {
        const clipPath = path.join(settings.clipLocation, clipName);
        const thumbnailPath = generateThumbnailPath(clipPath);
        const startedAtMs = Date.now();
        let counted = false;

        try {
          inFlightGenerations++;
          counted = true;
          await grabFrame(clipPath, startTime, thumbnailPath, !!exact);

          await saveThumbnailMetadata(thumbnailPath, {
            startTime,
            duration,
            clipName,
            timestamp: Date.now()
          });

          inFlightGenerations--;
          counted = false;
          telemetry.metric('thumbnail_gen_ms', Date.now() - startedAtMs, {
            unit: 'ms',
            dims: { stage: 'fastpath' }
          });

          event.sender.send('thumbnail-generated', {
            clipName,
            thumbnailPath
          });

        } catch (error) {
          if (counted) inFlightGenerations--;
          logger.error(`Error generating thumbnail for ${clipName}:`, error);
          event.sender.send('thumbnail-generation-failed', {
            clipName,
            error: error.message
          });
        }
      })
    );
  }

  } finally {
    for (const name of clipsNeedingGeneration) generating.delete(name);
    release();
  }

  return {
    processed: clipsNeedingGeneration.length,
    // dropped clips are not "processed", must not be filtered out of the queue pass below
    processedClips: new Set(clipsNeedingGeneration.filter((name) => !droppedClips.includes(name))),
    droppedClips
  };
}

async function generateThumbnailsProgressively(clipNames, event, getSettings, getTrimData) {
  const settings = await getSettings();

  try {
    const { processed, processedClips, droppedClips } = await handleInitialThumbnails(clipNames, event, getSettings, getTrimData);
    const fastPathDropped = Array.isArray(droppedClips) ? droppedClips : [];

    if (clipNames.length > FAST_PATH_THRESHOLD) {
      const remainingClips = clipNames.slice(FAST_PATH_THRESHOLD).filter(clipName => !processedClips.has(clipName));
      // fast-path failures go on the queue too, which retries and reports instead of leaving an empty card
      let clipsNeedingGeneration = [...fastPathDropped];

      // bounded pool (3 file reads/clip) - used to run one clip at a time for the whole library
      const invalid = await mapLimit(remainingClips, VALIDATE_CONCURRENCY, async (clipName) => {
        const clipPath = path.join(settings.clipLocation, clipName);
        const thumbnailPath = generateThumbnailPath(clipPath);
        try {
          return (await validateThumbnail(clipName, thumbnailPath, getTrimData)) ? null : clipName;
        } catch (error) {
          logger.error(`Error validating thumbnail for ${clipName}:`, error);
          return clipName;
        }
      });
      clipsNeedingGeneration.push(...invalid.filter(Boolean));

      if (clipsNeedingGeneration.length > 0) {
        event.sender.send('thumbnail-validation-start', {
          total: clipsNeedingGeneration.length
        });

        thumbnailQueue.length = 0;
        thumbnailQueue.push(...clipsNeedingGeneration.map(clipName => ({
          clipName,
          event,
          totalToProcess: clipsNeedingGeneration.length
        })));

        if (!isProcessingQueue) {
          processQueue(getSettings, getTrimData);
        }
      }
      // deliberately no else: no completion event for the no-op case
    } else if (fastPathDropped.length > 0) {
      // small library, no queue pass below - start one just for what the fast path couldn't handle
      event.sender.send('thumbnail-validation-start', { total: fastPathDropped.length });
      thumbnailQueue.push(...fastPathDropped.map(clipName => ({
        clipName,
        event,
        totalToProcess: fastPathDropped.length
      })));
      if (!isProcessingQueue) {
        processQueue(getSettings, getTrimData);
      }
    } else if (processed > 0) {
      event.sender.send('thumbnail-generation-complete');
    }

    return {
      needsGeneration: processed + (thumbnailQueue.length || 0),
      total: clipNames.length,
      initialProcessed: processed
    };
  } catch (error) {
    logger.error('Error in thumbnail generation:', error);
    throw error;
  }
}

async function generateThumbnail(clipName, getSettings) {
  const settings = await getSettings();
  const clipPath = path.join(settings.clipLocation, clipName);
  const thumbnailPath = generateThumbnailPath(clipPath);

  try {
    await fs.access(thumbnailPath);
    return thumbnailPath;
  } catch (error) {
    logger.info(`Generating new thumbnail for ${clipName}`);
    try {
      await grabFrame(clipPath, 0, thumbnailPath);
      logger.info(`Thumbnail generated successfully for ${clipName}`);
      return thumbnailPath;
    } catch (err) {
      logger.error(`Error generating thumbnail for ${clipName}:`, err);
      throw err;
    }
  }
}

async function regenerateThumbnailForTrim(clipName, startTime, getSettings) {
  const settings = await getSettings();
  const clipPath = path.join(settings.clipLocation, clipName);
  const thumbnailPath = generateThumbnailPath(clipPath);

  try {
    await grabFrame(clipPath, startTime, thumbnailPath, true);

    await saveThumbnailMetadata(thumbnailPath, {
      startTime,
      clipName,
      timestamp: Date.now()
    });

    return { success: true, thumbnailPath };
  } catch (error) {
    logger.error('Error regenerating thumbnail:', error);
    return { success: false, error: error.message };
  }
}

async function getThumbnailPath(clipName, getSettings) {
  const settings = await getSettings();
  const clipPath = path.join(settings.clipLocation, clipName);
  const thumbnailPath = generateThumbnailPath(clipPath);

  try {
    await fs.access(thumbnailPath);
    return thumbnailPath;
  } catch (error) {
    return null;
  }
}

async function getThumbnailPathsBatch(clipNames, getSettings) {
  const settings = await getSettings();
  const names = Array.isArray(clipNames) ? clipNames : [];
  const paths = names.map((clipName) => generateThumbnailPath(path.join(settings.clipLocation, clipName)));
  // the whole library at launch, checked in the library worker
  const exists = await libraryWorker.run('existing', { paths });
  const results = {};
  names.forEach((clipName, i) => { results[clipName] = exists[i] ? paths[i] : null; });
  return results;
}

// called during app quit
function stopQueue() {
  // clearing the array doesn't kill already-spawned ffmpeg children, they're orphaned on quit
  if (inFlightGenerations > 0) {
    telemetry.event('thumbnail_queue_orphaned', {
      kind: telemetry.KIND.DEGRADED,
      severity: telemetry.SEVERITY.WARNING,
      context: { in_flight: inFlightGenerations }
    });
  }
  thumbnailQueue.length = 0;
  isProcessingQueue = false;
}

function isQueueProcessing() {
  return isProcessingQueue;
}

function getQueueLength() {
  return thumbnailQueue.length;
}

module.exports = {
  initThumbnailCache,
  getCacheDir,
  generateThumbnailPath,
  saveThumbnailMetadata,
  getThumbnailMetadata,
  validateThumbnail,
  generateThumbnail,
  generateThumbnailsProgressively,
  handleInitialThumbnails,
  regenerateThumbnailForTrim,
  getThumbnailPath,
  getThumbnailPathsBatch,
  processQueue,
  stopQueue,
  isQueueProcessing,
  getQueueLength,
  setThumbnailer
};
