// detects new clips landing in the clip folder: one native recursive fs.watch
// (ReadDirectoryChangesW), replacing chokidar's per-file watches which cost
// ~7s of main-thread work at launch on a 2,800-clip library, blocking the window

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const telemetry = require('./telemetry');

const VIDEO_EXTENSIONS = new Set(['.mp4', '.avi', '.mov', '.mkv', '.webm']);
// clip counts as finished once size hasn't changed for this long
const STABILITY_MS = 2000;
const POLL_MS = 250;
const LOCKED_POLL_MS = 1000;
// restart after a watcher error: 5s doubling to 5min, a removed drive or dropped share comes back eventually
const RESTART_BASE_MS = 5000;
const RESTART_MAX_MS = 5 * 60 * 1000;
// a gone file is re-checked after this before it's called removed: the storage compressor trashes the
// original and renames its output into place, a gap the first stat can land in
const REMOVAL_CONFIRM_MS = 1500;

let watcher = null;
let watcherAlive = false;
let currentLocation = '';
let onNewClipCallback = null;
let onOverflowCallback = null;
let onRemovedClipCallback = null;
// filePath -> timer, removals waiting on their confirm stat
const removals = new Map();
let restartTimer = null;
let restartAttempts = 0;
// filePath -> { size, stableSince, since, timer }
const pending = new Map();
// announced files, so a burst of events after (rename/change pair for one create) doesn't double-announce
const announced = new Set();

function isHidden(relative) {
  return relative.split('/').some((part) => part.startsWith('.'));
}

function clearPending() {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  announced.clear();
  for (const timer of removals.values()) clearTimeout(timer);
  removals.clear();
}

// a rename event on a file that no longer stats is a delete or a move out (a rename shows up as one
// of these plus a create). the owner drops names it never listed
function confirmRemoved(filePath) {
  if (removals.has(filePath)) return;
  const location = currentLocation;
  removals.set(filePath, setTimeout(() => {
    removals.delete(filePath);
    if (location !== currentLocation || pending.has(filePath)) return;
    fs.stat(filePath, (error) => {
      if (error?.code !== 'ENOENT' || location !== currentLocation) return;
      announced.delete(filePath);
      const fileName = path.relative(currentLocation, filePath).replace(/\\/g, '/');
      if (typeof onRemovedClipCallback === 'function') onRemovedClipCallback(fileName, filePath);
    });
  }, REMOVAL_CONFIRM_MS));
}

function announce(filePath) {
  announced.add(filePath);
  const fileName = path.relative(currentLocation, filePath).replace(/\\/g, '/');
  if (typeof onNewClipCallback === 'function') onNewClipCallback(fileName, filePath);
}

function poll(filePath) {
  const entry = pending.get(filePath);
  if (!entry) return;
  fs.stat(filePath, (error, stats) => {
    if (!pending.has(filePath)) return;
    if (error || !stats.isFile()) {
      // deleted or replaced before it settled: not a new clip. gone at the very first look, it was
      // an existing clip being deleted or moved away
      pending.delete(filePath);
      if (error?.code === 'ENOENT' && entry.size === -1) confirmRemoved(filePath);
      return;
    }
    const now = Date.now();
    if (stats.size !== entry.size) {
      entry.size = stats.size;
      entry.stableSince = now;
    }
    // a recording written straight into the library keeps growing; announce only once it stops
    if (now - entry.stableSince >= STABILITY_MS) {
      // an explorer copy has its final size from the first byte, the write lock is what tells
      isWriteLocked(filePath, (locked) => {
        if (!pending.has(filePath)) return;
        if (locked) {
          entry.timer = setTimeout(() => poll(filePath), LOCKED_POLL_MS);
          return;
        }
        pending.delete(filePath);
        announce(filePath);
      });
      return;
    }
    entry.timer = setTimeout(() => poll(filePath), POLL_MS);
  });
}

// EBUSY on a write open = another process holds it without write sharing (copy still running).
// opening without writing leaves the mtime alone
function isWriteLocked(filePath, done) {
  fs.open(filePath, 'r+', (error, fd) => {
    if (error) return done(error.code === 'EBUSY');
    fs.close(fd, () => done(false));
  });
}

function track(filePath) {
  if (announced.has(filePath)) return;
  const existing = pending.get(filePath);
  if (existing) {
    // still being written, poller keeps watching its size
    return;
  }
  const now = Date.now();
  const entry = { size: -1, stableSince: now, since: now, timer: null };
  pending.set(filePath, entry);
  entry.timer = setTimeout(() => poll(filePath), POLL_MS);
}

// a directory move/rename fires one rename event for itself, none for its clips
function trackDirectory(dirPath) {
  fs.readdir(dirPath, { withFileTypes: true }, (error, entries) => {
    if (error) return;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'icons') trackDirectory(full);
      } else if (entry.isFile() && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        track(full);
      }
    }
  });
}

function onFsEvent(eventType, filename) {
  if (!filename) {
    // ReadDirectoryChangesW overflow, events dropped: let owner rescan
    if (typeof onOverflowCallback === 'function') {
      Promise.resolve().then(onOverflowCallback).catch((error) => logger.warn(`Watcher rescan failed: ${error.message}`));
    }
    return;
  }
  const relative = String(filename).replace(/\\/g, '/');
  if (isHidden(relative)) return;
  const filePath = path.join(currentLocation, String(filename));
  if (!VIDEO_EXTENSIONS.has(path.extname(relative).toLowerCase())) {
    if (eventType !== 'rename' || relative.split('/').includes('icons')) return;
    fs.stat(filePath, (error, stats) => {
      if (!error && stats.isDirectory()) trackDirectory(filePath);
    });
    return;
  }
  if (eventType === 'rename') {
    // create, move-in, or delete; the stat in poll() tells them apart
    if (announced.has(filePath)) {
      fs.stat(filePath, (error) => {
        if (!error) return;
        announced.delete(filePath);
        if (error.code === 'ENOENT') confirmRemoved(filePath);
      });
      return;
    }
    track(filePath);
  } else if (pending.has(filePath)) {
    // bytes still arriving for a tracked file, poller notices the growing size
  }
}

/**
 * @param {string} clipLocation
 * @param {object} options
 * @param {Function} options.onNewClip - (fileName, filePath)
 * @param {Function} [options.onOverflow] - events were lost, should rescan
 * @param {Function} [options.onRemovedClip] - (fileName, filePath), a clip file went away
 * @returns {object|null}
 */
function setupFileWatcher(clipLocation, { onNewClip, onOverflow, onRemovedClip } = {}) {
  restartAttempts = 0;
  onRemovedClipCallback = onRemovedClip || null;
  return startWatcher(clipLocation, onNewClip, onOverflow);
}

function scheduleRestart() {
  if (restartTimer) return;
  const location = currentLocation;
  const delay = Math.min(RESTART_BASE_MS * 2 ** restartAttempts, RESTART_MAX_MS);
  restartAttempts += 1;
  logger.info(`File watcher restart in ${delay}ms (attempt ${restartAttempts})`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    // clip folder changed meanwhile, that setup already owns the watcher
    if (location !== currentLocation || watcherAlive) return;
    startWatcher(location, onNewClipCallback, onOverflowCallback);
    // events during the outage were missed
    if (watcherAlive && typeof onOverflowCallback === 'function') {
      Promise.resolve().then(onOverflowCallback).catch((error) => logger.warn(`Watcher rescan failed: ${error.message}`));
    }
  }, delay);
  if (typeof restartTimer.unref === 'function') restartTimer.unref();
}

// keeps the callbacks from the first setup, for when only the clip folder changes
function repointFileWatcher(clipLocation) {
  restartAttempts = 0;
  return startWatcher(clipLocation, onNewClipCallback, onOverflowCallback);
}

function startWatcher(clipLocation, onNewClip, onOverflow) {
  if (!clipLocation) {
    logger.warn('No clip location provided for file watcher');
    telemetry.event('watcher_not_started', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.WARNING
    });
    return null;
  }

  stopFileWatcher();
  const setupAtMs = Date.now();
  currentLocation = clipLocation;
  onNewClipCallback = onNewClip;
  onOverflowCallback = onOverflow;

  try {
    watcher = fs.watch(clipLocation, { persistent: true, recursive: true }, onFsEvent);
  } catch (error) {
    logger.error('File watcher failed to start:', error);
    watcherAlive = false;
    telemetry.event('watcher_error', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.ERROR,
      context: { errno: error?.code, ms_since_setup: 0 }
    });
    scheduleRestart();
    return null;
  }
  watcherAlive = true;

  const thisWatcher = watcher;
  watcher.on('error', (error) => {
    logger.error('File watcher error:', error);
    if (thisWatcher !== watcher) return;
    watcherAlive = false;
    try {
      thisWatcher.close();
    } catch {}
    watcher = null;
    scheduleRestart();
    telemetry.event('watcher_error', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.ERROR,
      context: {
        errno: error?.code,
        ms_since_setup: Date.now() - setupAtMs
      }
    });
  });

  telemetry.metric('watcher_ready_ms', Date.now() - setupAtMs, { unit: 'ms' });
  logger.info(`File watcher set up for: ${clipLocation}`);
  return watcher;
}

function stopFileWatcher() {
  clearPending();
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (!watcher) return;
  try {
    watcher.close();
  } catch (error) {
    logger.warn('Error closing file watcher:', error);
    telemetry.event('watcher_close_failed', {
      kind: telemetry.KIND.DEGRADED,
      severity: telemetry.SEVERITY.WARNING,
      context: { errno: error?.code }
    });
  }
  watcher = null;
  watcherAlive = false;
}

/** @returns {boolean} */
function isWatcherAlive() {
  return watcherAlive;
}

module.exports = {
  setupFileWatcher,
  repointFileWatcher,
  stopFileWatcher,
  isWatcherAlive
};
