/**
 * ffmpeg module: encoding/export, NVENC with software fallback.
 */

const { execFile } = require('child_process');
const { ipcMain, BrowserWindow } = require('electron');
const fileClipboard = require('../utils/file-clipboard');
const path = require('path');
const freshClips = require('./fresh-clips');
const fs = require('fs').promises;
const os = require('os');
const ffmpeg = require('fluent-ffmpeg');
const {
  loadExportLayers,
  volumeLayerFilters,
  buildOverlayGraph,
  buildFxGraph,
  buildTimeMap,
  speedAudio,
  retimeAudio,
  planSounds,
  mixSounds
} = require('./layer-export');
const { ffmpegPath, ffprobePath } = require('./ffmpeg-binaries');
// header reads for getClipInfo, shared with the player's frame engine
const mp4 = require('../player-legacy/mp4');
const logger = require('../utils/logger');
const telemetry = require('./telemetry');
const { logActivity } = require('../utils/activity-tracker');
const exportView = require('./export-view');
const NVENC_STATUS_TTL_MS = 5 * 60 * 1000;
const DECODER_LIST_TTL_MS = 5 * 60 * 1000;
const HWACCEL_LIST_TTL_MS = 5 * 60 * 1000;
// discord's free limit is 20 MB since aug 2026 (10 before), 5% under it like the old 9.5 of 10
const DISCORD_TARGET_BYTES = Math.floor(19 * 1024 * 1024);
// 96k made voice audibly worse than the recording (clipdip writes 192k per track)
const DISCORD_AUDIO_BITRATE_K = 128;
const UNKNOWN_CODEC_KEY = '__unknown__';
const CUDA_DECODER_BY_CODEC = {
  h264: 'h264_cuvid',
  hevc: 'hevc_cuvid',
  av1: 'av1_cuvid',
  mpeg2video: 'mpeg2_cuvid',
  vp8: 'vp8_cuvid',
  vp9: 'vp9_cuvid',
  mjpeg: 'mjpeg_cuvid'
};
const EXPORT_QUALITY_VALUES = new Set(['discord', 'high', 'lossless']);
const EXPORT_PRESET_VALUES = new Set([
  'discord_fast',
  'discord_quality',
  'compact',
  'balanced',
  'high_fidelity',
  'quality_first',
  'max_quality',
  'archival_lossless',
  'custom'
]);
const EXPORT_SIZE_GOAL_VALUES = new Set(['auto', 'discord_20mb', 'small_25mb', 'medium_50mb', 'large_100mb', 'unlimited']);
const EXPORT_QUALITY_BIAS_VALUES = new Set(['performance', 'balanced', 'quality']);
const EXPORT_SPEED_BIAS_VALUES = new Set(['fast', 'balanced', 'best']);
const EXPORT_SIZE_GOAL_BYTES = {
  auto: null,
  discord_20mb: DISCORD_TARGET_BYTES,
  small_25mb: Math.floor(25 * 1024 * 1024),
  medium_50mb: Math.floor(50 * 1024 * 1024),
  large_100mb: Math.floor(100 * 1024 * 1024),
  unlimited: null
};
const EXPORT_PRESET_CONFIG = {
  discord_fast: {
    quality: 'discord',
    sizeGoal: 'discord_20mb',
    qualityBias: 'balanced',
    speedBias: 'fast'
  },
  discord_quality: {
    quality: 'discord',
    sizeGoal: 'discord_20mb',
    qualityBias: 'quality',
    speedBias: 'balanced'
  },
  compact: {
    quality: 'high',
    sizeGoal: 'small_25mb',
    qualityBias: 'performance',
    speedBias: 'fast'
  },
  balanced: {
    quality: 'high',
    sizeGoal: 'medium_50mb',
    qualityBias: 'balanced',
    speedBias: 'balanced'
  },
  high_fidelity: {
    quality: 'high',
    sizeGoal: 'medium_50mb',
    qualityBias: 'quality',
    speedBias: 'balanced'
  },
  quality_first: {
    quality: 'high',
    sizeGoal: 'large_100mb',
    qualityBias: 'quality',
    speedBias: 'best'
  },
  max_quality: {
    quality: 'high',
    sizeGoal: 'unlimited',
    qualityBias: 'quality',
    speedBias: 'best'
  },
  archival_lossless: {
    quality: 'lossless',
    sizeGoal: 'unlimited',
    qualityBias: 'quality',
    speedBias: 'best'
  }
};
const NVENC_PRESET_BY_SPEED_BIAS = {
  fast: { discord: 'p1', high: 'p3', lossless: 'p5' },
  balanced: { discord: 'p2', high: 'p5', lossless: 'p6' },
  best: { discord: 'p4', high: 'p6', lossless: 'p7' }
};
const SOFTWARE_PRESET_BY_SPEED_BIAS = {
  fast: 'superfast',
  balanced: 'fast',
  best: 'medium'
};
const QUALITY_BIAS_BITRATE_SCALE = {
  performance: 0.82,
  balanced: 1,
  quality: 1.2
};
const QUALITY_BIAS_CQ_DELTA = {
  performance: 3,
  balanced: 0,
  quality: -2
};
const DISCORD_LOOKAHEAD_BY_SPEED = {
  fast: 0,
  balanced: 8,
  best: 16
};
const DISCORD_BFRAMES_BY_SPEED = {
  fast: 0,
  balanced: 2,
  best: 2
};
const HIGH_LOOKAHEAD_BY_SPEED = {
  fast: 8,
  balanced: 20,
  best: 32
};
const HIGH_BFRAMES_BY_SPEED = {
  fast: 0,
  balanced: 2,
  best: 3
};
let nvencStatusCache = null;
let aacMfProbe = null;
let decoderListCache = null;
let hwAccelListCache = null;
const preferredDecodeModeByCodec = new Map();

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

const PROBE_FALLBACK_COALESCE_MS = 600000;

/** errno string when the spawn itself failed, number exit code otherwise.
 * accepts a raw Error or execFileAsync's `{ error, stdout, stderr }` rejection. */
function execErrorCodes(rejection) {
  const error = rejection && rejection.error ? rejection.error : rejection;
  const code = error?.code;
  return {
    errno: typeof code === 'string' ? code : undefined,
    exit_code: typeof code === 'number' ? code : undefined
  };
}

/** Pull the numeric exit code out of a fluent-ffmpeg error message. */
function parseFfmpegExitCode(error) {
  const match = String(error?.message || '').match(/exited with code (-?\d+)/i);
  return match ? Number(match[1]) : undefined;
}

/** raw text can contain the input path, so it must never leave the machine.
 * @returns {'no_encoder'|'driver'|'device'|'other'} */
function classifyNvencFailure(rawText) {
  const text = String(rawText || '').toLowerCase();
  if (/unknown encoder|encoder not found|no such encoder|cannot find encoder/.test(text)) {
    return 'no_encoder';
  }
  if (/driver|nvcuda|nvml|version mismatch|minimum required/.test(text)) {
    return 'driver';
  }
  if (/no capable devices|no device|device not found|no_device|invalid device|out of memory|not supported/.test(text)) {
    return 'device';
  }
  return 'other';
}

/** numbers/enum strings only; decodeErrors holds raw ffmpeg stderr and is dropped. */
function reportExportBenchmark(benchmark) {
  if (!benchmark || typeof benchmark !== 'object') return;
  const context = {};
  for (const [key, value] of Object.entries(benchmark)) {
    if (key === 'decodeErrors' || key === 'timestamp') continue;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      context[key] = value;
    } else if (Array.isArray(value)) {
      context[key] = value.filter((v) => typeof v === 'string' || typeof v === 'number');
    }
  }

  telemetry.event('export_succeeded', {
    kind: telemetry.KIND.CUSTOM,
    severity: telemetry.SEVERITY.INFO,
    context
  });

  const encoder = typeof benchmark.encoder === 'string' ? benchmark.encoder : 'unknown';
  if (Number.isFinite(benchmark.elapsedMs)) {
    telemetry.metric('export_ms', benchmark.elapsedMs, { unit: 'ms', dims: { encoder } });
  }
  // ingest API's ratio unit is 0..1, unlike the unbounded realtime factor; record
  // duration instead so fleet factor = sum(duration)/sum(elapsed) server side
  if (Number.isFinite(benchmark.clipDurationSeconds)) {
    telemetry.metric('export_source_ms', benchmark.clipDurationSeconds * 1000, {
      unit: 'ms',
      dims: { encoder }
    });
  }
  if (Number.isFinite(benchmark.outputBytes)) {
    telemetry.metric('export_output_bytes', benchmark.outputBytes, {
      unit: 'bytes',
      dims: { encoder }
    });
  }
}

/** the clipboard write has no error path for a file it took but didn't keep; a readback mismatch
 * is the only failure signal available */
async function verifyClipboardWrite(filePath) {
  if (await fileClipboard.holdsFiles([filePath])) return;

  const report = (outputBytes) => {
    telemetry.event('clipboard_copy_unverified', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.WARNING,
      context: { output_bytes: outputBytes }
    });
  };
  fs.stat(filePath).then((stats) => report(stats.size), () => report(undefined));
}

// whether ffmpeg runs and whether nvenc works only change with the ffmpeg build or the gpu driver,
// and finding out was -version, -encoders and a test encode on every launch (and the encode again
// every heartbeat). kept in userData under that key; a failed nvenc probe is never kept
const CAPS_FILE = 'ffmpeg-caps.json';
let capsKeyPromise = null;

function capsKey() {
  capsKeyPromise ??= (async () => {
    const st = await fs.stat(ffmpegPath);
    let gpu = '';
    try {
      const { app } = require('electron');
      const info = await app.getGPUInfo('basic');
      gpu = (info?.gpuDevice || []).map((d) => `${d.vendorId}:${d.deviceId}:${d.driverVersion}`).join('|');
    } catch (_) { /* no gpu info, the binary alone keys it */ }
    return `${st.size}:${Math.round(st.mtimeMs)}:${gpu}`;
  })();
  return capsKeyPromise;
}

function capsFile() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), CAPS_FILE);
}

async function readCaps(key) {
  try {
    const saved = JSON.parse(await fs.readFile(capsFile(), 'utf8'));
    return saved && saved.key === key && saved.nvenc ? saved : null;
  } catch (_) {
    return null;
  }
}

async function initFFmpeg() {
  const key = await capsKey().catch(() => null);
  const saved = key ? await readCaps(key) : null;
  if (saved) {
    nvencStatusCache = { ...saved.nvenc, checkedAt: Date.now() };
    logger.info(`[ffmpeg] ${saved.version} (cached), NVENC ${saved.nvenc.available ? 'available' : 'unavailable'}`);
    return saved.version;
  }
  const stdout = await probeFFmpeg();
  try {
    const status = await getNvencStatus({ forceRefresh: true });
    logger.info(`[ffmpeg] NVENC status on startup: ${status.available ? 'available' : 'unavailable'} (${status.reason})`);
    if (key && status.keep) {
      const version = String(stdout).split(/\r?\n/)[0].trim();
      const { available, mode, reason } = status;
      await fs.writeFile(capsFile(), JSON.stringify({ key, version, nvenc: { available, mode, reason, keep: true } })).catch(() => undefined);
    }
  } catch (statusError) {
    logger.warn(`[ffmpeg] Failed to probe NVENC status on startup: ${statusError?.message || statusError}`);
  }
  return stdout;
}

function probeFFmpeg() {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-version'], (error, stdout, stderr) => {
      if (error) {
        logger.error('Error getting ffmpeg version:', error);
        // app still boots with a broken ffmpeg; every export/thumbnail then fails one by one
        telemetry.event('ffmpeg_init_failed', {
          kind: telemetry.KIND.CRASH,
          severity: telemetry.SEVERITY.FATAL,
          context: execErrorCodes(error),
          error
        });
        reject(error);
      } else {
        logger.info('FFmpeg version:', stdout);
        resolve(stdout);
      }
    });
  });
}

/** @returns {Promise<string>} */
function getFFmpegVersion() {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-version'], (error, stdout, stderr) => {
      if (error) {
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });
}

function getNullOutputTarget() {
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

function execFileAsync(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, (error, stdout, stderr) => {
      if (error) {
        reject({
          error,
          stdout: stdout || '',
          stderr: stderr || ''
        });
        return;
      }
      resolve({
        stdout: stdout || '',
        stderr: stderr || ''
      });
    });
  });
}

// recorder clips are variable rate and report their 1/1200000 time base as r_frame_rate, which made
// progress frames/72M (stuck at 0%) and a speed layer's fps filter ask for 1.2M fps. no capture runs
// above this, the average rate is the real one then
const MAX_REAL_FPS = 480;
// the size-goal frame rate cap, see fpsCapped in the export pipeline
const SIZE_GOAL_MIN_BPP = 0.018;
const SIZE_GOAL_CAP_FPS = 30;
function streamFrameRate(stream) {
  const r = parseFrameRate(stream?.r_frame_rate);
  if (r <= MAX_REAL_FPS) return r;
  const avg = parseFrameRate(stream?.avg_frame_rate);
  return avg <= MAX_REAL_FPS ? avg : 60;
}

function parseFrameRate(frameRateValue) {
  if (!frameRateValue || typeof frameRateValue !== 'string') return 30;
  const [rawNum, rawDen] = frameRateValue.split('/');
  const numerator = Number(rawNum);
  const denominator = Number(rawDen);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return 30;
  }
  const fps = numerator / denominator;
  return Number.isFinite(fps) && fps > 0 ? fps : 30;
}

// mediafoundation aac over the native encoder: at the same bitrate it leaves about a third of the
// error on a voice mix (measured on a clipdip clip). missing on windows N without the media pack
function getAudioEncoder() {
  if (!aacMfProbe) {
    aacMfProbe = execFileAsync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '0.2',
      '-c:a', 'aac_mf', '-b:a', '128k', '-f', 'null', '-'
    ]).then(() => 'aac_mf', (rejection) => {
      logger.warn(`[ffmpeg] aac_mf unavailable, exports use the native aac: ${String(rejection?.stderr || rejection?.error?.message || '').trim().slice(0, 200)}`);
      return 'aac';
    });
  }
  return aacMfProbe;
}

async function getNvencStatus(options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const now = Date.now();

  if (
    !forceRefresh &&
    nvencStatusCache &&
    // a definite answer holds for the session, a failed probe is retried after the ttl
    (nvencStatusCache.keep || (now - nvencStatusCache.checkedAt) < NVENC_STATUS_TTL_MS)
  ) {
    return nvencStatusCache;
  }

  try {
    const encoderResult = await execFileAsync(ffmpegPath, ['-hide_banner', '-encoders']);
    const supportsNvenc = /h264_nvenc/i.test(`${encoderResult.stdout}\n${encoderResult.stderr}`);

    if (!supportsNvenc) {
      nvencStatusCache = {
        available: false,
        mode: 'software',
        reason: 'Bundled FFmpeg does not include h264_nvenc.',
        keep: true,
        checkedAt: now
      };
      return nvencStatusCache;
    }

    await execFileAsync(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'testsrc=duration=0.2:size=320x180:rate=30',
      '-frames:v', '1',
      '-an',
      '-c:v', 'h264_nvenc',
      '-f', 'null',
      getNullOutputTarget()
    ]);

    nvencStatusCache = {
      available: true,
      mode: 'nvenc',
      reason: 'NVENC probe succeeded.',
      keep: true,
      checkedAt: now
    };
    return nvencStatusCache;
  } catch (probeError) {
    const stderr = probeError?.stderr || '';
    const stdout = probeError?.stdout || '';
    const message = probeError?.error?.message || '';
    const reasonRaw = `${stderr}\n${stdout}\n${message}`.trim();
    telemetry.event('nvenc_probe_failed', {
      kind: telemetry.KIND.DEGRADED,
      severity: telemetry.SEVERITY.WARNING,
      context: {
        reason_class: classifyNvencFailure(reasonRaw),
        exit_code: execErrorCodes(probeError).exit_code,
        ms: Date.now() - now
      }
    });
    nvencStatusCache = {
      available: false,
      mode: 'software',
      reason: (reasonRaw || 'NVENC probe failed.').slice(0, 1200),
      checkedAt: now
    };
    return nvencStatusCache;
  }
}

async function getDecoderNames(options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const now = Date.now();

  if (
    !forceRefresh &&
    decoderListCache &&
    (now - decoderListCache.checkedAt) < DECODER_LIST_TTL_MS
  ) {
    return new Set(decoderListCache.names);
  }

  const decoderResult = await execFileAsync(ffmpegPath, ['-hide_banner', '-decoders']);
  const rawText = `${decoderResult.stdout}\n${decoderResult.stderr}`;
  const names = new Set();

  rawText.split(/\r?\n/).forEach((line) => {
    const match = line.match(/^\s*[VASD\.]{6}\s+([^\s]+)\s+/);
    if (match && match[1]) {
      names.add(match[1].toLowerCase());
    }
  });

  decoderListCache = {
    names: Array.from(names),
    checkedAt: now
  };

  return names;
}

async function getHwAccelNames(options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const now = Date.now();

  if (
    !forceRefresh &&
    hwAccelListCache &&
    (now - hwAccelListCache.checkedAt) < HWACCEL_LIST_TTL_MS
  ) {
    return new Set(hwAccelListCache.names);
  }

  const hwAccelResult = await execFileAsync(ffmpegPath, ['-hide_banner', '-hwaccels']);
  const rawText = `${hwAccelResult.stdout}\n${hwAccelResult.stderr}`;
  const names = new Set();

  rawText.split(/\r?\n/).forEach((line) => {
    const normalized = String(line || '').trim().toLowerCase();
    if (!normalized || normalized.startsWith('hardware acceleration methods')) {
      return;
    }
    if (/^[a-z0-9_]+$/.test(normalized)) {
      names.add(normalized);
    }
  });

  hwAccelListCache = {
    names: Array.from(names),
    checkedAt: now
  };

  return names;
}

function getCudaDecoderForCodec(codecName, decoderNames) {
  const normalizedCodec = String(codecName || '').toLowerCase();
  const candidate = CUDA_DECODER_BY_CODEC[normalizedCodec];
  if (!candidate) return null;
  return decoderNames.has(candidate) ? candidate : null;
}

function getCodecPreferenceKey(codecName) {
  const normalized = String(codecName || '').toLowerCase().trim();
  return normalized || UNKNOWN_CODEC_KEY;
}

function buildDecodeModeOrder({ sourceCodec, requestedCudaDecoder, hwAccelNames }) {
  const modes = [];
  const addMode = (mode) => {
    if (!mode || modes.includes(mode)) return;
    modes.push(mode);
  };

  const hasCuda = hwAccelNames.has('cuda');
  const hasD3d11va = hwAccelNames.has('d3d11va');
  const hasDxva2 = hwAccelNames.has('dxva2');
  const preferenceKey = getCodecPreferenceKey(sourceCodec);
  const preferredMode = preferredDecodeModeByCodec.get(preferenceKey);

  if (preferredMode) {
    addMode(preferredMode);
  }
  if (hasCuda && requestedCudaDecoder) {
    addMode('cuda_cuvid');
  }
  if (hasCuda) {
    addMode('cuda');
  }
  if (hasD3d11va) {
    addMode('d3d11va');
  }
  if (hasDxva2) {
    addMode('dxva2');
  }
  addMode('none');

  return modes;
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function chooseSetting(rawValue, allowedValues, fallbackValue) {
  return allowedValues.has(rawValue) ? rawValue : fallbackValue;
}

function calculateTargetVideoBitrateKbps(durationSeconds, targetBytes, audioBitrateKbps, options = {}) {
  const duration = Math.max(0.5, Number(durationSeconds) || 0.5);
  const bytes = Number(targetBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  const reserveKbps = Number.isFinite(options.reserveKbps) ? options.reserveKbps : 48;
  const minKbps = Number.isFinite(options.minKbps) ? options.minKbps : 450;
  const maxKbps = Number.isFinite(options.maxKbps) ? options.maxKbps : 14000;
  const totalKbpsBudget = Math.floor((bytes * 8) / duration / 1000);
  const videoKbps = totalKbpsBudget - Math.max(0, Number(audioBitrateKbps) || 0) - reserveKbps;
  return Math.max(minKbps, Math.min(maxKbps, videoKbps));
}

function resolveAudioBitrateKbps({ quality, sizeGoal }) {
  if (quality === 'discord') {
    return DISCORD_AUDIO_BITRATE_K;
  }
  if (quality === 'lossless') {
    return sizeGoal === 'unlimited' ? 320 : 192;
  }
  if (sizeGoal === 'discord_20mb' || sizeGoal === 'small_25mb') {
    return 128;
  }
  if (sizeGoal === 'large_100mb' || sizeGoal === 'unlimited') {
    return 256;
  }
  return 192;
}

function resolveExportTuning(settings, requestedQuality, durationSeconds) {
  const normalizedQuality = chooseSetting(requestedQuality, EXPORT_QUALITY_VALUES, 'discord');
  const normalizedPreset = chooseSetting(settings?.exportPreset, EXPORT_PRESET_VALUES, 'balanced');
  // settings-manager migrates the old id, a value from before that load still means discord
  const rawSizeGoal = settings?.exportSizeGoal === 'discord_10mb' ? 'discord_20mb' : settings?.exportSizeGoal;
  const normalizedSizeGoal = chooseSetting(rawSizeGoal, EXPORT_SIZE_GOAL_VALUES, 'discord_20mb');
  const normalizedQualityBias = chooseSetting(settings?.exportQualityBias, EXPORT_QUALITY_BIAS_VALUES, 'balanced');
  const normalizedSpeedBias = chooseSetting(settings?.exportSpeedBias, EXPORT_SPEED_BIAS_VALUES, 'fast');

  let resolvedQuality = normalizedQuality;
  let resolvedSizeGoal = normalizedSizeGoal;
  let resolvedQualityBias = normalizedQualityBias;
  let resolvedSpeedBias = normalizedSpeedBias;

  if (normalizedPreset !== 'custom') {
    const presetValues = EXPORT_PRESET_CONFIG[normalizedPreset];
    if (presetValues) {
      resolvedQuality = presetValues.quality;
      resolvedSizeGoal = presetValues.sizeGoal;
      resolvedQualityBias = presetValues.qualityBias;
      resolvedSpeedBias = presetValues.speedBias;
    }
  }

  const audioBitrateKbps = resolveAudioBitrateKbps({
    quality: resolvedQuality,
    sizeGoal: resolvedSizeGoal
  });
  const sizeGoalBytes = EXPORT_SIZE_GOAL_BYTES[resolvedSizeGoal];
  const qualityBitrateScale = QUALITY_BIAS_BITRATE_SCALE[resolvedQualityBias] || 1;

  const bitrateMaxByQuality = resolvedQuality === 'discord'
    ? 14000
    : (resolvedQuality === 'high' ? 50000 : 120000);
  const bitrateMinByQuality = resolvedQuality === 'discord' ? 450 : 900;

  let sizeCapVideoBitrateKbps = null;
  if (Number.isFinite(sizeGoalBytes) && sizeGoalBytes > 0) {
    sizeCapVideoBitrateKbps = calculateTargetVideoBitrateKbps(
      durationSeconds,
      sizeGoalBytes,
      audioBitrateKbps,
      // Keep this as a real cap; do not force a high floor that can inflate output.
      { minKbps: 32, maxKbps: bitrateMaxByQuality }
    );
  }

  let nominalVideoBitrateKbps = null;
  if (resolvedQuality === 'discord') {
    nominalVideoBitrateKbps = calculateTargetVideoBitrateKbps(
      durationSeconds,
      DISCORD_TARGET_BYTES,
      audioBitrateKbps,
      { minKbps: 450, maxKbps: 14000 }
    );
  } else if (resolvedQuality === 'high') {
    nominalVideoBitrateKbps = clampNumber(
      14000,
      bitrateMinByQuality,
      bitrateMaxByQuality
    );
  }

  if (Number.isFinite(nominalVideoBitrateKbps) && nominalVideoBitrateKbps > 0) {
    nominalVideoBitrateKbps = Math.round(clampNumber(
      nominalVideoBitrateKbps * qualityBitrateScale,
      bitrateMinByQuality,
      bitrateMaxByQuality
    ));
  }

  let targetVideoBitrateKbps = nominalVideoBitrateKbps;
  if (
    Number.isFinite(sizeCapVideoBitrateKbps) &&
    sizeCapVideoBitrateKbps > 0 &&
    Number.isFinite(targetVideoBitrateKbps) &&
    targetVideoBitrateKbps > 0
  ) {
    targetVideoBitrateKbps = Math.min(targetVideoBitrateKbps, sizeCapVideoBitrateKbps);
  }
  if (Number.isFinite(targetVideoBitrateKbps) && targetVideoBitrateKbps > 0) {
    const targetMinKbps = Number.isFinite(sizeCapVideoBitrateKbps) && sizeCapVideoBitrateKbps > 0
      ? 32
      : bitrateMinByQuality;
    targetVideoBitrateKbps = Math.round(clampNumber(
      targetVideoBitrateKbps,
      targetMinKbps,
      bitrateMaxByQuality
    ));
  }

  const speedPresetMap = NVENC_PRESET_BY_SPEED_BIAS[resolvedSpeedBias] || NVENC_PRESET_BY_SPEED_BIAS.fast;
  const nvencPreset = speedPresetMap[resolvedQuality] || 'p3';
  const softwarePreset = SOFTWARE_PRESET_BY_SPEED_BIAS[resolvedSpeedBias] || SOFTWARE_PRESET_BY_SPEED_BIAS.fast;
  const cqDelta = QUALITY_BIAS_CQ_DELTA[resolvedQualityBias] || 0;
  const discordLookahead = DISCORD_LOOKAHEAD_BY_SPEED[resolvedSpeedBias] ?? 0;
  const discordBframes = DISCORD_BFRAMES_BY_SPEED[resolvedSpeedBias] ?? 0;
  const highLookahead = HIGH_LOOKAHEAD_BY_SPEED[resolvedSpeedBias] ?? 20;
  const highBframes = HIGH_BFRAMES_BY_SPEED[resolvedSpeedBias] ?? 2;

  return {
    preset: normalizedPreset,
    requestedQuality: normalizedQuality,
    quality: resolvedQuality,
    sizeGoal: resolvedSizeGoal,
    qualityBias: resolvedQualityBias,
    speedBias: resolvedSpeedBias,
    sizeGoalBytes,
    qualityBitrateScale,
    nominalVideoBitrateKbps,
    sizeCapVideoBitrateKbps,
    audioBitrateKbps,
    targetVideoBitrateKbps,
    nvencPreset,
    softwarePreset,
    cqDelta,
    discordLookahead,
    discordBframes,
    highLookahead,
    highBframes
  };
}

async function getExportAccelerationStatus(options = {}) {
  const nvencStatus = await getNvencStatus(options);
  let cudaDecoders = [];
  let hwAccels = [];

  try {
    const decoderNames = await getDecoderNames(options);
    cudaDecoders = Object.values(CUDA_DECODER_BY_CODEC).filter((decoderName) => decoderNames.has(decoderName));
  } catch (error) {
    logger.warn(`[ffmpeg] Failed to query decoders for acceleration status: ${error.message}`);
  }

  try {
    const hwAccelNames = await getHwAccelNames(options);
    hwAccels = Array.from(hwAccelNames);
  } catch (error) {
    logger.warn(`[ffmpeg] Failed to query hwaccels for acceleration status: ${error.message}`);
  }

  return {
    ...nvencStatus,
    cudaDecoders,
    hwAccels
  };
}

async function buildExportBenchmark(payload) {
  const {
    mode,
    destination,
    outputPath,
    startedAtMs,
    start,
    end,
    speed,
    volume,
    quality = null,
    requestedQuality = null,
    exportPreset = null,
    exportSizeGoal = null,
    exportQualityBias = null,
    exportSpeedBias = null,
    encoder,
    sourceWidth = null,
    sourceHeight = null,
    sourceFps = null,
    outputFps = null,
    sourceCodec = null,
    sourcePixelFormat = null,
    hwDecodeEnabled = false,
    hwDecodeMode = 'none',
    requestedCudaDecoder = null,
    decodeAttempts = [],
    decodeErrors = {},
    targetSizeBytes = null,
    nominalVideoBitrateKbps = null,
    sizeCapVideoBitrateKbps = null,
    targetVideoBitrateKbps = null,
    targetAudioBitrateKbps = null,
    videoFilters = [],
    audioFilters = []
  } = payload;

  const clipDurationSeconds = Math.max(0.01, Number(end) - Number(start));
  const elapsedMs = Math.max(1, Date.now() - startedAtMs);
  const elapsedSeconds = Number((elapsedMs / 1000).toFixed(2));
  const realtimeFactorX = Number((clipDurationSeconds / (elapsedMs / 1000)).toFixed(2));

  let outputBytes = null;
  let outputSizeMB = null;
  try {
    const stats = await fs.stat(outputPath);
    outputBytes = stats.size;
    outputSizeMB = Number((stats.size / (1024 * 1024)).toFixed(2));
  } catch (error) {
    logger.warn(`[ffmpeg] Failed to read export output size for benchmark: ${error.message}`);
  }

  const benchmark = {
    mode,
    destination,
    encoder,
    quality,
    requestedQuality,
    exportPreset,
    exportSizeGoal,
    exportQualityBias,
    exportSpeedBias,
    sourceWidth,
    sourceHeight,
    sourceFps,
    outputFps,
    sourceCodec,
    sourcePixelFormat,
    hwDecodeEnabled,
    hwDecodeMode,
    requestedCudaDecoder,
    decodeAttempts,
    decodeErrors,
    targetSizeMB: Number.isFinite(targetSizeBytes) && targetSizeBytes > 0
      ? Number((targetSizeBytes / (1024 * 1024)).toFixed(2))
      : null,
    nominalVideoBitrateKbps: Number.isFinite(nominalVideoBitrateKbps) && nominalVideoBitrateKbps > 0
      ? Math.round(nominalVideoBitrateKbps)
      : null,
    sizeCapVideoBitrateKbps: Number.isFinite(sizeCapVideoBitrateKbps) && sizeCapVideoBitrateKbps > 0
      ? Math.round(sizeCapVideoBitrateKbps)
      : null,
    targetVideoBitrateKbps: Number.isFinite(targetVideoBitrateKbps) && targetVideoBitrateKbps > 0
      ? Math.round(targetVideoBitrateKbps)
      : null,
    targetAudioBitrateKbps: Number.isFinite(targetAudioBitrateKbps) && targetAudioBitrateKbps > 0
      ? Math.round(targetAudioBitrateKbps)
      : null,
    videoFilters,
    audioFilters,
    clipDurationSeconds: Number(clipDurationSeconds.toFixed(2)),
    elapsedMs,
    elapsedSeconds,
    realtimeFactorX,
    speed: Number((Number(speed) || 1).toFixed(2)),
    volume: Number((Number(volume) || 1).toFixed(2)),
    outputBytes,
    outputSizeMB,
    timestamp: new Date().toISOString()
  };

  return benchmark;
}

/**
 * @param {string} filePath
 * @returns {Promise<object>}
 */
function ffprobeAsync(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) reject(err);
      else resolve(metadata);
    });
  });
}

// export helpers
/** mixes per-track volumes then layers master volume, all-track volume layers and the speed
 * retime on top; null if no mix requested. output is always labeled [aout] for -map [aout]. an empty mix
 * with sounds (no audio stream, or every track muted) puts the sounds on outDur of silence */
function buildAudioMixFilterComplex({
  audioMix,
  effectiveVolume,
  hasBaseVolumeChange,
  effectiveSpeed,
  hasSpeedChange,
  layers = [],
  start = 0,
  duration = 0,
  tmap = null,
  sounds = [],
  soundInput = 1,
  outDur = 0
}) {
  if (!Array.isArray(audioMix)) return null;
  if (audioMix.length === 0) {
    if (sounds.length === 0 || !(outDur > 0)) return null;
    const m = mixSounds('abed', sounds, soundInput);
    return [`anullsrc=r=48000:cl=stereo,atrim=duration=${outDur.toFixed(4)}[abed]`, ...m.parts, `[${m.out}]anull[aout]`].join(';');
  }

  const parts = [];

  const inputLabels = [];
  audioMix.forEach((track, idx) => {
    const streamIndex = Number(track.streamIndex);
    if (!Number.isFinite(streamIndex)) return;
    const vol = Number.isFinite(track.volume) ? Math.max(0, track.volume) : 1;
    const label = `mt${idx}`;
    inputLabels.push(label);
    // pre-stage volume per track so amix sees weighted inputs; the track's own volume layers
    // follow it, same order as the player's layer node after the mixer gain
    const trackLayers = volumeLayerFilters(layers, start, duration, (t) => t === track.ordinal);
    parts.push(`[0:${streamIndex}]${[`volume=${vol}`, ...trackLayers].join(',')}[${label}]`);
  });
  if (inputLabels.length === 0) return null;

  let mixedLabel;
  if (inputLabels.length === 1) {
    mixedLabel = inputLabels[0];
  } else {
    mixedLabel = 'mt_mix';
    parts.push(
      `${inputLabels.map((l) => `[${l}]`).join('')}` +
      `amix=inputs=${inputLabels.length}:normalize=0:duration=longest[${mixedLabel}]`
    );
  }

  // post-mix transforms mirror the single-stream filter chain
  const postFilters = [];
  if (hasBaseVolumeChange) postFilters.push(`volume=${effectiveVolume}`);
  postFilters.push(...volumeLayerFilters(layers, start, duration, (t) => t === 'all'));
  const retime = Boolean(tmap && tmap.segmented);
  if (hasSpeedChange && !retime) postFilters.push(...speedAudio(effectiveSpeed, tmap?.clipPitch));

  // speed layers and sounds need labelled steps after the mix
  if (retime || sounds.length > 0) {
    let label = mixedLabel;
    if (postFilters.length > 0) {
      parts.push(`[${label}]${postFilters.join(',')}[apost]`);
      label = 'apost';
    }
    if (retime) {
      const r = retimeAudio(label, tmap);
      parts.push(...r.parts);
      label = r.out;
    }
    if (sounds.length > 0) {
      const m = mixSounds(label, sounds, soundInput);
      parts.push(...m.parts);
      label = m.out;
    }
    parts.push(`[${label}]anull[aout]`);
    return parts.join(';');
  }

  if (postFilters.length > 0) {
    parts.push(`[${mixedLabel}]${postFilters.join(',')}[aout]`);
  } else if (inputLabels.length === 1) {
    // lone track, no transforms: pass through under [aout]
    parts.push(`[${mixedLabel}]anull[aout]`);
  } else {
    // amix already produced [mt_mix]; rename to [aout]
    const last = parts.pop();
    parts.push(last.replace(`[${mixedLabel}]`, '[aout]'));
  }

  return parts.join(';');
}

/** keep tracks separate: one stream a track, each with the master volume and its own layers.
 * only without sounds and speed layers, those mix into one bed */
function buildSplitAudio(opts) {
  const out = [];
  opts.audioMix.forEach((track, i) => {
    const g = buildAudioMixFilterComplex({ ...opts, audioMix: [track] });
    if (!g) return;
    out.push({ graph: g.replace(/\[(mt0|apost|aout)\]/g, (_, l) => `[s${i}${l}]`), label: `s${i}aout` });
  });
  return out;
}

async function exportVideoWithFallback(options) {
  const {
    inputPath,
    outputPath,
    start,
    end,
    volume,
    speed,
    quality,
    exportSettings = null,
    layers = [],
    audioMix = null,
    onProgress,
    onFallback,
    onDecodeFallback,
    allowAudioCopy = true,
    emitGlobalProgress = true,
    // the export view's shape, look, ending and format, see main/export-view.js
    view = null
  } = options;
  const duration = Math.max(0.01, Number(end) - Number(start));
  // setpts and the audio retime squeeze or stretch the trim, the file runs duration / speed, speed
  // layers included. -t, the frame count and the size-goal bitrate all go by that, or 2x keeps going
  // past the trim end
  const timeMap = buildTimeMap(
    layers,
    Number(start) || 0,
    duration,
    Number(speed) > 0 ? Number(speed) : 1,
    exportSettings?.speedPitch
  );
  const outputDuration = timeMap.outDur;
  const ending = view && view.ending ? exportView.endingFiles(view.outW, view.outH) : null;
  if (view && view.ending && !ending) logger.warn('[ffmpeg] ending files missing, exporting without the ending');
  // the size goal covers the ending too
  const totalDuration = outputDuration + (ending ? exportView.ENDING_S : 0);
  const resolvedTuning = resolveExportTuning(exportSettings, quality, totalDuration);
  const effectiveQuality = resolvedTuning.quality;

  const reportProgress = (percent) => {
    const normalized = Math.max(0, Math.min(100, Number(percent) || 0));
    if (typeof onProgress === 'function') {
      try {
        onProgress(normalized);
      } catch (error) {
        logger.warn(`Export progress callback failed: ${error.message}`);
      }
    }
    if (emitGlobalProgress) {
      emitProgress(normalized);
    }
  };

  const notifyFallback = () => {
    if (typeof onFallback === 'function') {
      try {
        onFallback();
      } catch (error) {
        logger.warn(`Export fallback callback failed: ${error.message}`);
      }
    }
    if (emitGlobalProgress) {
      emitFallbackNotice();
    }
  };

  const notifyDecodeFallback = (payload) => {
    if (typeof onDecodeFallback === 'function') {
      try {
        onDecodeFallback(payload);
      } catch (error) {
        logger.warn(`Export decode fallback callback failed: ${error.message}`);
      }
    }
    if (emitGlobalProgress) {
      emitDecodeFallbackNotice(payload);
    }
  };

  return new Promise((resolve, reject) => {
    let usingFallback = false;
    let lastProgressTime = Date.now();
    let totalFrames = 0;
    let processedFrames = 0;
    let decodeFallbackNotified = false;
    const pipelineStartedAtMs = Date.now();

    ffmpeg.ffprobe(inputPath, async (err, metadata) => {
      if (err) {
        logger.error('Error getting video info:', err);
        telemetry.event('export_failed', {
          kind: telemetry.KIND.ERROR,
          severity: telemetry.SEVERITY.ERROR,
          context: {
            stage: 'probe',
            ms: Date.now() - pipelineStartedAtMs,
            duration_s: Math.round(duration),
            exit_code: parseFfmpegExitCode(err),
            errno: typeof err?.code === 'string' ? err.code : undefined
          }
        });
        reject(err);
        return;
      }

      const videoStream = Array.isArray(metadata.streams)
        ? metadata.streams.find((stream) => stream.codec_type === 'video') || metadata.streams[0]
        : null;
      const sourceRate = streamFrameRate(videoStream);
      const sourceWidth = Number(videoStream?.width) || null;
      const sourceHeight = Number(videoStream?.height) || null;
      const sourceFps = Number(sourceRate.toFixed(2));
      const needsScaleDown = (
        !view &&
        effectiveQuality === 'discord' &&
        Number.isFinite(sourceHeight) &&
        sourceHeight > 1080
      );
      const outH = needsScaleDown ? 1080 : (sourceHeight || 1080);
      const outW = needsScaleDown && sourceWidth && sourceHeight
        ? Math.round((sourceWidth * 1080) / sourceHeight / 2) * 2
        : (sourceWidth || 1920);
      // a size goal can leave nvenc too few bits a frame for fast game footage, it then overshoots
      // the goal instead (rocket league 1080p60: 1.4-1.9x over at 0.009-0.012 bits per pixel, on
      // target from 0.017). half the frames or fewer buys the bits back
      const sizeBound = Number.isFinite(resolvedTuning.sizeCapVideoBitrateKbps)
        && resolvedTuning.targetVideoBitrateKbps <= resolvedTuning.sizeCapVideoBitrateKbps;
      // the view picks its own frame rate and size, never above the source's rate
      const baseRate = view ? Math.min(view.fps, sourceRate) : sourceRate;
      const encW = view ? view.outW : outW;
      const encH = view ? view.outH : outH;
      const bitsPerPixel = (resolvedTuning.targetVideoBitrateKbps * 1000) / (encW * encH * baseRate);
      const fpsCapped = sizeBound && baseRate > SIZE_GOAL_CAP_FPS && bitsPerPixel < SIZE_GOAL_MIN_BPP;
      const fps = fpsCapped ? SIZE_GOAL_CAP_FPS : baseRate;
      // without -r the encoder takes a recorder clip's 1.2M r_frame_rate as its rate, nvenc then
      // budgets about a bit a frame and lands ~3x over the size goal. the average rate as cfr keeps
      // the frame count
      const bogusRate = parseFrameRate(videoStream?.r_frame_rate) > MAX_REAL_FPS;
      // the view graph ends on its own fps filter
      const outputRate = !view && (fpsCapped || bogusRate) ? Number(fps.toFixed(3)) : null;
      totalFrames = Math.ceil(totalDuration * fps);
      const sourceCodec = typeof videoStream?.codec_name === 'string'
        ? videoStream.codec_name.toLowerCase()
        : null;
      const sourcePixelFormat = typeof videoStream?.pix_fmt === 'string'
        ? videoStream.pix_fmt
        : null;
      const codecPreferenceKey = getCodecPreferenceKey(sourceCodec);

      const speedValue = Number(speed);
      const volumeValue = Number(volume);
      const effectiveSpeed = Number.isFinite(speedValue) && speedValue > 0 ? speedValue : 1;
      const effectiveVolume = Number.isFinite(volumeValue) ? volumeValue : 1;

      const hasSpeedChange = Math.abs(effectiveSpeed - 1) > 0.001;
      const hasBaseVolumeChange = Math.abs(effectiveVolume - 1) > 0.001;

      const exportStart = Number(start) || 0;
      // without a mix only one stream plays, a per-track layer only means it when it's the only one
      const audioStreamCount = Array.isArray(metadata.streams)
        ? metadata.streams.filter((s) => s.codec_type === 'audio').length
        : 0;

      const videoFilters = [];
      if (timeMap.segmented) {
        // speed layers: one piecewise setpts, then back to a constant rate so slow parts repeat
        // frames and fast parts drop them
        videoFilters.push(timeMap.setpts, `fps=${fps}`);
      } else if (hasSpeedChange) {
        videoFilters.push(`setpts=${1 / effectiveSpeed}*PTS`);
      }
      if (needsScaleDown) {
        videoFilters.push('scale=-2:1080:flags=fast_bilinear');
      }
      // kept out of videoFilters: that array goes to telemetry, overlay inputs are file paths
      const overlayGraph = buildOverlayGraph({
        layers,
        start: exportStart,
        duration,
        speed: effectiveSpeed,
        outW,
        outH,
        fps,
        tmap: timeMap
      });
      // blur and zoom work on the source frame, before the retime and any scale down
      const fxGraph = buildFxGraph({ layers, start: exportStart, duration, width: sourceWidth, height: sourceHeight });
      const sounds = planSounds(layers, exportStart, duration, timeMap);
      const soundInput = 1 + (overlayGraph ? overlayGraph.inputs.length : 0);

      const buildAudioFilter = () => {
        const filters = [];
        if (hasBaseVolumeChange) {
          filters.push(`volume=${effectiveVolume}`);
        }
        filters.push(...volumeLayerFilters(layers, exportStart, duration, (t) => t === 'all' || (audioStreamCount <= 1 && t === 0)));
        if (hasSpeedChange) {
          filters.push(...speedAudio(effectiveSpeed, timeMap.clipPitch));
        }
        return filters;
      };

      const audioFilters = buildAudioFilter();
      // overlays count too, they also rule out hw decode: overlay can't take cuda frames
      const needsVideoFilter = videoFilters.length > 0 || overlayGraph !== null || fxGraph !== null || view !== null;
      // speed layers and sounds need the graph; a single-track clip gets a mix of its one stream
      const needsAudioGraph = timeMap.segmented || sounds.length > 0;
      const firstAudio = Array.isArray(metadata.streams) ? metadata.streams.find((s) => s.codec_type === 'audio') : null;
      // a clip without audio still carries its sounds, on an empty mix
      // the view always builds a graph, the ending and split tracks hang off the mix
      const mix = !Array.isArray(audioMix) && (needsAudioGraph || view)
        ? (firstAudio ? [{ streamIndex: firstAudio.index, ordinal: 0, volume: 1 }] : sounds.length > 0 || view ? [] : audioMix)
        : audioMix;
      // an explicit mix from the renderer replaces the single-stream filter chain
      // with filter_complex; an *empty* mix means every track muted/hidden, so -an unless sounds play
      const audioMixProvided = Array.isArray(mix);
      const audioMixSilent = Boolean(view?.gif) || (audioMixProvided && mix.length === 0 && sounds.length === 0);
      const audioFilterComplex = audioMixProvided && !audioMixSilent
        ? buildAudioMixFilterComplex({
            audioMix: mix,
            effectiveVolume,
            hasBaseVolumeChange,
            effectiveSpeed,
            hasSpeedChange,
            layers,
            start: exportStart,
            duration,
            tmap: timeMap,
            sounds,
            soundInput,
            outDur: outputDuration
          })
        : null;
      const usingAudioMix = audioFilterComplex !== null || audioMixSilent;

      // inputs after the sounds: the framed card and its mask, then the ending's picture and sound
      const cardFiles = view?.cardFiles || null;
      const cardInput = soundInput + (audioFilterComplex ? sounds.length : 0);
      const endingInput = ending ? cardInput + (cardFiles ? 1 : 0) : null;
      const endingSoundInput = ending && !view.gif ? endingInput + 1 : null;

      // the audio graph and what gets mapped. a plain export maps [aout] when there is a graph
      let audioGraph = audioFilterComplex;
      let audioMaps = audioFilterComplex ? ['[aout]'] : [];
      if (view && !view.gif) {
        const split = view.split && mix.length > 1 && sounds.length === 0 && !timeMap.segmented
          ? buildSplitAudio({
              audioMix: mix,
              effectiveVolume,
              hasBaseVolumeChange,
              effectiveSpeed,
              hasSpeedChange,
              layers,
              start: exportStart,
              duration,
              tmap: timeMap
            })
          : [];
        if (split.length > 1) {
          const parts = split.map((t) => t.graph);
          audioMaps = split.map((t) => `[${t.label}]`);
          if (ending) {
            // the ending's sound rides on the first track only
            audioMaps = split.map((t, i) => {
              parts.push(exportView.endingAudio({
                inLabel: t.label,
                outLabel: `ae${i}`,
                outDur: outputDuration,
                soundInput: endingSoundInput,
                withSound: i === 0,
                tag: `e${i}`
              }));
              return `[ae${i}]`;
            });
          }
          audioGraph = parts.join(';');
        } else if (ending) {
          const pre = audioFilterComplex
            ? audioFilterComplex.replace(/\[aout\]$/, '[apre]')
            : exportView.silentBed('apre', outputDuration);
          audioGraph = `${pre};${exportView.endingAudio({ inLabel: 'apre', outLabel: 'aout', outDur: outputDuration, soundInput: endingSoundInput })}`;
          audioMaps = ['[aout]'];
        }
      }
      const noAudioOut = audioMaps.length === 0 && audioMixSilent;
      const needsAudioFilter = !usingAudioMix && audioFilters.length > 0;
      const canAttemptHwDecode = !needsVideoFilter;

      const targetVideoBitrateKbps = Number.isFinite(resolvedTuning.targetVideoBitrateKbps)
        ? resolvedTuning.targetVideoBitrateKbps
        : null;
      const nominalVideoBitrateKbps = Number.isFinite(resolvedTuning.nominalVideoBitrateKbps)
        ? resolvedTuning.nominalVideoBitrateKbps
        : null;
      const sizeCapVideoBitrateKbps = Number.isFinite(resolvedTuning.sizeCapVideoBitrateKbps)
        ? resolvedTuning.sizeCapVideoBitrateKbps
        : null;
      const targetAudioBitrateKbps = resolvedTuning.audioBitrateKbps;
      let audioEncoder = await getAudioEncoder();
      const shouldCopyAudio = !usingAudioMix && !needsAudioFilter && allowAudioCopy && effectiveQuality !== 'discord';
      const audioOptions = () => {
        if (noAudioOut) return [];
        if (shouldCopyAudio) return ['-c:a copy'];
        return [`-c:a ${audioEncoder}`, `-b:a ${targetAudioBitrateKbps}k`];
      };
      logger.info(
        `[ffmpeg] Export pipeline: quality=${effectiveQuality}, requestedQuality=${resolvedTuning.requestedQuality}, ` +
        `preset=${resolvedTuning.preset}, sizeGoal=${resolvedTuning.sizeGoal}, qualityBias=${resolvedTuning.qualityBias}, speedBias=${resolvedTuning.speedBias}, ` +
        `speed=${effectiveSpeed}, videoFilter=${needsVideoFilter}, audioFilter=${needsAudioFilter}, hwDecodeCandidate=${canAttemptHwDecode}, scaleDown=${needsScaleDown}, fps=${sourceFps}${fpsCapped ? ` capped to ${fps}` : ""}, ` +
        `nominalVideo=${nominalVideoBitrateKbps || 'none'}k, videoCap=${sizeCapVideoBitrateKbps || 'none'}k, ` +
        `targetVideo=${targetVideoBitrateKbps || 'none'}k, targetAudio=${targetAudioBitrateKbps}k ${audioEncoder}`
      );

      const maybeReportProgress = (percent) => {
        if (!Number.isFinite(percent)) return;
        const now = Date.now();
        if (now - lastProgressTime >= 100) {
          reportProgress(Math.min(percent, 99.9));
          lastProgressTime = now;
        }
      };

      const handleProgressEvent = (progressData) => {
        const eventPercent = Number(progressData?.percent);
        if (Number.isFinite(eventPercent)) {
          maybeReportProgress(eventPercent);
          return;
        }
        const eventFrames = Number(progressData?.frames);
        if (Number.isFinite(eventFrames) && totalFrames > 0) {
          maybeReportProgress((eventFrames / totalFrames) * 100);
        }
      };

      let requestedCudaDecoder = null;
      let activeDecodeMode = 'none';
      let hwDecodeEnabled = false;
      const attemptedDecodeModes = [];
      const decodeErrors = {};

      const createBaseCommand = (decodeMode = 'none') => {
        const command = ffmpeg(inputPath)
          .inputOptions(['-threads 0'])
          .seekInput(start)
          .setDuration(totalDuration);

        if (decodeMode === 'cuda_cuvid') {
          const cudaInputOptions = [
            '-hwaccel cuda',
            '-hwaccel_output_format cuda',
            '-extra_hw_frames 8'
          ];
          if (requestedCudaDecoder) {
            cudaInputOptions.push(`-c:v ${requestedCudaDecoder}`);
          }
          command.inputOptions(cudaInputOptions);
        } else if (decodeMode === 'cuda') {
          command.inputOptions([
            '-hwaccel cuda',
            '-hwaccel_output_format cuda',
            '-extra_hw_frames 8'
          ]);
        } else if (decodeMode === 'd3d11va') {
          command.inputOptions(['-hwaccel d3d11va']);
        } else if (decodeMode === 'dxva2') {
          command.inputOptions(['-hwaccel dxva2']);
        }

        // after the main input's options: fluent applies inputOptions to the last added input
        if (overlayGraph) {
          for (const input of overlayGraph.inputs) {
            command.input(input.path).inputOptions(input.options);
          }
        }
        // sounds come after the overlays, soundInput counts on that order
        if (audioFilterComplex) {
          for (const sound of sounds) command.input(sound.path);
        }
        // cardInput and endingInput count on this order too
        if (cardFiles) command.input(cardFiles.card);
        if (ending) {
          command.input(ending.video);
          if (endingSoundInput !== null) command.input(ending.sound);
        }

        if (audioGraph || overlayGraph || fxGraph || view) {
          // ffmpeg rejects -vf next to -filter_complex on the same stream, so video filters go
          // into the graph as [vout]; -filter_complex disables automatic mapping, maps are explicit
          const graph = [];
          let src = '[0:v:0]';
          if (fxGraph) {
            graph.push(...fxGraph.chains);
            src = `[${fxGraph.out}]`;
          }
          if (overlayGraph) {
            graph.push(`${src}${videoFilters.length ? videoFilters.join(',') : 'null'}[vbase]`, ...overlayGraph.chains);
          } else if (needsVideoFilter) {
            graph.push(`${src}${videoFilters.length ? videoFilters.join(',') : 'null'}[vout]`);
          }
          if (view) {
            // the clip with its layers comes out as [vpre], the view takes it from there to [vout]
            const joined = graph.join(';');
            const at = joined.lastIndexOf('[vout]');
            graph.length = 0;
            graph.push(
              `${joined.slice(0, at)}[vpre]${joined.slice(at + 6)}`,
              exportView.buildViewVideo({
                inLabel: 'vpre',
                outLabel: 'vout',
                view: { ...view, fps },
                srcW: sourceWidth || 1920,
                srcH: sourceHeight || 1080,
                outDur: outputDuration,
                cardInput,
                cardFiles,
                endingInput
              })
            );
          }
          if (audioGraph) graph.push(audioGraph);
          command.outputOptions(['-filter_complex', graph.join(';'), '-map', needsVideoFilter ? '[vout]' : '0:v:0']);
          if (audioMaps.length > 0) {
            for (const m of audioMaps) command.outputOptions(['-map', m]);
          } else if (noAudioOut) {
            command.outputOptions(['-an']);
          } else {
            // a stream straight from the input can still take -af next to the graph
            command.outputOptions(['-map', '0:a:0?']);
            if (needsAudioFilter) command.audioFilters(audioFilters);
          }
        } else {
          if (needsVideoFilter) {
            command.videoFilters(videoFilters);
          }
          if (audioMixSilent) {
            command.outputOptions(['-an']); // no audio output, codec choice irrelevant
          } else if (needsAudioFilter) {
            command.audioFilters(audioFilters);
          }
        }
        // speed layers already end on an fps filter at this rate
        if (outputRate && !timeMap.segmented) command.outputOptions(['-r', String(outputRate)]);

        return command;
      };

      const getPipelineInfo = () => ({
        sourceWidth,
        sourceHeight,
        sourceFps,
        outputFps: Number(fps.toFixed(2)),
        sourceCodec,
        sourcePixelFormat,
        requestedQuality: resolvedTuning.requestedQuality,
        resolvedQuality: effectiveQuality,
        exportPreset: resolvedTuning.preset,
        exportSizeGoal: resolvedTuning.sizeGoal,
        exportQualityBias: resolvedTuning.qualityBias,
        exportSpeedBias: resolvedTuning.speedBias,
        targetSizeBytes: resolvedTuning.sizeGoalBytes,
        nominalVideoBitrateKbps,
        sizeCapVideoBitrateKbps,
        targetVideoBitrateKbps,
        targetAudioBitrateKbps,
        hwDecodeEnabled,
        hwDecodeMode: activeDecodeMode,
        requestedCudaDecoder,
        decodeAttempts: [...attemptedDecodeModes],
        decodeErrors: { ...decodeErrors },
        videoFilters: [...videoFilters],
        audioFilters: [...audioFilters]
      });

      const runSoftwareEncode = () => {
        const softwareStartedAtMs = Date.now();
        const softwarePreset = resolvedTuning.softwarePreset;
        const baseSoftwareCrf = effectiveQuality === 'discord'
          ? 28
          : (effectiveQuality === 'high' ? 20 : 0);
        const softwareCrf = effectiveQuality === 'lossless'
          ? 0
          : clampNumber(baseSoftwareCrf + resolvedTuning.cqDelta, 14, 36);

        const softwareEncoder = view?.gif ? 'gif' : view?.codec === 'av1' ? 'libsvtav1' : 'libx264';
        let softwareOptions;
        if (softwareEncoder === 'gif') {
          softwareOptions = ['-c:v gif', '-loop 0', '-f gif'];
        } else if (softwareEncoder === 'libsvtav1') {
          // preset 8 keeps a minute of 1080p60 near real time on a mid cpu
          softwareOptions = ['-c:v libsvtav1', '-preset 8', `-crf ${exportView.av1Crf(view)}`, '-pix_fmt yuv420p'];
        } else {
          softwareOptions = [
            '-c:v libx264',
            `-preset ${softwarePreset}`,
            effectiveQuality === 'lossless' ? '-crf 0' : `-crf ${softwareCrf}`,
            '-pix_fmt yuv420p'
          ];
        }
        softwareOptions.push('-progress pipe:1', '-stats_period 0.1');

        softwareOptions.push(...audioOptions());

        if (softwareEncoder !== 'gif' && effectiveQuality !== 'lossless' && Number.isFinite(targetVideoBitrateKbps)) {
          softwareOptions.push(`-maxrate ${targetVideoBitrateKbps}k`);
          softwareOptions.push(`-bufsize ${Math.max(targetVideoBitrateKbps * 2, 1200)}k`);
        }

        createBaseCommand('none')
          .outputOptions(softwareOptions)
          .on('progress', handleProgressEvent)
          .on('stderr', (stderrLine) => {
            const frameMatch = stderrLine.match(/frame=\s*(\d+)/);
            if (frameMatch) {
              processedFrames = parseInt(frameMatch[1]);
              maybeReportProgress((processedFrames / totalFrames) * 100);
            }
          })
          .on('end', () => {
            reportProgress(100);
            resolve({
              usingFallback,
              pipeline: getPipelineInfo()
            });
          })
          .on('error', (ffmpegError, stdout, stderr) => {
            if (audioEncoder === 'aac_mf' && !noAudioOut && !shouldCopyAudio) {
              // the probe passed but mediafoundation can still refuse an odd rate or layout
              logger.warn(`[ffmpeg] software export failed with aac_mf, retrying with the native aac: ${ffmpegError.message}`);
              audioEncoder = 'aac';
              reportProgress(0);
              runSoftwareEncode();
              return;
            }
            logger.error('FFmpeg error:', ffmpegError.message);
            logger.error('FFmpeg stdout:', stdout);
            logger.error('FFmpeg stderr:', stderr);
            // last resort, nothing left to fall back to
            telemetry.event('export_failed', {
              kind: telemetry.KIND.ERROR,
              severity: telemetry.SEVERITY.ERROR,
              context: {
                stage: 'encode',
                encoder: softwareEncoder,
                exit_code: parseFfmpegExitCode(ffmpegError),
                ms: Date.now() - softwareStartedAtMs,
                duration_s: Math.round(duration),
                source_codec: sourceCodec,
                width: sourceWidth,
                height: sourceHeight,
                fps: sourceFps
              }
            });
            reject(ffmpegError);
          })
          .save(outputPath);
      };

      // gif is software only
      if (view?.gif) {
        reportProgress(0);
        runSoftwareEncode();
        return;
      }

      const nvencStatus = await getNvencStatus();
      if (!nvencStatus.available) {
        usingFallback = true;
        notifyFallback();
        logger.warn(`[ffmpeg] NVENC unavailable. Using software encode. Reason: ${nvencStatus.reason}`);
        // export just takes several times longer; reason is classified, never raw stderr
        telemetry.event('nvenc_runtime_fallback', {
          kind: telemetry.KIND.DEGRADED,
          severity: telemetry.SEVERITY.WARNING,
          context: {
            reason: classifyNvencFailure(nvencStatus.reason),
            elapsed_ms: Date.now() - pipelineStartedAtMs
          }
        });
        reportProgress(0);
        runSoftwareEncode();
        return;
      }

      let decodeModes = ['none'];
      if (canAttemptHwDecode) {
        let decoderNames = new Set();
        let hwAccelNames = new Set();

        try {
          decoderNames = await getDecoderNames();
        } catch (decoderError) {
          logger.warn(`[ffmpeg] Failed to query decoder support: ${decoderError.message}`);
        }

        try {
          hwAccelNames = await getHwAccelNames();
        } catch (hwAccelError) {
          logger.warn(`[ffmpeg] Failed to query hwaccel support: ${hwAccelError.message}`);
        }

        requestedCudaDecoder = getCudaDecoderForCodec(sourceCodec, decoderNames);
        decodeModes = buildDecodeModeOrder({
          sourceCodec,
          requestedCudaDecoder,
          hwAccelNames
        });

        logger.info(
          `[ffmpeg] Decode mode order for codec=${sourceCodec || 'unknown'}: ${decodeModes.join(' -> ')}` +
          `${requestedCudaDecoder ? ` (cudaDecoder=${requestedCudaDecoder})` : ''}`
        );

        if (decodeModes.length === 1 && decodeModes[0] === 'none') {
          decodeFallbackNotified = true;
          notifyDecodeFallback({
            sourceCodec,
            requestedCudaDecoder,
            decodeAttempts: ['none'],
            decodeErrors: {
              none: 'No compatible hardware decode backend detected by ffmpeg.'
            }
          });
        }
      }

      // each cascade step is a full ffmpeg spawn, only logged today; user just sees a slow export
      let cascadeReported = false;
      const reportDecodeCascade = (finalMode) => {
        if (cascadeReported || attemptedDecodeModes.length < 2) return;
        cascadeReported = true;
        telemetry.event('hwdecode_cascade', {
          kind: telemetry.KIND.DEGRADED,
          severity: telemetry.SEVERITY.WARNING,
          context: {
            modes_tried: [...attemptedDecodeModes],
            final_mode: finalMode,
            attempts: attemptedDecodeModes.length,
            source_codec: sourceCodec,
            pix_fmt: sourcePixelFormat
          }
        });
      };

      const runNvencAttempt = (decodeModeIndex = 0) => {
        const decodeMode = decodeModes[decodeModeIndex] || 'none';
        const isCudaDecodeMode = decodeMode === 'cuda' || decodeMode === 'cuda_cuvid';
        activeDecodeMode = decodeMode;
        hwDecodeEnabled = decodeMode !== 'none';
        attemptedDecodeModes.push(decodeMode);

        if (decodeMode === 'none' && decodeModeIndex > 0 && !decodeFallbackNotified) {
          decodeFallbackNotified = true;
          notifyDecodeFallback({
            sourceCodec,
            requestedCudaDecoder,
            decodeAttempts: [...attemptedDecodeModes],
            decodeErrors: { ...decodeErrors }
          });
        }

        processedFrames = 0;
        lastProgressTime = Date.now();

        const command = createBaseCommand(decodeMode);

        const nvencQualityOptions = [];
        switch (effectiveQuality) {
          case 'lossless':
            nvencQualityOptions.push(
              '-c:v h264_nvenc',
              `-preset ${resolvedTuning.nvencPreset}`,
              '-tune lossless',
              '-rc:v constqp',
              '-qp 0',
              '-profile:v high',
              ...audioOptions()
            );
            break;
          case 'high':
            {
              const highTargetVideo = Number.isFinite(targetVideoBitrateKbps)
                ? targetVideoBitrateKbps
                : Math.round(14000 * resolvedTuning.qualityBitrateScale);
              const highMaxRate = Number.isFinite(sizeCapVideoBitrateKbps)
                ? Math.round(highTargetVideo)
                : Math.round(highTargetVideo * 1.4);
              const highBufSize = Math.max(highMaxRate * 2, 6000);
              const highCq = clampNumber(20 + resolvedTuning.cqDelta, 14, 34);
              const highBframes = resolvedTuning.highBframes;
              const highLookahead = resolvedTuning.highLookahead;

            nvencQualityOptions.push(
              '-c:v h264_nvenc',
              `-preset ${resolvedTuning.nvencPreset}`,
              '-rc:v vbr',
              `-cq:v ${highCq}`,
              `-b:v ${highTargetVideo}k`,
              `-maxrate:v ${highMaxRate}k`,
              `-bufsize:v ${highBufSize}k`,
              '-profile:v high',
              `-rc-lookahead ${highLookahead}`,
              `-bf ${highBframes}`,
              ...audioOptions()
            );
            }
            break;
          default: // discord
            nvencQualityOptions.push(
              '-c:v h264_nvenc',
              `-preset ${resolvedTuning.nvencPreset}`,
              '-rc:v cbr',
              '-tune ll',
              `-b:v ${targetVideoBitrateKbps}k`,
              `-maxrate:v ${targetVideoBitrateKbps}k`,
              `-bufsize:v ${Math.max(targetVideoBitrateKbps * 2, 1200)}k`,
              '-profile:v high',
              `-rc-lookahead ${resolvedTuning.discordLookahead}`,
              `-bf ${resolvedTuning.discordBframes}`,
              ...audioOptions()
            );
        }

        if (!isCudaDecodeMode) {
          nvencQualityOptions.push('-pix_fmt yuv420p');
        }
        // same rate control on av1_nvenc, only ada and newer cards have it
        command.outputOptions(view?.codec === 'av1'
          ? nvencQualityOptions.map((o) => o === '-c:v h264_nvenc' ? '-c:v av1_nvenc' : o === '-profile:v high' ? '-profile:v main' : o)
          : nvencQualityOptions);

        command.outputOptions([
          '-progress pipe:1',
          '-stats_period 0.1'
        ])
          .on('start', (commandLine) => {
            logger.info(`Spawned FFmpeg (${decodeMode} decode) with command: ${commandLine}`);
          })
          .on('progress', handleProgressEvent)
          .on('stderr', (stderrLine) => {
            const frameMatch = stderrLine.match(/frame=\s*(\d+)/);
            if (frameMatch) {
              processedFrames = parseInt(frameMatch[1]);
              maybeReportProgress((processedFrames / totalFrames) * 100);
            }
          })
          .on('error', (err, stdout, stderr) => {
            logger.warn(`[ffmpeg] NVENC export attempt failed (decode=${decodeMode}): ${err.message}`);
            const stderrText = String(stderr || '').trim();
            const firstStderrLine = stderrText.split(/\r?\n/).find((line) => line.trim().length > 0) || '';
            const conciseError = [err?.message, firstStderrLine]
              .filter(Boolean)
              .join(' | ')
              .slice(0, 400);
            decodeErrors[decodeMode] = conciseError || 'unknown decode failure';
            if (preferredDecodeModeByCodec.get(codecPreferenceKey) === decodeMode) {
              preferredDecodeModeByCodec.delete(codecPreferenceKey);
            }

            if (decodeModeIndex + 1 < decodeModes.length) {
              const nextDecodeMode = decodeModes[decodeModeIndex + 1];
              logger.warn(`[ffmpeg] Retrying NVENC export with decode mode: ${nextDecodeMode}`);
              runNvencAttempt(decodeModeIndex + 1);
              return;
            }

            logger.warn('Hardware encoding failed, falling back to software encoding');
            logger.error('Error:', err.message);
            logger.error('stdout:', stdout);
            logger.error('stderr:', stderr);

            // a card without av1_nvenc still has working h264 nvenc
            if (view?.codec !== 'av1') {
              nvencStatusCache = {
                available: false,
                mode: 'software',
                reason: err.message || 'Hardware encoding failed during export.',
                checkedAt: Date.now()
              };
            }

            usingFallback = true;
            notifyFallback();
            reportDecodeCascade('software');
            runSoftwareEncode();
          })
          .on('end', () => {
            if (decodeMode !== 'none') {
              preferredDecodeModeByCodec.set(codecPreferenceKey, decodeMode);
            }
            reportDecodeCascade(decodeMode);
            reportProgress(100);
            resolve({
              usingFallback,
              pipeline: getPipelineInfo()
            });
          })
          .save(outputPath);
      };

      reportProgress(0);
      runNvencAttempt(0);
    });
  });
}

async function exportVideo(clipName, start, end, volume, speed, savePath, getSettings, progressCallbacks = null, extraOptions = {}) {
  const audioMix = extraOptions && Array.isArray(extraOptions.audioMix) ? extraOptions.audioMix : null;
  const settings = await getSettings();
  const inputPath = path.join(settings.clipLocation, clipName);
  const outputPath = savePath || path.join(os.tmpdir(), `exported_${Date.now()}_${path.basename(clipName)}`);

  const layers = await loadExportLayers(clipName, getSettings);

  try {
    const onProgress = typeof progressCallbacks?.onProgress === 'function'
      ? progressCallbacks.onProgress
      : null;
    const onFallback = typeof progressCallbacks?.onFallback === 'function'
      ? progressCallbacks.onFallback
      : null;
    const onDecodeFallback = typeof progressCallbacks?.onDecodeFallback === 'function'
      ? progressCallbacks.onDecodeFallback
      : null;
    const quality = settings.exportQuality || 'discord';

    const exportStartedAt = Date.now();
    const exportResult = await exportVideoWithFallback({
      inputPath,
      outputPath,
      start,
      end,
      volume,
      speed,
      quality,
      exportSettings: settings,
      layers,
      audioMix,
      onProgress,
      onFallback,
      onDecodeFallback,
      // audio copy incompatible with a custom mix, must re-encode when filter_complex builds [aout]
      allowAudioCopy: !savePath && quality !== 'discord' && !audioMix,
      emitGlobalProgress: !onProgress
    });
    const usingFallback = Boolean(exportResult?.usingFallback);
    const pipeline = exportResult?.pipeline || {};
    const elapsedSeconds = ((Date.now() - exportStartedAt) / 1000).toFixed(2);
    logger.info(`[ffmpeg] Video export finished in ${elapsedSeconds}s using ${usingFallback ? 'libx264' : 'h264_nvenc'}`);

    if (!savePath) {
      await copyFileToClipboard(outputPath);
    }

    logActivity('export', {
      clipName,
      format: 'video',
      destination: savePath ? 'file' : 'clipboard',
      start,
      end,
      volume,
      speed
    });

    const benchmark = await buildExportBenchmark({
      mode: 'video',
      destination: savePath ? 'file' : 'clipboard',
      outputPath,
      startedAtMs: exportStartedAt,
      start,
      end,
      speed,
      volume,
      quality: pipeline.resolvedQuality || quality,
      requestedQuality: pipeline.requestedQuality || quality,
      exportPreset: pipeline.exportPreset,
      exportSizeGoal: pipeline.exportSizeGoal,
      exportQualityBias: pipeline.exportQualityBias,
      exportSpeedBias: pipeline.exportSpeedBias,
      encoder: usingFallback ? 'libx264' : 'h264_nvenc',
      sourceWidth: pipeline.sourceWidth,
      sourceHeight: pipeline.sourceHeight,
      sourceFps: pipeline.sourceFps,
      outputFps: pipeline.outputFps,
      hwDecodeEnabled: pipeline.hwDecodeEnabled,
      hwDecodeMode: pipeline.hwDecodeMode,
      sourceCodec: pipeline.sourceCodec,
      sourcePixelFormat: pipeline.sourcePixelFormat,
      requestedCudaDecoder: pipeline.requestedCudaDecoder,
      decodeAttempts: pipeline.decodeAttempts,
      decodeErrors: pipeline.decodeErrors,
      targetSizeBytes: pipeline.targetSizeBytes,
      nominalVideoBitrateKbps: pipeline.nominalVideoBitrateKbps,
      sizeCapVideoBitrateKbps: pipeline.sizeCapVideoBitrateKbps,
      targetVideoBitrateKbps: pipeline.targetVideoBitrateKbps,
      targetAudioBitrateKbps: pipeline.targetAudioBitrateKbps,
      videoFilters: pipeline.videoFilters,
      audioFilters: pipeline.audioFilters
    });
    logger.info('[ffmpeg] Export benchmark:', benchmark);
    reportExportBenchmark(benchmark);

    return {
      success: true,
      path: outputPath,
      encoder: usingFallback ? 'libx264' : 'h264_nvenc',
      benchmark
    };
  } catch (error) {
    logger.error('Error exporting video:', error);
    return { success: false, error: error.message };
  }
}

async function exportTrimmedVideo(clipName, start, end, volume, speed, getSettings, progressCallbacks = null, extraOptions = {}) {
  const audioMix = extraOptions && Array.isArray(extraOptions.audioMix) ? extraOptions.audioMix : null;
  const settings = await getSettings();
  const inputPath = path.join(settings.clipLocation, clipName);
  const outputPath = path.join(os.tmpdir(), `trimmed_${Date.now()}_${path.basename(clipName)}`);

  const layers = await loadExportLayers(clipName, getSettings);

  try {
    const onProgress = typeof progressCallbacks?.onProgress === 'function'
      ? progressCallbacks.onProgress
      : null;
    const onFallback = typeof progressCallbacks?.onFallback === 'function'
      ? progressCallbacks.onFallback
      : null;
    const onDecodeFallback = typeof progressCallbacks?.onDecodeFallback === 'function'
      ? progressCallbacks.onDecodeFallback
      : null;
    const quality = settings.exportQuality || 'discord';

    const exportStartedAt = Date.now();
    const exportResult = await exportVideoWithFallback({
      inputPath,
      outputPath,
      start,
      end,
      volume,
      speed,
      quality,
      exportSettings: settings,
      layers,
      audioMix,
      onProgress,
      onFallback,
      onDecodeFallback,
      allowAudioCopy: quality !== 'discord' && !audioMix,
      emitGlobalProgress: !onProgress
    });
    const usingFallback = Boolean(exportResult?.usingFallback);
    const pipeline = exportResult?.pipeline || {};
    const elapsedSeconds = ((Date.now() - exportStartedAt) / 1000).toFixed(2);
    logger.info(`[ffmpeg] Trimmed export finished in ${elapsedSeconds}s using ${usingFallback ? 'libx264' : 'h264_nvenc'}`);

    await copyFileToClipboard(outputPath);

    logActivity('export', {
      clipName,
      format: 'video',
      destination: 'trimmed_clipboard',
      start,
      end,
      volume,
      speed
    });

    const benchmark = await buildExportBenchmark({
      mode: 'video',
      destination: 'trimmed_clipboard',
      outputPath,
      startedAtMs: exportStartedAt,
      start,
      end,
      speed,
      volume,
      quality: pipeline.resolvedQuality || quality,
      requestedQuality: pipeline.requestedQuality || quality,
      exportPreset: pipeline.exportPreset,
      exportSizeGoal: pipeline.exportSizeGoal,
      exportQualityBias: pipeline.exportQualityBias,
      exportSpeedBias: pipeline.exportSpeedBias,
      encoder: usingFallback ? 'libx264' : 'h264_nvenc',
      sourceWidth: pipeline.sourceWidth,
      sourceHeight: pipeline.sourceHeight,
      sourceFps: pipeline.sourceFps,
      outputFps: pipeline.outputFps,
      hwDecodeEnabled: pipeline.hwDecodeEnabled,
      hwDecodeMode: pipeline.hwDecodeMode,
      sourceCodec: pipeline.sourceCodec,
      sourcePixelFormat: pipeline.sourcePixelFormat,
      requestedCudaDecoder: pipeline.requestedCudaDecoder,
      decodeAttempts: pipeline.decodeAttempts,
      decodeErrors: pipeline.decodeErrors,
      targetSizeBytes: pipeline.targetSizeBytes,
      nominalVideoBitrateKbps: pipeline.nominalVideoBitrateKbps,
      sizeCapVideoBitrateKbps: pipeline.sizeCapVideoBitrateKbps,
      targetVideoBitrateKbps: pipeline.targetVideoBitrateKbps,
      targetAudioBitrateKbps: pipeline.targetAudioBitrateKbps,
      videoFilters: pipeline.videoFilters,
      audioFilters: pipeline.audioFilters
    });
    logger.info('[ffmpeg] Export benchmark:', benchmark);
    reportExportBenchmark(benchmark);

    return {
      success: true,
      path: outputPath,
      encoder: usingFallback ? 'libx264' : 'h264_nvenc',
      benchmark
    };
  } catch (error) {
    logger.error('Error exporting trimmed video:', error);
    return { success: false, error: error.message };
  }
}

/** the export view's copy and export. opts.view carries the shape, look, quality and ending
 * (main/export-view.js), destination 'clipboard' or 'file'. a file goes into the export folder
 * under the clip's title, never over an existing one */
async function exportClip(opts, getSettings, progressCallbacks = null) {
  const view = exportView.normalizeView(opts?.view);
  if (!view || typeof opts.clipName !== 'string' || !opts.clipName) {
    return { success: false, error: 'Nothing to export.' };
  }
  const settings = await getSettings();
  const clipName = opts.clipName;
  const inputPath = path.join(settings.clipLocation, clipName);
  const toFile = opts.destination === 'file';
  const ext = view.gif ? 'gif' : 'mp4';
  const name = view.title || path.parse(clipName).name;
  const { start, end, volume, speed } = opts;
  const startedAt = Date.now();

  try {
    // the clipboard copy keeps the title as its file name, that is what discord shows
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'setsu-export-'));
    const outputPath = toFile
      ? await exportView.freePath(exportView.exportFolder(settings.exportView?.folder), name, ext)
      : path.join(work, `${exportView.safeName(name)}.${ext}`);
    const cardFiles = await exportView.writeCard(view, work);
    const layers = await loadExportLayers(clipName, getSettings);

    const result = await exportVideoWithFallback({
      inputPath,
      outputPath,
      start,
      end,
      volume,
      speed,
      quality: view.discord ? 'discord' : 'high',
      exportSettings: { ...settings, exportPreset: exportView.presetFor(view) },
      layers,
      audioMix: Array.isArray(opts.audioMix) ? opts.audioMix : null,
      view: { ...view, cardFiles },
      onProgress: typeof progressCallbacks?.onProgress === 'function' ? progressCallbacks.onProgress : null,
      onFallback: typeof progressCallbacks?.onFallback === 'function' ? progressCallbacks.onFallback : null,
      onDecodeFallback: typeof progressCallbacks?.onDecodeFallback === 'function' ? progressCallbacks.onDecodeFallback : null,
      allowAudioCopy: false,
      emitGlobalProgress: typeof progressCallbacks?.onProgress !== 'function'
    });
    const usingFallback = Boolean(result?.usingFallback);
    const pipeline = result?.pipeline || {};
    const encoder = view.gif
      ? 'gif'
      : view.codec === 'av1'
        ? (usingFallback ? 'libsvtav1' : 'av1_nvenc')
        : (usingFallback ? 'libx264' : 'h264_nvenc');
    logger.info(`[ffmpeg] view export (${view.look} ${view.outW}x${view.outH} ${ext}${view.ending ? ' +ending' : ''}) finished in ${((Date.now() - startedAt) / 1000).toFixed(2)}s using ${encoder}`);

    if (!toFile) await copyFileToClipboard(outputPath);

    const destination = toFile ? 'file' : 'clipboard';
    logActivity('export', { clipName, format: view.gif ? 'gif' : 'video', destination, start, end, volume, speed });

    const benchmark = await buildExportBenchmark({
      mode: 'video',
      destination,
      outputPath,
      startedAtMs: startedAt,
      start,
      end,
      speed,
      volume,
      quality: pipeline.resolvedQuality,
      requestedQuality: pipeline.requestedQuality,
      exportPreset: pipeline.exportPreset,
      exportSizeGoal: pipeline.exportSizeGoal,
      exportQualityBias: pipeline.exportQualityBias,
      exportSpeedBias: pipeline.exportSpeedBias,
      encoder,
      sourceWidth: pipeline.sourceWidth,
      sourceHeight: pipeline.sourceHeight,
      sourceFps: pipeline.sourceFps,
      outputFps: pipeline.outputFps,
      sourceCodec: pipeline.sourceCodec,
      sourcePixelFormat: pipeline.sourcePixelFormat,
      targetSizeBytes: pipeline.targetSizeBytes,
      nominalVideoBitrateKbps: pipeline.nominalVideoBitrateKbps,
      sizeCapVideoBitrateKbps: pipeline.sizeCapVideoBitrateKbps,
      targetVideoBitrateKbps: pipeline.targetVideoBitrateKbps,
      targetAudioBitrateKbps: pipeline.targetAudioBitrateKbps,
      videoFilters: pipeline.videoFilters,
      audioFilters: pipeline.audioFilters
    });
    reportExportBenchmark(benchmark);

    let size = null;
    try {
      size = (await fs.stat(outputPath)).size;
    } catch {}
    return { success: true, path: outputPath, encoder, size, benchmark };
  } catch (error) {
    logger.error('Error in view export:', error);
    return { success: false, error: error.message };
  }
}

/** unlike exportVideo/exportTrimmedVideo, this has no clipboard side effect. extraOptions.outputPath
 * and .destination are for the grid's drag out (main/drag-export.js) */
async function exportTrimmedVideoForShare(clipName, start, end, volume, speed, getSettings, onProgress = null, extraOptions = {}) {
  const audioMix = extraOptions && Array.isArray(extraOptions.audioMix) ? extraOptions.audioMix : null;
  const destination = extraOptions?.destination || 'share_upload';
  const settings = await getSettings();
  const inputPath = path.join(settings.clipLocation, clipName);
  const outputPath = extraOptions?.outputPath || path.join(os.tmpdir(), `shared_${Date.now()}_${path.parse(clipName).name}.mp4`);

  const layers = await loadExportLayers(clipName, getSettings);

  try {
    const quality = settings.exportQuality || 'discord';
    const exportStartedAt = Date.now();
    const exportResult = await exportVideoWithFallback({
      inputPath,
      outputPath,
      start,
      end,
      volume,
      speed,
      quality,
      exportSettings: settings,
      layers,
      audioMix,
      onProgress,
      // audio copy incompatible with a custom mix, re-encode when filter_complex builds [aout]
      allowAudioCopy: quality !== 'discord' && !audioMix,
      emitGlobalProgress: false
    });
    const usingFallback = Boolean(exportResult?.usingFallback);
    const pipeline = exportResult?.pipeline || {};
    const elapsedSeconds = ((Date.now() - exportStartedAt) / 1000).toFixed(2);
    logger.info(`[ffmpeg] ${destination} export finished in ${elapsedSeconds}s using ${usingFallback ? 'libx264' : 'h264_nvenc'}`);

    logActivity('export', {
      clipName,
      format: 'video',
      destination,
      start,
      end,
      volume,
      speed
    });

    const benchmark = await buildExportBenchmark({
      mode: 'video',
      destination,
      outputPath,
      startedAtMs: exportStartedAt,
      start,
      end,
      speed,
      volume,
      quality: pipeline.resolvedQuality || quality,
      requestedQuality: pipeline.requestedQuality || quality,
      exportPreset: pipeline.exportPreset,
      exportSizeGoal: pipeline.exportSizeGoal,
      exportQualityBias: pipeline.exportQualityBias,
      exportSpeedBias: pipeline.exportSpeedBias,
      encoder: usingFallback ? 'libx264' : 'h264_nvenc',
      sourceWidth: pipeline.sourceWidth,
      sourceHeight: pipeline.sourceHeight,
      sourceFps: pipeline.sourceFps,
      outputFps: pipeline.outputFps,
      hwDecodeEnabled: pipeline.hwDecodeEnabled,
      hwDecodeMode: pipeline.hwDecodeMode,
      sourceCodec: pipeline.sourceCodec,
      sourcePixelFormat: pipeline.sourcePixelFormat,
      requestedCudaDecoder: pipeline.requestedCudaDecoder,
      decodeAttempts: pipeline.decodeAttempts,
      decodeErrors: pipeline.decodeErrors,
      targetSizeBytes: pipeline.targetSizeBytes,
      nominalVideoBitrateKbps: pipeline.nominalVideoBitrateKbps,
      sizeCapVideoBitrateKbps: pipeline.sizeCapVideoBitrateKbps,
      targetVideoBitrateKbps: pipeline.targetVideoBitrateKbps,
      targetAudioBitrateKbps: pipeline.targetAudioBitrateKbps,
      videoFilters: pipeline.videoFilters,
      audioFilters: pipeline.audioFilters
    });
    logger.info('[ffmpeg] Export benchmark:', benchmark);
    reportExportBenchmark(benchmark);

    return {
      success: true,
      path: outputPath,
      encoder: usingFallback ? 'libx264' : 'h264_nvenc',
      benchmark
    };
  } catch (error) {
    logger.error('Error exporting trimmed video for sharing:', error);
    return { success: false, error: error.message };
  }
}

async function exportAudio(clipName, start, end, volume, speed, savePath, getSettings, extraOptions = {}) {
  const settings = await getSettings();
  const inputPath = path.join(settings.clipLocation, clipName);
  const outputPath = savePath || path.join(os.tmpdir(), `audio_${Date.now()}_${path.parse(clipName).name}.mp3`);
  const duration = Math.max(0.01, Number(end) - Number(start));
  const speedValue = Number(speed);
  const volumeValue = Number(volume);
  const effectiveSpeed = Number.isFinite(speedValue) && speedValue > 0 ? speedValue : 1;
  const effectiveVolume = Number.isFinite(volumeValue) ? volumeValue : 1;
  const hasSpeedChange = Math.abs(effectiveSpeed - 1) > 0.001;
  const hasVolumeChange = Math.abs(effectiveVolume - 1) > 0.001;

  let audioMix = extraOptions && Array.isArray(extraOptions.audioMix) ? extraOptions.audioMix : null;
  const layers = await loadExportLayers(clipName, getSettings);
  const exportStart = Number(start) || 0;
  const timeMap = buildTimeMap(layers, exportStart, duration, effectiveSpeed, settings.speedPitch);
  const sounds = planSounds(layers, exportStart, duration, timeMap);
  const audioMixSilent = Array.isArray(audioMix) && audioMix.length === 0 && sounds.length === 0;
  // speed layers and sounds need the graph; a single-track clip gets a mix of its one stream
  if (!audioMix && (timeMap.segmented || sounds.length > 0)) {
    try {
      const probe = await ffprobeAsync(inputPath);
      const first = (probe.streams || []).find((st) => st.codec_type === 'audio');
      if (first) audioMix = [{ streamIndex: first.index, ordinal: 0, volume: 1 }];
      else if (sounds.length > 0) audioMix = [];
    } catch (error) {
      logger.warn(`[ffmpeg] audio export probe failed, speed layers and sounds skipped: ${error.message}`);
    }
  }
  const audioFilterComplex = Array.isArray(audioMix) && (audioMix.length > 0 || sounds.length > 0)
    ? buildAudioMixFilterComplex({
        audioMix,
        effectiveVolume,
        hasBaseVolumeChange: hasVolumeChange,
        effectiveSpeed,
        hasSpeedChange,
        layers,
        start: exportStart,
        duration,
        tmap: timeMap,
        sounds,
        soundInput: 1,
        outDur: timeMap.outDur
      })
    : null;

  const exportStartedAt = Date.now();
  try {
    await new Promise((resolve, reject) => {
      const command = ffmpeg(inputPath)
        .seekInput(start)
        // the speed retime changes the length, -t is output time
        .setDuration(audioFilterComplex ? timeMap.outDur : duration / effectiveSpeed)
        .output(outputPath);
      if (audioFilterComplex) for (const sound of sounds) command.input(sound.path);

      if (audioMixSilent) {
        // refuse empty/silent mp3 export, caller probably hid/muted every track by mistake
        reject(new Error('All audio tracks are hidden or muted — nothing to export.'));
        return;
      }

      command.audioCodec('libmp3lame');

      if (audioFilterComplex) {
        command.outputOptions([
          '-filter_complex', audioFilterComplex,
          '-map', '[aout]'
        ]);
      } else {
        const audioFilters = [];
        if (hasVolumeChange) {
          audioFilters.push(`volume=${effectiveVolume}`);
        }
        audioFilters.push(...volumeLayerFilters(layers, exportStart, duration, (t) => t === 'all' || t === 0));
        if (hasSpeedChange) {
          audioFilters.push(...speedAudio(effectiveSpeed, timeMap.clipPitch));
        }
        if (audioFilters.length > 0) {
          command.audioFilters(audioFilters);
        }
      }

      command
        .on('end', resolve)
        .on('error', reject)
        .run();
    });

    if (!savePath) {
      await copyFileToClipboard(outputPath);
    }

    logActivity('export', {
      clipName,
      format: 'audio',
      destination: savePath ? 'file' : 'clipboard',
      start,
      end,
      volume,
      speed
    });

    const benchmark = await buildExportBenchmark({
      mode: 'audio',
      destination: savePath ? 'file' : 'clipboard',
      outputPath,
      startedAtMs: exportStartedAt,
      start,
      end,
      speed,
      volume,
      quality: 'audio_mp3',
      encoder: 'libmp3lame'
    });
    logger.info('[ffmpeg] Export benchmark:', benchmark);
    reportExportBenchmark(benchmark);

    return {
      success: true,
      path: outputPath,
      encoder: 'libmp3lame',
      benchmark
    };
  } catch (error) {
    logger.error('Error exporting audio:', error);
    telemetry.event('export_failed', {
      kind: telemetry.KIND.ERROR,
      severity: telemetry.SEVERITY.ERROR,
      context: {
        stage: 'audio',
        encoder: 'libmp3lame',
        exit_code: parseFfmpegExitCode(error),
        ms: Date.now() - exportStartedAt,
        duration_s: Math.round(duration)
      }
    });
    return { success: false, error: error.message };
  }
}

// clipboard helpers
async function copyFileToClipboard(filePath) {
  await fileClipboard.copyFiles([filePath]);
  await verifyClipboardWrite(filePath);
}

// progress events
function emitProgress(percent) {
  BrowserWindow.getAllWindows().forEach((window) => {
    window.webContents.send('export-progress', percent);
  });
}

function emitFallbackNotice() {
  BrowserWindow.getAllWindows().forEach((window) => {
    window.webContents.send('show-fallback-notice');
  });
}

function emitDecodeFallbackNotice(payload = {}) {
  BrowserWindow.getAllWindows().forEach((window) => {
    window.webContents.send('show-decode-fallback-notice', payload);
  });
}

// screenshots
/**
 * @param {string} videoPath
 * @param {number} timestamp
 * @param {string} outputPath
 * @returns {Promise<void>}
 */
function generateScreenshot(videoPath, timestamp, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .screenshots({
        timestamps: [timestamp],
        filename: path.basename(outputPath),
        folder: path.dirname(outputPath),
        size: '640x360'
      })
      .on('end', resolve)
      .on('error', reject);
  });
}

// ipc wiring
function setupProgressListeners() {
  ipcMain.on('ffmpeg-fallback', () => {
    emitFallbackNotice();
  });

  ipcMain.on('ffmpeg-progress', (percent) => {
    emitProgress(percent);
  });
}

// metadata helpers
// for frame stepping; null when unknown instead of parseFrameRate's 30 guess. avg first since
// r_frame_rate on a vfr recording can be a timebase like 1000/1
function probeVideoFps(streams) {
  const video = Array.isArray(streams) ? streams.find((s) => s && s.codec_type === 'video') : null;
  for (const value of [video?.avg_frame_rate, video?.r_frame_rate]) {
    const [num, den] = String(value || '').split('/').map(Number);
    const fps = den ? num / den : num;
    if (Number.isFinite(fps) && fps >= 1 && fps <= 480) return fps;
  }
  return null;
}

function buildAudioTracksFromStreams(streams) {
  if (!Array.isArray(streams)) return [];
  const audio = streams.filter((s) => s && s.codec_type === 'audio');
  return audio.map((s, ordinal) => {
    const tags = s.tags || {};
    const rawTitle = typeof tags.title === 'string' ? tags.title.trim() : '';
    const rawHandler = typeof tags.handler_name === 'string' ? tags.handler_name.trim() : '';
    const handlerIsGeneric = !rawHandler || /^sound\s*handler$/i.test(rawHandler);
    const resolvedName = rawTitle || (handlerIsGeneric ? '' : rawHandler) || `Track ${ordinal + 1}`;
    // nonzero start_time means an mp4 edit-list (elst); stream-copy preserves it and
    // breaks Chrome <audio> seeking, so re-encode instead. start_time==0 copies fine.
    const startTime = Number(s.start_time);
    const needsReencode = Number.isFinite(startTime) && Math.abs(startTime) > 0.0005;
    return {
      streamIndex: Number.isFinite(s.index) ? s.index : ordinal,
      ordinal,
      codec: s.codec_name || null,
      channels: Number.isFinite(s.channels) ? s.channels : null,
      sampleRate: Number.isFinite(Number(s.sample_rate)) ? Number(s.sample_rate) : null,
      language: tags.language || null,
      name: resolvedName,
      isDefault: !!(s.disposition && s.disposition.default),
      startTime: Number.isFinite(startTime) ? startTime : 0,
      needsReencode
    };
  });
}

/** the old probe for whatever probeMp4 declines: one ffprobe, fluent as the last resort */
async function ffprobeClipInfo(clipName, clipPath) {
  let info;
  let probeStdout = '';
  try {
    // one direct ffprobe replaces the old two-spawn path (fluent probe + separate
    // tag probe), saving ~120ms process cost per cold clip
    const { stdout } = await execFileAsync(ffprobePath, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      clipPath
    ]);
    probeStdout = stdout || '';
    const parsed = JSON.parse(probeStdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    info = {
      format: {
        filename: clipPath,
        duration: Number(parsed.format && parsed.format.duration) || 0
      },
      streams,
      audioTracks: buildAudioTracksFromStreams(streams),
      fps: probeVideoFps(streams)
    };
  } catch (directErr) {
    // fluent probe's tags are sometimes filtered, but a generic name beats failing the open
    logger.warn(`[ffmpeg] direct ffprobe failed for ${clipName}, falling back to fluent probe: ${directErr?.error?.message || directErr.message || directErr}`);
    // second probe spawn on the open path; malformed JSON looks identical to a failed spawn
    telemetry.event('clip_probe_fallback', {
      kind: telemetry.KIND.DEGRADED,
      severity: telemetry.SEVERITY.INFO,
      context: {
        ...execErrorCodes(directErr),
        stdout_bytes: Buffer.byteLength(probeStdout || directErr?.stdout || '', 'utf8')
      },
      coalesceMs: PROBE_FALLBACK_COALESCE_MS
    });
    info = await new Promise((resolve, reject) => {
      ffmpeg.ffprobe(clipPath, (err, res) => (err ? reject(err) : resolve(res)));
    });
    info.audioTracks = buildAudioTracksFromStreams(info.streams);
    info.fps = probeVideoFps(info.streams);
  }
  logger.info(`[ffmpeg] ffprobe successful for ${clipName} - duration: ${info.format.duration}, audioTracks: ${info.audioTracks.length} (${info.audioTracks.map((t) => t.name).join(' | ')})`);
  return info;
}

/** getClipInfo from the moov box, null when mp4.probe declines the file */
async function probeMp4(clipPath) {
  if (!['.mp4', '.m4v', '.mov'].includes(path.extname(clipPath).toLowerCase())) return null;
  let probed = null;
  try {
    probed = await mp4.probe(clipPath);
  } catch (_) {
    return null;
  }
  if (!probed) return null;
  return {
    format: { filename: clipPath, duration: probed.duration },
    streams: probed.streams,
    audioTracks: buildAudioTracksFromStreams(probed.streams),
    fps: probeVideoFps(probed.streams)
  };
}

// bump when audioTracks parsing changes so cached entries recompute.
// v3 added per-track startTime + needsReencode (elst detection)
const AUDIO_TRACKS_CACHE_VERSION = 3;

// opening a clip fires get-clip-info more than once (player + audio-track
// extraction); share one promise for calls within the TTL instead of re-probing
const clipInfoMemo = new Map();
const CLIP_INFO_MEMO_TTL_MS = 2000;

/**
 * @param {string} clipName
 * @param {Function} getSettings
 * @param {Object} thumbnailsModule
 * @returns {Promise<Object>} format.duration + audioTracks, TTL-memoized
 */
function getClipInfo(clipName, getSettings, thumbnailsModule) {
  const now = Date.now();
  const hit = clipInfoMemo.get(clipName);
  if (hit && now - hit.ts < CLIP_INFO_MEMO_TTL_MS) return hit.promise;

  const promise = getClipInfoUncached(clipName, getSettings, thumbnailsModule);
  clipInfoMemo.set(clipName, { promise, ts: now });
  promise.catch(() => {
    // evict only if this rejection still owns the slot, else a slow failure
    // could delete a newer entry that replaced it
    if (clipInfoMemo.get(clipName)?.promise === promise) clipInfoMemo.delete(clipName);
  });
  // opportunistic sweep so the map doesn't grow with every opened clip
  if (clipInfoMemo.size > 64) {
    for (const [key, entry] of clipInfoMemo) {
      if (now - entry.ts >= CLIP_INFO_MEMO_TTL_MS) clipInfoMemo.delete(key);
    }
  }
  return promise;
}

async function getClipInfoUncached(clipName, getSettings, thumbnailsModule) {
  logger.info(`[ffmpeg] get-clip-info requested for: ${clipName}`);
  const settings = await getSettings();
  const clipPath = path.join(settings.clipLocation, clipName);
  const thumbnailPath = thumbnailsModule.generateThumbnailPath(clipPath);

  try {
    try {
      await fs.access(clipPath);
      logger.info(`[ffmpeg] Clip file exists: ${clipPath}`);
    } catch (accessError) {
      logger.error(`[ffmpeg] Clip file does not exist: ${clipPath}`, accessError);
      telemetry.event('clip_open_failed', {
        kind: telemetry.KIND.ERROR,
        severity: telemetry.SEVERITY.ERROR,
        context: { errno: accessError?.code }
      });
      // code survives to get-clip-open-state, which tells the grid to drop the clip
      throw Object.assign(new Error(`Clip file not found: ${clipName}`), { code: accessError?.code });
    }

    const metadata = await thumbnailsModule.getThumbnailMetadata(thumbnailPath);
    const cacheHasFreshAudio = metadata
      && metadata.duration
      && Array.isArray(metadata.audioTracks)
      && metadata.audioTracksVersion === AUDIO_TRACKS_CACHE_VERSION;

    if (cacheHasFreshAudio) {
      logger.info(`[ffmpeg] Using cached metadata for ${clipName} - duration: ${metadata.duration}, audioTracks: ${metadata.audioTracks.length}`);
      return {
        format: {
          filename: clipPath,
          duration: metadata.duration
        },
        audioTracks: metadata.audioTracks,
        // entries cached before fps was stored have none; the player falls back
        fps: metadata.fps || null
      };
    }

    let info = await probeMp4(clipPath);
    if (info) {
      logger.info(`[ffmpeg] read ${clipName} from its moov - duration: ${info.format.duration}, audioTracks: ${info.audioTracks.length} (${info.audioTracks.map((t) => t.name).join(' | ')})`);
    } else {
      logger.info(`[ffmpeg] No (complete) cached metadata, running ffprobe for: ${clipName}`);
      info = await ffprobeClipInfo(clipName, clipPath);
    }
    const existingMetadata = await thumbnailsModule.getThumbnailMetadata(thumbnailPath) || {};
    await thumbnailsModule.saveThumbnailMetadata(thumbnailPath, {
      ...existingMetadata,
      duration: info.format.duration,
      audioTracks: info.audioTracks,
      audioTracksVersion: AUDIO_TRACKS_CACHE_VERSION,
      fps: info.fps,
      timestamp: Date.now()
    });
    return info;
  } catch (error) {
    logger.error(`[ffmpeg] Error getting clip info for ${clipName}:`, error);
    throw error;
  }
}

/** extracts each audio track to its own .m4a, cached under
 * .clip_metadata/audio_tracks_v3/<safe-clipname>/track_<ordinal>.m4a
 * @returns {Promise<Array<{ordinal, streamIndex, path}>>} */
async function extractAudioTracks(clipName, getSettings, thumbnailsModule) {
  const settings = await getSettings();
  const clipPath = path.join(settings.clipLocation, clipName);

  const info = await getClipInfo(clipName, getSettings, thumbnailsModule);
  const tracks = Array.isArray(info?.audioTracks) ? info.audioTracks : [];
  if (tracks.length === 0) return [];

  const safeName = clipName.replace(/\//g, '--').replace(/\\/g, '--');
  // v3: branches per-track, stream-copy unless start_time != 0. v2 always
  // re-encoded; v1 always stream-copied and produced broken offset tracks.
  const outDir = freshClips.redirect(path.join(settings.clipLocation, '.clip_metadata', 'audio_tracks_v3', safeName));
  await fs.mkdir(outDir, { recursive: true });

  let sourceMtimeMs = 0;
  try {
    const sourceStat = await fs.stat(clipPath);
    sourceMtimeMs = sourceStat.mtimeMs;
  } catch (error) {
    logger.warn(`[ffmpeg] extractAudioTracks: could not stat source ${clipPath}: ${error.message}`);
    // mtime 0 makes every cached track compare as fresh forever, so a re-recorded
    // clip keeps serving the old audio
    telemetry.event('audio_cache_stale_forever', {
      kind: telemetry.KIND.SILENT_FAILURE,
      severity: telemetry.SEVERITY.WARNING,
      context: { errno: error?.code }
    });
  }

  const results = [];
  const missing = [];
  for (const track of tracks) {
    const outPath = path.join(outDir, `track_${track.ordinal}.m4a`);
    let needsExtract = true;
    try {
      const st = await fs.stat(outPath);
      if (st.size > 0 && st.mtimeMs >= sourceMtimeMs) {
        needsExtract = false;
      }
    } catch (_) {
      needsExtract = true;
    }
    results.push({ ordinal: track.ordinal, streamIndex: track.streamIndex, path: outPath });
    if (needsExtract) missing.push({ track, outPath });
  }

  if (missing.length === 0) {
    return results;
  }

  // one ffmpeg process per stream, not a single multi-output call: multi-output
  // shares the decode pass but serializes encoders, so per-process parallelism
  // wins once several long tracks dominate the encode phase. needsReencode
  // tracks get aresample to flatten the edit-list offset; others stream-copy.
  const reencodeCount = missing.filter(({ track }) => track.needsReencode).length;
  logger.info(`[ffmpeg] Extracting ${missing.length} audio track(s) for ${clipName} (${missing.length - reencodeCount} copy, ${reencodeCount} re-encode)`);

  const buildArgsForTrack = ({ track, outPath }) => {
    const baseArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-i', clipPath,
      '-map', `0:${track.streamIndex}`, '-vn'];
    if (track.needsReencode) {
      return [
        ...baseArgs,
        '-c:a', 'aac',
        '-b:a', '192k',
        '-af', 'aresample=async=1:first_pts=0',
        outPath
      ];
    }
    return [
      ...baseArgs,
      '-c:a', 'copy',
      outPath
    ];
  };

  await Promise.all(missing.map((entry) => execFileAsync(ffmpegPath, buildArgsForTrack(entry))))
    .catch((error) => {
      // rejection propagates to main.js, which turns it into []: player shows
      // zero audio tracks with no error surfaced anywhere
      telemetry.event('audio_track_extract_failed', {
        kind: telemetry.KIND.SILENT_FAILURE,
        severity: telemetry.SEVERITY.ERROR,
        context: {
          expected_tracks: tracks.length,
          ...execErrorCodes(error)
        }
      });
      throw error;
    });

  return results;
}

/** clears thumbnail/meta + audio-track extraction dirs; does not touch user data
 * (trim/speed/volume/tags/trackstate persist by design). right-click "Reset cache". */
async function resetClipCache(clipName, getSettings, thumbnailsModule) {
  // drop the in-memory memo too, else a TTL hit would resurrect the deleted .meta
  clipInfoMemo.delete(clipName);
  const settings = await getSettings();
  const clipPath = path.join(settings.clipLocation, clipName);
  const thumbnailPath = thumbnailsModule.generateThumbnailPath(clipPath);
  const removed = [];

  const rmFile = async (p) => {
    try {
      await fs.unlink(p);
      removed.push(p);
    } catch (err) {
      if (err && err.code !== 'ENOENT') logger.warn(`[reset-cache] unlink ${p}: ${err.message}`);
    }
  };
  const rmDir = async (p) => {
    try {
      await fs.rm(p, { recursive: true, force: true });
      removed.push(p);
    } catch (err) {
      if (err && err.code !== 'ENOENT') logger.warn(`[reset-cache] rm ${p}: ${err.message}`);
    }
  };

  await rmFile(thumbnailPath);
  await rmFile(thumbnailPath + '.meta');

  const safeName = clipName.replace(/\//g, '--').replace(/\\/g, '--');
  const audioTrackDirs = ['audio_tracks', 'audio_tracks_v2', 'audio_tracks_v3'];
  await Promise.all(audioTrackDirs.map((d) =>
    rmDir(freshClips.redirect(path.join(settings.clipLocation, '.clip_metadata', d, safeName)))
  ));

  logger.info(`[reset-cache] ${clipName}: removed ${removed.length} path(s)`);
  return { removed };
}

module.exports = {
  initFFmpeg,
  getFFmpegVersion,
  getNvencStatus,
  getAudioEncoder,
  getExportAccelerationStatus,
  ffprobeAsync,
  exportVideo,
  exportTrimmedVideo,
  exportTrimmedVideoForShare,
  exportClip,
  exportAudio,
  exportVideoWithFallback,
  generateScreenshot,
  setupProgressListeners,
  getClipInfo,
  extractAudioTracks,
  resetClipCache,
  ffmpeg // re-exported for thumbnail generation
};
