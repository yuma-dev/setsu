const { app, ipcMain, shell, net } = require('electron');
const semver = require('semver');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { spawn } = require('child_process');
const logger = require('../utils/logger');
const clipdipModule = require('./clipdip');
const telemetry = require('./telemetry');

// Written just before the silent installer runs; read back on next boot to
// show the "Updated to vX" toast (clipdip-style post-update confirmation).
const pendingUpdateMarkerPath = () => path.join(app.getPath('userData'), 'pending-update.json');

const GITHUB_OWNER = 'yuma-dev';
const GITHUB_REPO = 'setsu';
const GITHUB_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const GITHUB_RELEASES_LATEST_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const GITHUB_RELEASES_PREFIX = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
const REQUEST_HEADERS = {
  Accept: 'application/vnd.github.v3+json',
  'User-Agent': 'clip-library-updater'
};
const DOWNLOAD_RETRY_ATTEMPTS = 3;

let updateHandlerRegistered = false;
let openUpdatePageHandlerRegistered = false;
let latestReleaseData = null;
let latestResolvedVersion = null;
let currentMainWindow = null;
// downloadUpdateOnce owns these counters; retry wrapper reports them on exhaustion
let lastDownloadBytes = 0;
let lastDownloadTotalBytes = 0;

function init(mainWindow) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    currentMainWindow = mainWindow;
  }
  ensureIpcHandlers();
}

function ensureIpcHandlers() {
  registerUpdateHandler();
  registerOpenUpdatePageHandler();
}

function isWindowUsable(windowRef) {
  return !!(
    windowRef &&
    !windowRef.isDestroyed() &&
    windowRef.webContents &&
    !windowRef.webContents.isDestroyed()
  );
}

function getActiveWindow(windowRef) {
  if (isWindowUsable(windowRef)) return windowRef;
  if (isWindowUsable(currentMainWindow)) return currentMainWindow;
  return null;
}

function sendToRenderer(channel, payload, windowRef) {
  const targetWindow = getActiveWindow(windowRef);
  if (!targetWindow) return false;

  targetWindow.webContents.send(channel, payload);
  return true;
}

function normalizeVersionTag(tagName) {
  if (typeof tagName !== 'string') return null;
  const trimmed = tagName.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
}

function normalizeGitHubUrl(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) return null;
  const trimmed = urlString.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `https://github.com${trimmed}`;
  }
  return null;
}

function extractTagNameFromReleaseUrl(urlString) {
  const normalizedUrl = normalizeGitHubUrl(urlString);
  if (!normalizedUrl) return null;

  const match = normalizedUrl.match(/\/releases\/tag\/([^/?#]+)/i);
  if (!match || !match[1]) return null;

  try {
    return decodeURIComponent(match[1]);
  } catch (error) {
    return match[1];
  }
}

function buildReleaseTagUrl(version) {
  if (!version) return GITHUB_RELEASES_LATEST_URL;
  return `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${version}`;
}

function getManualUpdateUrl(releaseData = latestReleaseData, latestVersion = latestResolvedVersion) {
  if (releaseData && typeof releaseData.html_url === 'string' && releaseData.html_url.trim()) {
    return releaseData.html_url;
  }
  if (latestVersion) {
    return buildReleaseTagUrl(latestVersion);
  }
  return GITHUB_RELEASES_LATEST_URL;
}

function getAllowedManualUpdateUrl(requestedUrl) {
  const normalized = normalizeGitHubUrl(requestedUrl);
  if (!normalized) return getManualUpdateUrl();
  if (normalized.startsWith(GITHUB_RELEASES_PREFIX)) return normalized;
  return getManualUpdateUrl();
}

// electron's net (chromium's stack) instead of axios (node's): it takes the system proxy and trusts the
// windows certificate store. behind a proxy or an https-scanning antivirus with its own root ca, node
// failed both checks with UNABLE_TO_VERIFY_LEAF_SIGNATURE (update_check_failed, a machine in china)
// while the browser worked. errors keep axios' shape: code (net::ERR_* name) and response.status
function netError(error) {
  const match = /net::(ERR_[A-Z0-9_]+)/.exec(String(error?.message || ''));
  if (match && error && !error.code) error.code = match[1];
  return error;
}

// the timeout covers getting a response, like axios' did; a slow installer download keeps going
async function netGet(url, { headers, timeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let response;
  try {
    response = await net.fetch(url, { headers, signal: controller.signal });
  } catch (error) {
    throw timedOut ? Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }) : netError(error);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`Request failed with status code ${response.status}`), { response: { status: response.status } });
  }
  return response;
}

// net.fetch can't stop at a redirect (manual throws) or report where it went (url stays empty)
function redirectTarget(url, { headers, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, method: 'HEAD', redirect: 'manual', headers });
    const timer = setTimeout(() => {
      req.abort();
      reject(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    req.on('redirect', (_status, _method, redirectUrl) => {
      clearTimeout(timer);
      req.abort();
      resolve(redirectUrl);
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      res.on('data', () => {});
      if (res.statusCode >= 400) {
        reject(Object.assign(new Error(`Request failed with status code ${res.statusCode}`), { response: { status: res.statusCode } }));
      } else {
        resolve('');
      }
    });
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(netError(error));
    });
    req.end();
  });
}

async function fetchLatestReleaseFromApi() {
  const response = await netGet(GITHUB_API_URL, { headers: REQUEST_HEADERS, timeoutMs: 10000 });
  const data = await response.json().catch(() => null);

  if (!data || !data.tag_name) {
    throw new Error('Invalid API response');
  }

  return data;
}

async function fetchLatestReleaseFromRedirectFallback() {
  const location = await redirectTarget(GITHUB_RELEASES_LATEST_URL, { headers: REQUEST_HEADERS, timeoutMs: 10000 });
  const tagName = extractTagNameFromReleaseUrl(location);

  if (!tagName) {
    throw new Error('Fallback release redirect did not contain a tag');
  }

  const normalizedUrl = normalizeGitHubUrl(location) || buildReleaseTagUrl(normalizeVersionTag(tagName));
  return {
    tag_name: tagName,
    body: '',
    assets: [],
    html_url: normalizedUrl
  };
}

function isNetworkError(error) {
  const networkErrorCodes = [
    'ECONNABORTED',
    'ENETUNREACH',
    'ENOTFOUND',
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'EPIPE',
    'ENETDOWN'
  ];

  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : '';
  return (
    networkErrorCodes.includes(error?.code) ||
    // chromium's names for the same, from net.fetch
    /^ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|CONNECTION_\w+|TIMED_OUT|NETWORK_\w+|ADDRESS_UNREACHABLE|PROXY_\w+|TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE)$/.test(error?.code || '') ||
    message.includes('timeout') ||
    message.includes('network')
  );
}

function handleUpdateError(primaryError, fallbackError = null, checkSource = 'api') {
  if (fallbackError) {
    logger.warn('Fallback update check also failed:', fallbackError.message || fallbackError);
  }

  const errors = [primaryError, fallbackError].filter(Boolean);
  const isRateLimited = errors.some((err) => err?.response?.status === 403 || err?.response?.status === 429);
  const hasNetworkIssue = errors.some((err) => isNetworkError(err));
  const lastError = errors[errors.length - 1];

  telemetry.event('update_check_failed', {
    kind: telemetry.KIND.ERROR,
    severity: telemetry.SEVERITY.WARNING,
    context: {
      class: hasNetworkIssue ? 'network_unavailable' : (isRateLimited ? 'rate_limited' : 'unknown'),
      http_status: errors.map((err) => err?.response?.status).filter((status) => Number.isFinite(status)).pop(),
      check_source: checkSource,
      errno: lastError?.code
    }
  });

  if (hasNetworkIssue) {
    logger.warn('Network unavailable, skipping update check');
    return {
      updateAvailable: false,
      error: 'network_unavailable',
      manualUpdateUrl: getManualUpdateUrl()
    };
  }

  if (isRateLimited) {
    logger.warn('GitHub API rate limited');
    return {
      updateAvailable: false,
      error: 'rate_limited',
      manualUpdateUrl: getManualUpdateUrl()
    };
  }

  logger.error('Error checking for updates:', lastError?.message || lastError || primaryError);
  return {
    updateAvailable: false,
    error: lastError?.message || primaryError?.message || 'Unknown error',
    manualUpdateUrl: getManualUpdateUrl()
  };
}

function notifyUpdateDownloadError(message, manualUpdateUrl, windowRef) {
  sendToRenderer('update-download-error', {
    message: message || 'Download failed',
    manualUpdateUrl: manualUpdateUrl || getManualUpdateUrl()
  }, windowRef);
}

function selectWindowsInstallerAsset(releaseData) {
  const assets = Array.isArray(releaseData?.assets) ? releaseData.assets : [];
  return assets.find((asset) => {
    if (!asset?.name || !asset?.browser_download_url) return false;
    const name = asset.name.toLowerCase();
    return (
      name.endsWith('.exe') &&
      !name.endsWith('.blockmap') &&
      !name.includes('delta')
    );
  }) || null;
}

function sanitizeVersionForFilename(version) {
  return String(version || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableDownloadError(error) {
  return isNetworkError(error) || error?.response?.status >= 500;
}

// Coarse bucket for update_download_failed. Enum only, never the message.
function classifyDownloadError(error) {
  if (isNetworkError(error)) return 'network';
  const status = error?.response?.status;
  if (Number.isFinite(status)) return status >= 500 ? 'server' : 'http';
  if (/size mismatch|is empty|not found after write/i.test(error?.message || '')) return 'verify';
  return 'other';
}

async function downloadUpdateOnce({ url, mainWindow, expectedSize = 0, version = null }) {
  const downloadStartedAt = Date.now();
  lastDownloadBytes = 0;
  lastDownloadTotalBytes = 0;

  const response = await netGet(url, {
    headers: { 'User-Agent': REQUEST_HEADERS['User-Agent'] },
    timeoutMs: 300000
  });
  const body = Readable.fromWeb(response.body);

  const totalLength = parseInt(response.headers.get('content-length'), 10) || 0;
  let downloadedLength = 0;
  lastDownloadTotalBytes = totalLength;

  body.on('data', (chunk) => {
    downloadedLength += chunk.length;
    lastDownloadBytes = downloadedLength;
    if (totalLength > 0) {
      const progress = Math.round((downloadedLength / totalLength) * 100);
      sendToRenderer('download-progress', progress, mainWindow);
    }
  });

  const timestamp = Date.now();
  const versionToken = sanitizeVersionForFilename(version || 'latest');
  const tempPath = path.join(app.getPath('temp'), `clip-library-update-${versionToken}-${timestamp}.exe`);

  logger.info(`Writing update to temporary path: ${tempPath}`);
  const writer = fs.createWriteStream(tempPath);
  body.pipe(writer);

  await new Promise((resolve, reject) => {
    const fail = (error) => reject(netError(error));
    writer.on('finish', resolve);
    writer.on('error', fail);
    body.on('error', fail);
  });

  const downloadMs = Date.now() - downloadStartedAt;
  telemetry.metric('update.download_ms', downloadMs, { unit: 'ms' });
  // throughput derived server side from sum(bytes)/sum(ms); ingest API has no 'mbps' unit
  if (downloadedLength > 0) {
    telemetry.metric('update.download_bytes', downloadedLength, { unit: 'bytes' });
  }

  if (!fs.existsSync(tempPath)) {
    telemetry.event('update_verify_failed', {
      kind: telemetry.KIND.ERROR,
      severity: telemetry.SEVERITY.ERROR,
      context: { check: 'missing', expected_bytes: expectedSize, actual_bytes: 0 }
    });
    throw new Error('Downloaded file not found after write');
  }

  const stats = fs.statSync(tempPath);
  if (stats.size <= 0) {
    telemetry.event('update_verify_failed', {
      kind: telemetry.KIND.ERROR,
      severity: telemetry.SEVERITY.ERROR,
      context: { check: 'empty', expected_bytes: expectedSize, actual_bytes: 0 }
    });
    throw new Error('Downloaded file is empty');
  }

  if (expectedSize > 0 && stats.size !== expectedSize) {
    telemetry.event('update_verify_failed', {
      kind: telemetry.KIND.ERROR,
      severity: telemetry.SEVERITY.ERROR,
      context: { check: 'size_mismatch', expected_bytes: expectedSize, actual_bytes: stats.size }
    });
    throw new Error(`Downloaded file size mismatch (${stats.size} !== ${expectedSize})`);
  }

  sendToRenderer('download-progress', 100, mainWindow);
  sendToRenderer('update-download-complete', { path: tempPath }, mainWindow);

  // silent apply, no wizard: stop bundled clipdip first (NSIS can't swap a running
  // exe), then run NSIS silently; relaunched app's startup hook brings clipdip back
  try {
    await clipdipModule.quit();
  } catch (error) {
    logger.warn(`Stopping clipdip before update failed: ${error.message}`);
    telemetry.event('update_sidecar_quit_failed', {
      kind: telemetry.KIND.DEGRADED,
      severity: telemetry.SEVERITY.ERROR,
      context: { errno: error?.code }
    });
  }

  try {
    fs.writeFileSync(
      pendingUpdateMarkerPath(),
      // `from` is read back by checkPostUpdateMarker to name the replaced version
      JSON.stringify({ version, at: Date.now(), from: app.getVersion() })
    );
  } catch (error) {
    logger.warn(`Could not write update marker: ${error.message}`);
    telemetry.event('update_marker_write_failed', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.WARNING,
      context: { errno: error?.code }
    });
  }

  const installer = spawn(tempPath, ['/S', '--force-run'], {
    detached: true,
    stdio: 'ignore'
  });
  // UAC denial/AV quarantine/NSIS failure would otherwise be invisible: we quit
  // 500ms later either way. Report only, quit timing stays untouched.
  installer.on('error', (error) => {
    telemetry.event('update_install_spawn_failed', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.FATAL,
      context: { errno: error?.code }
    });
  });
  installer.unref();

  logger.info(`Update downloaded (${stats.size} bytes), silent installer started`);

  telemetry.sessionEnd('update');

  setTimeout(() => {
    app.quit();
  }, 500);
}

// if the pre-install marker version matches what we're running now, toast it.
// called by main.js once the renderer has loaded.
function checkPostUpdateMarker(mainWindow) {
  const markerPath = pendingUpdateMarkerPath();
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return; // no marker, normal launch
  }
  try {
    fs.unlinkSync(markerPath);
  } catch {
    /* ignore */
  }
  const version = typeof marker?.version === 'string' ? marker.version : null;
  const fromVersion = typeof marker?.from === 'string' ? marker.from : undefined;
  const markerAgeMs = Number.isFinite(marker?.at) ? Date.now() - marker.at : undefined;
  if (version && version === app.getVersion()) {
    logger.info(`Silent update landed: now running v${version}`);
    sendToRenderer('app-updated', { version }, mainWindow);
    telemetry.event('update_applied', {
      kind: telemetry.KIND.CUSTOM,
      severity: telemetry.SEVERITY.INFO,
      context: { from_version: fromVersion, to_version: version, marker_age_ms: markerAgeMs }
    });
  } else if (version) {
    logger.warn(`Update marker version v${version} does not match running v${app.getVersion()} — update may not have applied`);
    // installer ran but version didn't change, and user was never told
    telemetry.event('update_not_applied', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.ERROR,
      context: {
        marker_version: version,
        running_version: app.getVersion(),
        marker_age_ms: markerAgeMs
      }
    });
  }
}

async function downloadUpdateWithRetries(options) {
  let lastError = null;
  for (let attempt = 1; attempt <= DOWNLOAD_RETRY_ATTEMPTS; attempt += 1) {
    try {
      logger.info(`Starting update download (attempt ${attempt}/${DOWNLOAD_RETRY_ATTEMPTS})...`);
      await downloadUpdateOnce(options);
      return;
    } catch (error) {
      lastError = error;
      const retryable = isRetryableDownloadError(error);
      const canRetry = retryable && attempt < DOWNLOAD_RETRY_ATTEMPTS;
      logger.warn(`Update download attempt ${attempt} failed: ${error.message || error}`);
      if (canRetry) {
        await delay(800 * attempt);
        continue;
      }
      telemetry.event('update_download_failed', {
        kind: telemetry.KIND.ERROR,
        severity: telemetry.SEVERITY.ERROR,
        context: {
          attempt,
          bytes: lastDownloadBytes,
          total_bytes: lastDownloadTotalBytes,
          class: classifyDownloadError(error),
          errno: error?.code
        }
      });
      throw error;
    }
  }

  throw lastError || new Error('Download failed');
}

function registerUpdateHandler() {
  if (updateHandlerRegistered) {
    return;
  }

  ipcMain.handle('start-update', async () => {
    logger.info('Starting update download process');
    const activeWindow = getActiveWindow();

    if (!latestReleaseData?.tag_name) {
      logger.warn('No cached release metadata available, attempting a fresh update check');
      const refreshResult = await checkForUpdates(activeWindow, { silent: true });
      if (!refreshResult.updateAvailable) {
        const message = refreshResult.error
          ? `Unable to prepare update: ${refreshResult.error}`
          : 'No update available';
        const manualUpdateUrl = refreshResult.manualUpdateUrl || getManualUpdateUrl();
        notifyUpdateDownloadError(message, manualUpdateUrl, activeWindow);
        throw new Error(message);
      }
    }

    const releaseData = latestReleaseData;
    const manualUpdateUrl = getManualUpdateUrl(releaseData, latestResolvedVersion);
    const exeAsset = selectWindowsInstallerAsset(releaseData);

    if (!exeAsset || !exeAsset.browser_download_url) {
      const message = 'No suitable installer asset found in release';
      notifyUpdateDownloadError(message, manualUpdateUrl, activeWindow);
      throw new Error(message);
    }

    try {
      await downloadUpdateWithRetries({
        url: exeAsset.browser_download_url,
        expectedSize: Number(exeAsset.size) || 0,
        version: latestResolvedVersion,
        mainWindow: activeWindow
      });
      return { success: true };
    } catch (error) {
      const message = error?.message || 'Download failed';
      notifyUpdateDownloadError(message, manualUpdateUrl, activeWindow);
      throw new Error(message);
    }
  });

  updateHandlerRegistered = true;
  logger.info('Update handler registered');
}

function registerOpenUpdatePageHandler() {
  if (openUpdatePageHandlerRegistered) {
    return;
  }

  ipcMain.handle('open-update-page', async (_event, requestedUrl = null) => {
    const targetUrl = getAllowedManualUpdateUrl(requestedUrl);
    try {
      await shell.openExternal(targetUrl);
      return { success: true, url: targetUrl };
    } catch (error) {
      logger.error('Failed to open update page:', error.message || error);
      return {
        success: false,
        url: targetUrl,
        error: error.message || 'Failed to open browser'
      };
    }
  });

  openUpdatePageHandlerRegistered = true;
  logger.info('Open update page handler registered');
}

/**
 * @param {boolean} options.silent - skip the notification, for manual checks
 */
async function checkForUpdates(mainWindow, options = {}) {
  const { silent = false } = options;
  ensureIpcHandlers();

  if (mainWindow && !mainWindow.isDestroyed()) {
    currentMainWindow = mainWindow;
  }

  try {
    logger.info('Checking for updates...');

    let releaseData = null;
    let checkSource = 'api';

    try {
      releaseData = await fetchLatestReleaseFromApi();
    } catch (primaryError) {
      logger.warn(`Primary update check failed, trying redirect fallback: ${primaryError.message || primaryError}`);
      try {
        releaseData = await fetchLatestReleaseFromRedirectFallback();
        checkSource = 'redirect_fallback';
        logger.info('Fallback release check succeeded');
      } catch (fallbackError) {
        return handleUpdateError(primaryError, fallbackError, 'redirect_fallback');
      }
    }

    if (!releaseData?.tag_name) {
      logger.error('Invalid release metadata - missing tag_name');
      return {
        updateAvailable: false,
        error: 'Invalid API response',
        manualUpdateUrl: getManualUpdateUrl()
      };
    }

    const latestVersion = normalizeVersionTag(releaseData.tag_name);
    const currentVersion = app.getVersion();

    if (!semver.valid(latestVersion)) {
      logger.error(`Invalid latest version format: ${latestVersion}`);
      return {
        updateAvailable: false,
        error: 'Invalid version format',
        currentVersion,
        manualUpdateUrl: getManualUpdateUrl(releaseData)
      };
    }

    if (!semver.valid(currentVersion)) {
      logger.error(`Invalid current version format: ${currentVersion}`);
      return {
        updateAvailable: false,
        error: 'Invalid current version',
        currentVersion,
        manualUpdateUrl: getManualUpdateUrl(releaseData, latestVersion)
      };
    }

    latestReleaseData = releaseData;
    latestResolvedVersion = latestVersion;

    const manualUpdateUrl = getManualUpdateUrl(releaseData, latestVersion);
    const baseResult = {
      currentVersion,
      latestVersion,
      manualUpdateUrl,
      checkSource
    };

    if (semver.gt(latestVersion, currentVersion)) {
      logger.info(`Update available: ${currentVersion} -> ${latestVersion}`);
      const result = {
        updateAvailable: true,
        ...baseResult,
        changelog: releaseData.body || 'No release notes available'
      };

      if (!silent) {
        sendToRenderer('show-update-notification', {
          currentVersion,
          latestVersion,
          changelog: result.changelog,
          manualUpdateUrl
        }, mainWindow);
      }

      return result;
    }

    logger.info('Application is up to date');
    return {
      updateAvailable: false,
      ...baseResult
    };
  } catch (error) {
    return handleUpdateError(error);
  }
}

module.exports = {
  init,
  checkForUpdates,
  checkPostUpdateMarker
};
