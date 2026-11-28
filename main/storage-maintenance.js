const path = require('path');
const fs = require('fs').promises;
const { app } = require('electron');
const logger = require('../utils/logger');

// best-effort housekeeping for userData files that accumulate forever; 30 day
// threshold is generous since these only matter for post-mortem debugging
const MAX_AGE_DAYS = 30;

async function pruneByAge(dir, matches, label) {
  let removed = 0;
  try {
    const files = await fs.readdir(dir);
    const now = Date.now();

    for (const file of files) {
      if (!matches(file)) continue;

      const filePath = path.join(dir, file);
      try {
        const stats = await fs.stat(filePath);
        const daysOld = (now - stats.mtimeMs) / (1000 * 60 * 60 * 24);
        if (daysOld > MAX_AGE_DAYS) {
          await fs.unlink(filePath);
          removed++;
        }
      } catch (_) {
        // skip files we can't stat or delete; never fail the sweep
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger.warn(`Storage maintenance: failed to prune ${label}: ${error.message}`);
    }
  }
  return removed;
}

// prunes settings.json.backup-<epoch> (written on corrupt settings parses) and
// diagnostics/diagnostics-*.zip bundles saved without an explicit path
async function run() {
  const userDataPath = app.getPath('userData');

  const settingsBackups = await pruneByAge(
    userDataPath,
    (file) => /^settings\.json\.backup-\d+$/.test(file),
    'settings backups'
  );

  const diagnosticsZips = await pruneByAge(
    path.join(userDataPath, 'diagnostics'),
    (file) => /^diagnostics-.*\.zip$/.test(file),
    'diagnostics bundles'
  );

  const total = settingsBackups + diagnosticsZips;
  if (total > 0) {
    logger.info(
      `Storage maintenance: removed ${settingsBackups} old settings backup(s), ${diagnosticsZips} old diagnostics bundle(s)`
    );
  }
}

// per-track audio extracted for the player, which now streams most clips straight from the mp4
// (player-legacy/mse-audio.js). v1 and v2 went with the v3 layout; a v3 folder stays only for a
// clip that still exists and that the player can't stream. a clip whose probe isn't cached keeps
// its folder, and anything removed by mistake is extracted again on open
async function pruneAudioTracks({ clipLocation, clipNames }) {
  if (!clipLocation || !Array.isArray(clipNames)) return;
  const mseAudio = require('../player-legacy/mse-audio');
  const thumbnails = require('./thumbnails');
  const meta = path.join(clipLocation, '.clip_metadata');
  let removed = 0;
  for (const legacy of ['audio_tracks', 'audio_tracks_v2']) {
    try {
      await fs.access(path.join(meta, legacy));
      await fs.rm(path.join(meta, legacy), { recursive: true, force: true });
      removed++;
    } catch (_) { /* not there */ }
  }
  const v3 = path.join(meta, 'audio_tracks_v3');
  let dirs;
  try {
    dirs = await fs.readdir(v3);
  } catch (_) {
    dirs = [];
  }
  const bySafeName = new Map(clipNames.map((name) => [name.replace(/[\\/]/g, '--'), name]));
  for (const dir of dirs) {
    const clipName = bySafeName.get(dir);
    let drop = !clipName;
    if (clipName) {
      const clipPath = path.join(clipLocation, clipName);
      const info = await thumbnails.getThumbnailMetadata(thumbnails.generateThumbnailPath(clipPath));
      drop = Boolean(info && mseAudio.canStream(clipPath, info.audioTracks, info.duration));
    }
    if (!drop) continue;
    try {
      await fs.rm(path.join(v3, dir), { recursive: true, force: true });
      removed++;
    } catch (_) { /* in use or gone, next launch */ }
  }
  if (removed > 0) logger.info(`Storage maintenance: removed ${removed} extracted audio folder(s) the player no longer reads`);
}

module.exports = { run, pruneAudioTracks };
