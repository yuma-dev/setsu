/**
 * Video playback: controls, trim, fullscreen, ambient glow, frame stepping
 * volume ranges, clip preview.
 */

const { ipcRenderer } = require('electron');
const path = require('path');
const logger = require('./logger');
const state = require('./state');
const { AudioTracksManager, SingleTrackMixer } = require('./audio-tracks-manager');
const audioScrub = require('./audio-scrub');
const frameEngine = require('./frame-engine');
const mseAudio = require('./mse-audio');

// active multi-track manager, if any
let activeAudioTracksManager = null;
// single-track clips get the mixer popover too, a one-row view over the master volume
let singleTrackMixer = null;
const mixerActive = () => !!(activeAudioTracksManager || singleTrackMixer);
// bumped on every openClip/closePlayer; async multi-track init checks this
// to bail if a newer open or close has superseded it
let clipOpenGeneration = 0;

let elements = {
  videoPlayer: null,
  clipTitle: null,
  progressBarContainer: null,
  progressBar: null,
  trimStart: null,
  trimEnd: null,
  playhead: null,
  loadingOverlay: null,
  playerOverlay: null,
  videoClickTarget: null,
  ambientGlowCanvas: null,
  fullscreenPlayer: null,
  videoControls: null,
  volumeButton: null,
  volumeSlider: null,
  volumeContainer: null,
  audioTracksPanel: null,
  speedButton: null,
  speedSlider: null,
  speedContainer: null,
  speedText: null,
  currentTimeDisplay: null,
  totalTimeDisplay: null,
  previewElement: null,
  tempVideo: null,
};

const volumeIcons = {
  normal: `<svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="#e8eaed"><path d="M760-481q0-83-44-151.5T598-735q-15-7-22-21.5t-2-29.5q6-16 21.5-23t31.5 0q97 43 155 131.5T840-481q0 108-58 196.5T627-153q-16 7-31.5 0T574-176q-5-15 2-29.5t22-21.5q74-34 118-102.5T760-481ZM280-360H160q-17 0-28.5-11.5T120-400v-160q0-17 11.5-28.5T160-600h120l132-132q19-19 43.5-8.5T480-703v446q0 27-24.5 37.5T412-228L280-360Zm380-120q0 42-19 79.5T591-339q-10 6-20.5.5T560-356v-250q0-12 10.5-17.5t20.5.5q31 25 50 63t19 80ZM400-606l-86 86H200v80h114l86 86v-252ZM300-480Z"/></svg>`,
  muted: `<svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="#e8eaed"><path d="m720-424-76 76q-11 11-28 11t-28-11q-11-11-11-28t11-28l76-76-76-76q-11-11-11-28t11-28q11-11 28-11t28 11l76 76 76-76q11-11 28-11t28 11q11 11 11 28t-11 28l-76 76 76 76q11 11 11 28t-11 28q-11 11-28 11t-28-11l-76-76Zm-440 64H160q-17 0-28.5-11.5T120-400v-160q0-17 11.5-28.5T160-600h120l132-132q19-19 43.5-8.5T480-703v446q0 27-24.5 37.5T412-228L280-360Zm120-246-86 86H200v80h114l86 86v-252ZM300-480Z"/></svg>`,
  low: `<svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="#e8eaed"><path d="M360-360H240q-17 0-28.5-11.5T200-400v-160q0-17 11.5-28.5T240-600h120l132-132q19-19 43.5-8.5T560-703v446q0 27-24.5 37.5T492-228L360-360Zm380-120q0 42-19 79.5T671-339q-10 6-20.5.5T640-356v-250q0-12 10.5-17.5t20.5.5q31 25 50 63t19 80ZM480-606l-86 86H280v80h114l86 86v-252ZM380-480Z"/></svg>`,
  high: `<svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="#e8eaed"><path d="M760-440h-80q-17 0-28.5-11.5T640-480q0-17 11.5-28.5T680-520h80q17 0 28.5 11.5T800-480q0 17-11.5 28.5T760-440ZM584-288q10-14 26-16t30 8l64 48q14 10 16 26t-8 30q-10 14-26 16t-30-8l-64-48q-14-10-16-26t8-30Zm120-424-64 48q-14 10-30 8t-26-16q-10-14-8-30t16-26l64-48q14-10 30-8t26 16q10 14 8 30t-16 26ZM280-360H160q-17 0-28.5-11.5T120-400v-160q0-17 11.5-28.5T160-600h120l132-132q19-19 43.5-8.5T480-703v446q0 27-24.5 37.5T412-228L280-360Zm120-246-86 86H200v80h114l86 86v-252ZM300-480Z"/></svg>`
};

let ambientGlowManager = null;
let clipGlowManager = null;
let saveTrimTimeout = null;
let pendingTrimSave = null;
let isReleasingVideoElement = false;

function createAbortError(message) {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isIntentionalSourceResetError(errorCode, errorMessage) {
  const message = typeof errorMessage === 'string' ? errorMessage.toLowerCase() : '';
  if (Number(errorCode) !== 4) return false;

  // Chromium reports this when src is intentionally cleared during close/switch.
  if (message.includes('empty src attribute')) return true;

  const video = elements.videoPlayer;
  if (!video) return true;
  const srcAttr = video.getAttribute('src');
  const srcProp = typeof video.src === 'string' ? video.src.trim() : '';
  const currentSrc = typeof video.currentSrc === 'string' ? video.currentSrc.trim() : '';
  const hasNoSource = !srcAttr && !srcProp && !currentSrc;

  return isReleasingVideoElement || hasNoSource;
}

function getClipGlowManager() {
  return clipGlowManager;
}

function getAmbientGlowManager() {
  return ambientGlowManager;
}

class AmbientGlowManager {
  constructor(videoElement, canvasElement) {
    this.video = videoElement;
    this.canvas = canvasElement;
    this.ctx = null;
    this.animationFrameId = null;
    this.isActive = false;
    this.lastDrawTime = 0;
    this.frameInterval = 1000 / 30; // cap 30fps
    this.prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // blend factor: 0.1 smooth, 1.0 no smoothing
    this.blendFactor = 0.15;

    this.draw = this.draw.bind(this);
    this.drawLoop = this.drawLoop.bind(this);
    this.handlePlay = this.handlePlay.bind(this);
    this.handlePause = this.handlePause.bind(this);
    this.handleSeeked = this.handleSeeked.bind(this);

    this.init();
  }

  init() {
    if (!this.canvas || !this.video) return;

    this.ctx = this.canvas.getContext('2d', {
      alpha: true,
      willReadFrequently: false
    });

    // low-res is fine, glow is heavily blurred anyway
    this.canvas.width = 16;
    this.canvas.height = 9;
    this.ctx.filter = 'blur(1px)';
  }

  draw(forceFullDraw = false) {
    if (!this.ctx || !this.video || this.video.readyState < 2) return;

    try {
      if (forceFullDraw) {
        this.ctx.globalAlpha = 1.0;
        this.ctx.drawImage(this.video, 0, 0, this.canvas.width, this.canvas.height);
      } else {
        this.ctx.globalAlpha = this.blendFactor;
        this.ctx.drawImage(this.video, 0, 0, this.canvas.width, this.canvas.height);
        this.ctx.globalAlpha = 1.0;
      }
    } catch (e) {
      // cross-origin or video-not-ready draw fails silently
    }
  }

  drawLoop(timestamp) {
    if (!this.isActive) return;

    // throttle to target fps
    const elapsed = timestamp - this.lastDrawTime;
    if (elapsed >= this.frameInterval) {
      this.draw();
      this.lastDrawTime = timestamp - (elapsed % this.frameInterval);
    }

    this.animationFrameId = requestAnimationFrame(this.drawLoop);
  }

  start() {
    if (this.prefersReducedMotion || this.isActive) return;

    this.isActive = true;
    this.canvas.classList.remove('hidden');

    this.draw();

    this.video.addEventListener('play', this.handlePlay);
    this.video.addEventListener('pause', this.handlePause);
    this.video.addEventListener('ended', this.handlePause);
    this.video.addEventListener('seeked', this.handleSeeked);
    this.video.addEventListener('loadeddata', this.handleSeeked);

    if (!this.video.paused) {
      this.handlePlay();
    }
  }

  stop() {
    this.isActive = false;
    this.canvas.classList.add('hidden');

    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }

    this.video.removeEventListener('play', this.handlePlay);
    this.video.removeEventListener('pause', this.handlePause);
    this.video.removeEventListener('ended', this.handlePause);
    this.video.removeEventListener('seeked', this.handleSeeked);
    this.video.removeEventListener('loadeddata', this.handleSeeked);
  }

  handlePlay() {
    if (!this.isActive) return;
    this.lastDrawTime = performance.now();
    this.animationFrameId = requestAnimationFrame(this.drawLoop);
  }

  handlePause() {
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    // one final frame when paused
    this.draw();
  }

  handleSeeked() {
    // no smoothing on seek
    this.draw(true);
  }

  setFullscreen(isFullscreen) {
    if (isFullscreen) {
      this.canvas.classList.add('hidden');
      if (this.animationFrameId) {
        cancelAnimationFrame(this.animationFrameId);
        this.animationFrameId = null;
      }
    } else if (this.isActive) {
      this.canvas.classList.remove('hidden');
      if (!this.video.paused) {
        this.handlePlay();
      } else {
        this.draw();
      }
    }
  }
}

class ClipGlowManager {
  constructor() {
    this.canvas = null;
    this.ctx = null;
    this.currentClip = null;
    this.currentSource = null;
    this.animationFrameId = null;
    this.isActive = false;
    this.lastDrawTime = 0;
    this.frameInterval = 1000 / 30;
    this.blendFactor = 0.2;
    this.glowOverflow = 55;
    this.dynamicBorder = true;
    this.borderOpacity = 0.4;
    this.borderSaturationBoost = 1.4;
    this.prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.draw = this.draw.bind(this);
    this.drawLoop = this.drawLoop.bind(this);
  }

  init() {
    const grid = document.getElementById('clip-grid');
    if (!grid) return;

    // innerHTML clearing removes the canvas from the DOM without clearing our ref
    if (this.canvas && this.canvas.isConnected) return;

    this.canvas = document.createElement('canvas');
    this.canvas.id = 'clip-glow-canvas';
    this.canvas.width = 16;
    this.canvas.height = 9;
    grid.style.position = 'relative';
    grid.insertBefore(this.canvas, grid.firstChild);

    this.ctx = this.canvas.getContext('2d', { alpha: true, willReadFrequently: false });
    this.ctx.filter = 'blur(1px)';
  }

  show(clipElement) {
    if (this.prefersReducedMotion || !this.canvas) return;

    this.currentClip = clipElement;

    const img = clipElement.querySelector('.clip-item-media-container img');
    if (img && img.complete && img.naturalWidth > 0) {
      this.currentSource = img;
      this.draw(true);
    }

    this.positionGlow(clipElement);
    this.canvas.classList.add('visible');
    this.isActive = true;

    this.lastDrawTime = performance.now();
    this.animationFrameId = requestAnimationFrame(this.drawLoop);
  }

  hide() {
    this.isActive = false;
    this.currentClip = null;
    this.currentSource = null;

    if (this.canvas) {
      this.canvas.classList.remove('visible');
    }

    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
  }

  updateSource(videoElement) {
    if (!this.isActive) return;
    this.currentSource = videoElement;
    this.draw(true);
  }

  positionGlow(clipElement) {
    if (!this.canvas) return;

    const grid = document.getElementById('clip-grid');
    const gridRect = grid.getBoundingClientRect();
    const mediaContainer = clipElement.querySelector('.clip-item-media-container');
    const mediaRect = mediaContainer.getBoundingClientRect();

    const left = mediaRect.left - gridRect.left + grid.scrollLeft;
    const top = mediaRect.top - gridRect.top + grid.scrollTop;

    const overflow = this.glowOverflow;
    this.canvas.style.left = `${left - overflow}px`;
    this.canvas.style.top = `${top - overflow}px`;
    this.canvas.style.width = `${mediaRect.width + overflow * 2}px`;
    this.canvas.style.height = `${mediaRect.height + overflow * 2}px`;
  }

  draw(forceFullDraw = false) {
    if (!this.ctx || !this.currentSource) return;

    try {
      if (this.currentSource.tagName === 'VIDEO') {
        if (this.currentSource.readyState < 2) return;
      } else if (this.currentSource.tagName === 'IMG') {
        if (!this.currentSource.complete || this.currentSource.naturalWidth === 0) return;
      }

      if (forceFullDraw) {
        this.ctx.globalAlpha = 1.0;
        this.ctx.drawImage(this.currentSource, 0, 0, this.canvas.width, this.canvas.height);
      } else {
        this.ctx.globalAlpha = this.blendFactor;
        this.ctx.drawImage(this.currentSource, 0, 0, this.canvas.width, this.canvas.height);
        this.ctx.globalAlpha = 1.0;
      }
    } catch (e) {
      // ignore
    }
  }

  drawLoop(timestamp) {
    if (!this.isActive) return;

    if (this.currentSource && this.currentSource.tagName === 'VIDEO' && !this.currentSource.paused) {
      const elapsed = timestamp - this.lastDrawTime;
      if (elapsed >= this.frameInterval) {
        this.draw();
        this.lastDrawTime = timestamp - (elapsed % this.frameInterval);
      }
    }

    this.animationFrameId = requestAnimationFrame(this.drawLoop);
  }
}

function debounce(func, delay) {
  let timeoutId = null;
  let lastArgs = null;
  let lastThis = null;
  const debouncedFn = function(...args) {
    lastArgs = args;
    lastThis = this;
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      const argsToApply = lastArgs;
      const contextToApply = lastThis;
      timeoutId = null;
      lastArgs = null;
      lastThis = null;
      func.apply(contextToApply, argsToApply);
    }, delay);
  };
  debouncedFn.flush = () => {
    if (!timeoutId) return;
    clearTimeout(timeoutId);
    timeoutId = null;
    const argsToApply = lastArgs || [];
    const contextToApply = lastThis;
    lastArgs = null;
    lastThis = null;
    return func.apply(contextToApply, argsToApply);
  };
  debouncedFn.cancel = () => {
    clearTimeout(timeoutId);
    timeoutId = null;
    lastArgs = null;
    lastThis = null;
  };
  debouncedFn.hasPending = () => timeoutId !== null;
  debouncedFn.getPendingArgs = () => lastArgs;
  return debouncedFn;
}

function formatTime(seconds) {
  if (isNaN(seconds)) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatDuration(seconds) {
  if (isNaN(seconds)) return "0:00";
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hours > 0) {
    return `${hours}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function changeSpeed(speed) {
  elements.videoPlayer.playbackRate = speed;
  updateSpeedSlider(speed);
  updateSpeedText(speed);
  showSpeedContainer();

  if (state.currentClip) {
    debouncedSaveSpeed(state.currentClip.originalName, speed);
  }
}

function updateSpeedSlider(speed) {
  if (elements.speedSlider) {
    elements.speedSlider.value = speed;
  }
}

function updateSpeedText(speed) {
  let displaySpeed;
  if (Number.isInteger(speed)) {
    displaySpeed = `${speed}x`;
  } else if (speed * 10 % 1 === 0) {
    displaySpeed = `${speed.toFixed(1)}x`;
  } else {
    displaySpeed = `${speed.toFixed(2)}x`;
  }
  elements.speedText.textContent = displaySpeed;
}

function showSpeedContainer() {
  elements.speedSlider.classList.remove("collapsed");

  clearTimeout(elements.speedContainer.timeout);
  elements.speedContainer.timeout = setTimeout(() => {
    elements.speedSlider.classList.add("collapsed");
  }, 2000);
}

const debouncedSaveSpeed = debounce(async (clipName, speed) => {
  try {
    await ipcRenderer.invoke("save-speed", clipName, speed);
    logger.info(`Speed saved for ${clipName}: ${speed}`);
  } catch (error) {
    logger.error('Error saving speed:', error);
  }
}, 300);

async function loadSpeed(clipName) {
  try {
    const speed = await ipcRenderer.invoke("get-speed", clipName);
    logger.info(`Loaded speed for ${clipName}: ${speed}`);
    return speed;
  } catch (error) {
    logger.error("Error loading speed:", error);
    return 1;
  }
}

function setupAudioContext() {
  if (state.audioContext) return;
  state.audioContext = new (window.AudioContext || window.webkitAudioContext)();
  state.gainNode = state.audioContext.createGain();
  // volume layers automate this one so the master keeps the user's level
  state.layerGainNode = state.audioContext.createGain();
  const source = state.audioContext.createMediaElementSource(elements.videoPlayer);
  source.connect(state.layerGainNode);
  state.layerGainNode.connect(state.gainNode);
  state.gainNode.connect(state.audioContext.destination);
}

function changeVolume(delta) {
  if (!state.audioContext) setupAudioContext();

  const currentVolume = state.gainNode.gain.value;
  let newVolume = currentVolume + delta;

  newVolume = Math.round(newVolume * 100) / 100;
  newVolume = Math.min(Math.max(newVolume, 0), 2);

  state.gainNode.gain.setValueAtTime(newVolume, state.audioContext.currentTime);
  updateVolumeSlider(newVolume);
  updateVolumeIcon(newVolume);

  if (state.currentClip) {
    debouncedSaveVolume(state.currentClip.originalName, newVolume);
    markVolumeCustom();
  }

  showVolumeContainer();
}

/** a level the user picked: master gain, saved for the clip, badge off */
function setMasterVolumeFromUser(newVolume) {
  if (!state.audioContext) setupAudioContext();
  state.gainNode.gain.setValueAtTime(newVolume, state.audioContext.currentTime);
  updateVolumeSlider(newVolume);

  if (state.currentClip) {
    debouncedSaveVolume(state.currentClip.originalName, newVolume);
    markVolumeCustom();
  }
}

// last level shown; gain.value lags a setValueAtTime until the context renders
let lastMasterVolume = 1;

function updateVolumeSlider(volume) {
  elements.volumeSlider.value = volume;
  lastMasterVolume = Number(volume);
  // the slider steps by 0.1, the mixer row gets the exact level
  if (singleTrackMixer) singleTrackMixer.setLevel(Number(volume));
  // the timeline waveform scales with the master level on single-track clips
  document.dispatchEvent(new CustomEvent('player-volume', { detail: Number(volume) }));

  if (volume > 1) {
    elements.volumeSlider.classList.add('boosted');
  } else {
    elements.volumeSlider.classList.remove('boosted');
  }

  updateVolumeIcon(volume);
}

function updateVolumeIcon(volume) {
  if (volume === 0) {
    elements.volumeButton.innerHTML = volumeIcons.muted;
  } else if (volume < 0.5) {
    elements.volumeButton.innerHTML = volumeIcons.low;
  } else if (volume <= 1) {
    elements.volumeButton.innerHTML = volumeIcons.normal;
  } else if (volume > 1) {
    elements.volumeButton.innerHTML = volumeIcons.high;
  }
}

const debouncedSaveVolume = debounce(async (clipName, volume) => {
  try {
    await ipcRenderer.invoke("save-volume", clipName, volume);
    logger.info(`Volume saved for ${clipName}: ${volume}`);
  } catch (error) {
    logger.error('Error saving volume:', error);
  }
}, 300);

async function loadVolume(clipName) {
  try {
    const volume = await ipcRenderer.invoke("get-volume", clipName);
    logger.info(`Loaded volume for ${clipName}: ${volume}`);
    return volume;
  } catch (error) {
    logger.error("Error loading volume:", error);
    return 1;
  }
}

async function loadVolumeDetail(clipName) {
  try {
    return await ipcRenderer.invoke("get-volume-detail", clipName);
  } catch (error) {
    logger.error("Error loading volume detail:", error);
    return { volume: 1, source: 'default', measured: false };
  }
}

// where the current clip's level came from; drives the volume button tint and right-click revert
let volumeSource = { source: 'default', gainDb: 0 };

function loudnessEnabled() {
  return !!(state.settings && state.settings.loudness && state.settings.loudness.enabled);
}

function formatDb(db) {
  const n = Number(db) || 0;
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)} dB`;
}

// the matched detail of the open clip, so the badge can come back once every track is matched again
let lastMatchedSource = null;

function setVolumeSource(detail) {
  volumeSource = { source: detail?.source || 'default', gainDb: detail?.gainDb || 0 };
  if (volumeSource.source === 'normalized') lastMatchedSource = { ...volumeSource };
  else if (volumeSource.source === 'default') lastMatchedSource = null;
  if (!elements.volumeButton) return;
  const matched = volumeSource.source === 'normalized';
  if (singleTrackMixer) singleTrackMixer.setLevel(undefined, matched);
  elements.volumeButton.classList.toggle('normalized', matched);
  if (matched) {
    elements.volumeButton.title = `Loudness matched (${formatDb(volumeSource.gainDb)}). Drag the slider to set your own level.`;
  } else if (volumeSource.source === 'custom' && loudnessEnabled()) {
    elements.volumeButton.title = 'Your own level. Right-click to go back to matched loudness.';
  } else {
    elements.volumeButton.removeAttribute('title');
  }
}

/** slider touched: the saved level is now the clip's own */
function markVolumeCustom() {
  if (volumeSource.source === 'custom') return;
  setVolumeSource({ source: 'custom' });
}

/** apply a matched gain to whatever is playing: the master node, or each unset track on a multi-track clip */
function applyMatchedGain(gain, ramp, trackGains) {
  if (!state.audioContext) setupAudioContext();
  const now = state.audioContext.currentTime;
  if (activeAudioTracksManager) {
    activeAudioTracksManager.applyNormalizedGain(gain, ramp, trackGains);
    return;
  }
  const param = state.gainNode.gain;
  if (ramp) {
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(gain, now + 0.1);
  } else {
    param.setValueAtTime(gain, now);
  }
  const max = elements.volumeSlider ? Number(elements.volumeSlider.max) : 2;
  updateVolumeSlider(Math.min(gain, max));
}

/** right-click on the volume button: drop the custom level, back to matched loudness */
async function revertToMatchedVolume() {
  if (!state.currentClip || !loudnessEnabled() || volumeSource.source === 'normalized') return;
  const clipName = state.currentClip.originalName;
  // a double-click on the mixer row sets a level on its first press, that save must not land after the reset
  debouncedSaveVolume.cancel();
  try {
    const detail = await ipcRenderer.invoke('reset-volume', clipName);
    if (!state.currentClip || state.currentClip.originalName !== clipName) return;
    // on a multi-track clip the hand-set levels live on the tracks, so those go too
    if (detail.source === 'normalized' && activeAudioTracksManager) activeAudioTracksManager.revertAllToMatched(detail.gain, detail.trackGains);
    else if (detail.source === 'normalized') applyMatchedGain(detail.gain, true);
    else applyMatchedGain(1, true);
    setVolumeSource(detail);
    showVolumeContainer();
  } catch (error) {
    logger.error('Error reverting volume:', error);
  }
}

/** measurement finished for the open clip: ease its level in, no reopen needed */
function onLoudnessMeasured(payload) {
  if (!payload || !state.currentClip || state.currentClip.originalName !== payload.clipName) return;
  if (volumeSource.source === 'custom' || !loudnessEnabled()) return;
  applyMatchedGain(payload.gain, true, payload.trackGains);
  setVolumeSource({ source: 'normalized', gainDb: payload.gainDb });
}

function showVolumeContainer() {
  if (singleTrackMixer) {
    singleTrackMixer.showTransient();
    return;
  }
  elements.volumeSlider.classList.remove("collapsed");

  clearTimeout(elements.volumeContainer.timeout);
  elements.volumeContainer.timeout = setTimeout(() => {
    elements.volumeSlider.classList.add("collapsed");
  }, 2000);
}

function togglePlayPause() {
  if (!isVideoInFullscreen(elements.videoPlayer)) {
    if (elements.videoPlayer.paused) {
      if (Math.abs(elements.videoPlayer.currentTime - elements.videoPlayer.duration) < 0.1) {
        elements.videoPlayer.currentTime = state.trimStartTime;
      }
      // a pause or clip switch before play settles rejects it with AbortError, the expected
      // outcome of a quick double toggle; uncaught it was the AbortError js_unhandled_rejection
      elements.videoPlayer.play().catch((e) => {
        if (e?.name !== 'AbortError') logger.warn('videoPlayer.play() rejected:', e);
      });
    } else {
      elements.videoPlayer.pause();
    }
  }
}

// chrome visibility lives in the react player (VideoPlayer.tsx); these only report activity
function showControls() {
  document.dispatchEvent(new CustomEvent('player-activity'));
}

function hideControls() {}

function hideControlsInstantly() {}

function resetControlsTimeout() {
  showControls();
}

function showLoadingOverlay() {
  elements.loadingOverlay.style.display = "flex";
}

function hideLoadingOverlay() {
  elements.loadingOverlay.style.display = "none";
}

function updateTimeDisplay() {
  elements.currentTimeDisplay.textContent = formatDuration(elements.videoPlayer.currentTime);
  elements.totalTimeDisplay.textContent = formatDuration(elements.videoPlayer.duration);
}

function setTrimPoint(point) {
  if (point === "start") {
    state.trimStartTime = elements.videoPlayer.currentTime;
  } else {
    state.trimEndTime = elements.videoPlayer.currentTime;
  }

  state.isAutoResetDisabled = false;
  state.wasLastSeekManual = true;

  updateTrimControls();
  saveTrimChanges();
}

function updateTrimControls() {
  const duration = elements.videoPlayer.duration;
  const startPercent = (state.trimStartTime / duration) * 100;
  const endPercent = (state.trimEndTime / duration) * 100;

  elements.trimStart.style.left = `${startPercent}%`;
  elements.trimEnd.style.right = `${100 - endPercent}%`;
  elements.progressBar.style.left = `${startPercent}%`;
  elements.progressBar.style.right = `${100 - endPercent}%`;
}

// one loop at a time, and none while closed: open and loadedmetadata both used to start one that
// never ended, two more per opened clip, each forcing a frame every vsync in the library
let playheadRaf = 0;

function playheadFrame() {
  playheadRaf = 0;
  updatePlayhead();
}

function startPlayheadLoop() {
  if (!playheadRaf) playheadRaf = requestAnimationFrame(playheadFrame);
}

/**
 * Sync playhead position with current time.
 */
function updatePlayhead() {
  if (!elements.videoPlayer) return;
  if (!document.body.classList.contains('player-open')) return;

  const duration = elements.videoPlayer.duration;
  const currentTime = elements.videoPlayer.currentTime;
  const percent = (currentTime / duration) * 100;
  elements.playhead.style.left = `${percent}%`;

  const BOUNDS_TOLERANCE = 0.001;
  const isOutsideBounds = (currentTime > state.trimEndTime + BOUNDS_TOLERANCE) || (currentTime < state.trimStartTime - BOUNDS_TOLERANCE);
  const isInsideBounds = (currentTime >= state.trimStartTime - BOUNDS_TOLERANCE) && (currentTime <= state.trimEndTime + BOUNDS_TOLERANCE);

  if (isInsideBounds && state.isAutoResetDisabled) {
    state.isAutoResetDisabled = false;
  }

  // a trim dragged past the playhead mid-playback only applies on release, the view stays put. paused,
  // a handle sitting on a frame edge read as just outside the trim and looped mid-drag
  const holdForTrimDrag = state.isDraggingTrim || dragSpring;
  if (!state.isAutoResetDisabled && isOutsideBounds && !holdForTrimDrag) {
    elements.videoPlayer.currentTime = state.trimStartTime;
  }

  state.wasLastSeekManual = false;

  let isBuffered = false;
  for (let i = 0; i < elements.videoPlayer.buffered.length; i++) {
    if (
      currentTime >= elements.videoPlayer.buffered.start(i) &&
      currentTime <= elements.videoPlayer.buffered.end(i)
    ) {
      isBuffered = true;
      break;
    }
  }

  if (!isBuffered) {
    showLoadingOverlay();
  } else {
    hideLoadingOverlay();
  }

  startPlayheadLoop();
}

// a dragged trim handle, or the playhead dragged while paused, chases the mouse on a critically
// damped spring: hand wobble and uneven mousemove spacing come out as one smooth motion and the
// drag has some weight to it. the video, the frame preview and the scrub audio all follow the
// sprung value, not the raw mouse
// 130 ms: replaying a recorded session, 70 ms left the speed wobbling 8% frame to frame (heard as
// pitch flutter); 130 halves that for ~70 ms more lag, which reads as weight
const DRAG_SMOOTH_S = 0.13;
// window.__scrubTune ({ smooth }) overrides it and window.__scrubTrace (an array) records the
// drag, both set from devtools while tuning; neither exists otherwise
const smoothTime = () => (window.__scrubTune && window.__scrubTune.smooth) || DRAG_SMOOTH_S;
function trace(...entry) {
  const t = window.__scrubTrace;
  if (t && t.length < 500000) t.push([performance.now(), ...entry]);
}
// own flag: the page-wide mouseup listener from init runs before endTrimDrag and has already
// cleared state.isDraggingTrim by then, which made every drag look like a click on release
let trimDragMoved = false;
let dragSpring = null;

// fine scrubbing: the further the mouse goes above or below the timeline during a drag, the less
// clip a pixel moves. one pixel is ~0.1 s of a minute-long clip, too coarse to land on a frame.
// past 40 px every pixel takes 1% off the speed, down to 10% (~0.6 frames per px at 60 fps on a
// minute-long clip). once slowed the drag moves by mouse deltas from where it is, so nothing jumps
// and coming back to the bar keeps that offset
const FINE_FREE_PX = 40;
const FINE_MIN = 0.1;
let fine = null;
let rateLabel = null;

/**
 * where a drag points, given the mouse and the time straight under it on the bar
 * @param {number} current the drag's target so far (already clamped), deltas apply to it
 */
function fineTarget(clientX, clientY, under, current) {
  const rect = elements.progressBarContainer.getBoundingClientRect();
  const away = Math.max(0, rect.top - clientY, clientY - rect.bottom);
  const pct = Math.max(FINE_MIN * 100, 100 - Math.max(0, Math.round(away - FINE_FREE_PX)));
  const lastX = fine ? fine.lastX : clientX;
  const slowed = (fine && fine.slowed) || pct < 100;
  fine = { lastX: clientX, slowed };
  setRateLabel(pct < 100 ? `${pct}%` : '');
  if (!slowed) return under;
  const duration = elements.videoPlayer.duration;
  const t = current + ((clientX - lastX) / rect.width) * duration * (pct / 100);
  return Math.max(0, Math.min(duration, t));
}

function setRateLabel(text) {
  if (!rateLabel) {
    rateLabel = document.createElement('div');
    rateLabel.className = 'scrub-rate';
    elements.progressBarContainer.appendChild(rateLabel);
  }
  if (text) rateLabel.textContent = text;
  rateLabel.classList.toggle('on', !!text);
}

/** critically damped step toward target (the game-engine SmoothDamp), no overshoot */
function smoothDamp(cur, target, vel, smoothTime, dt) {
  const omega = 2 / smoothTime;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = cur - target;
  const temp = (vel + omega * change) * dt;
  let nextVel = (vel - omega * temp) * exp;
  let next = target + (change + temp) * exp;
  if ((target - cur > 0) === (next > target)) {
    next = target;
    nextVel = 0;
  }
  return [next, nextVel];
}

/** speed: the spring's, in media seconds per second; the frame engine picks frame sizes by it */
function applyDragValue(which, value, speed = 0) {
  if (which === "playhead") {
    state.wasLastSeekManual = true;
    state.isAutoResetDisabled = value < state.trimStartTime || value > state.trimEndTime;
    if (!frameEngine.show(value, { speed })) elements.videoPlayer.currentTime = value;
    audioScrub.move(value);
    return;
  }
  if (which === "start") state.trimStartTime = value;
  else state.trimEndTime = value;
  updateTrimControls();
  if (elements.videoPlayer.paused) {
    state.wasLastSeekManual = true;
    state.isAutoResetDisabled = false;
    if (!frameEngine.show(value, { speed })) elements.videoPlayer.currentTime = value;
    audioScrub.move(value);
  } else {
    // playing: keep watching, the hover preview (VideoPlayer.tsx) shows the frame under the handle
    elements.progressBarContainer.dispatchEvent(new CustomEvent('trim-drag-preview', { detail: { time: value } }));
  }
}

function springStep(now) {
  const s = dragSpring;
  if (!s) return;
  s.raf = 0;
  const dt = Math.min(0.05, Math.max(0.001, (now - s.last) / 1000));
  s.last = now;
  [s.value, s.vel] = smoothDamp(s.value, s.target, s.vel, smoothTime(), dt);
  const settled = Math.abs(s.target - s.value) < 1e-4 && Math.abs(s.vel) < 1e-3;
  if (settled) s.value = s.target;
  trace('spring', s.which, s.target, s.value, s.vel, dt);
  if (rateLabel && elements.videoPlayer.duration) rateLabel.style.left = `${(s.value / elements.videoPlayer.duration) * 100}%`;
  applyDragValue(s.which, s.value, s.vel);
  if (!settled) s.raf = requestAnimationFrame(springStep);
  else if (s.released) finishDrag();
}

/** the drag came to rest after release (or a new grab cut the glide short) */
function finishDrag({ snap = false } = {}) {
  const s = dragSpring;
  if (!s) return;
  dragSpring = null;
  if (s.raf) cancelAnimationFrame(s.raf);
  if (snap) applyDragValue(s.which, s.target);
  trace('end', s.which);
  fine = null;
  setRateLabel('');
  audioScrub.stop();
  if (s.which === "playhead") {
    if (s.resume) elements.videoPlayer.play().catch(() => {});
    return;
  }
  elements.progressBarContainer.dispatchEvent(new CustomEvent('trim-drag-preview', { detail: { time: null } }));
  // playing and now before the new start: play on into the range rather than jump to it. past the
  // new end it loops to the start, same as reaching the end
  if (!elements.videoPlayer.paused && elements.videoPlayer.currentTime < state.trimStartTime) {
    state.isAutoResetDisabled = true;
  }
  saveTrimChanges();
}

function handleTrimDrag(e) {
  if (Math.abs(e.clientX - state.dragStartX) > state.dragThreshold) {
    state.isDraggingTrim = true;
    trimDragMoved = true;
  }
  if (!trimDragMoved || !state.isDragging) return;

  const rect = elements.progressBarContainer.getBoundingClientRect();
  const dragPercent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const which = state.isDragging;
  const held = dragSpring ? dragSpring.target : which === "start" ? state.trimStartTime : state.trimEndTime;
  const dragTime = fineTarget(e.clientX, e.clientY, dragPercent * elements.videoPlayer.duration, held);
  const minGap = 0.5;
  const target = which === "start"
    ? Math.max(0, Math.min(dragTime, Math.max(0, state.trimEndTime - minGap)))
    : Math.max(Math.min(elements.videoPlayer.duration, state.trimStartTime + minGap), Math.min(elements.videoPlayer.duration, dragTime));

  if (!dragSpring) {
    dragSpring = { which, value: which === "start" ? state.trimStartTime : state.trimEndTime, vel: 0, target, last: 0, raf: 0, released: false };
    trace('begin', which, dragSpring.value);
    fine = null;
  }
  aimSpring(target);
  if (callbacks.markEditing) callbacks.markEditing('trim');
}

function aimSpring(target) {
  dragSpring.target = target;
  trace('mouse', dragSpring.which, target);
  if (!dragSpring.raf) {
    dragSpring.last = performance.now();
    dragSpring.raf = requestAnimationFrame(springStep);
  }
}

// the timeline drag (Timeline.tsx): same spring and scrub audio as the trim handles. a drag that
// starts during playback pauses into the scrub and plays on from wherever it is let go
const playheadDrag = {
  /** once the press has moved; false when this drag isn't ours and the video should be seeked */
  begin() {
    const video = elements.videoPlayer;
    if (!video.duration) return false;
    const resume = !video.paused;
    // playing without the frame engine: a paused scrub would only be the slow <video> seeks
    if (resume && !frameEngine.ready()) return false;
    if (resume) video.pause();
    if (dragSpring) finishDrag({ snap: true });
    dragSpring = { which: "playhead", value: video.currentTime, vel: 0, target: video.currentTime, last: 0, raf: 0, released: false, resume };
    fine = null;
    audioScrub.start({ setupAudioContext, manager: activeAudioTracksManager, around: video.currentTime });
    trace('begin', 'playhead', video.currentTime);
    return true;
  },
  /** time: straight under the mouse on the bar; the mouse position adds fine scrubbing */
  move(time, clientX, clientY) {
    if (!dragSpring || dragSpring.which !== "playhead" || dragSpring.released) return false;
    const t = Number.isFinite(clientX) ? fineTarget(clientX, clientY, time, dragSpring.target) : time;
    aimSpring(Math.max(0, Math.min(t, elements.videoPlayer.duration)));
    return true;
  },
  end() {
    if (!dragSpring || dragSpring.which !== "playhead") return;
    dragSpring.released = true;
    // the glide ends where the mouse let go: start the <video> seek now, it plays from there
    if (dragSpring.resume) frameEngine.preseek(dragSpring.target);
    if (!dragSpring.raf) finishDrag();
  },
};

function endTrimDrag(e) {
  if (!trimDragMoved) {
    const clickPercent = (state.dragStartX - elements.progressBarContainer.getBoundingClientRect().left) / elements.progressBarContainer.offsetWidth;
    const t = clickPercent * elements.videoPlayer.duration;
    if (!frameEngine.show(t, { exact: true })) elements.videoPlayer.currentTime = t;
  }
  trimDragMoved = false;

  state.isDragging = null;
  state.isDraggingTrim = false;
  if (dragSpring) {
    dragSpring.released = true;
    // already at rest: finish now, else springStep finishes when the glide ends
    if (!dragSpring.raf) finishDrag();
  } else {
    audioScrub.stop();
    elements.progressBarContainer.dispatchEvent(new CustomEvent('trim-drag-preview', { detail: { time: null } }));
  }
  document.body.classList.remove('dragging');
  document.removeEventListener("mousemove", handleTrimDrag);
  document.removeEventListener("mouseup", endTrimDrag);

  e.stopPropagation();

  window.justFinishedDragging = true;
  setTimeout(() => {
    window.justFinishedDragging = false;
  }, 100);
}

function checkDragState() {
  if ((state.isDragging || state.isDraggingTrim) && !state.isMouseDown) {
    const rect = elements.progressBarContainer.getBoundingClientRect();
    if (
      state.lastMousePosition.x < rect.left ||
      state.lastMousePosition.x > rect.right ||
      state.lastMousePosition.y < rect.top ||
      state.lastMousePosition.y > rect.bottom
    ) {
      logger.info("Drag state reset due to mouse being outside the progress bar and mouse button not pressed");
      trimDragMoved = false;
      if (dragSpring) finishDrag({ snap: true });
      audioScrub.stop();
      state.isDragging = null;
      state.isDraggingTrim = false;
      updateTrimControls();
    }
  }
}

function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) {
      if (elements.fullscreenPlayer.requestFullscreen) {
        elements.fullscreenPlayer.requestFullscreen();
      } else if (elements.fullscreenPlayer.mozRequestFullScreen) {
        elements.fullscreenPlayer.mozRequestFullScreen();
      } else if (elements.fullscreenPlayer.webkitRequestFullscreen) {
        elements.fullscreenPlayer.webkitRequestFullscreen();
      } else if (elements.fullscreenPlayer.msRequestFullscreen) {
        elements.fullscreenPlayer.msRequestFullscreen();
      }
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen();
      } else if (document.mozCancelFullScreen) {
        document.mozCancelFullScreen();
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      } else if (document.msExitFullscreen) {
        document.msExitFullscreen();
      }
    }
  } catch (error) {
    logger.error('Error toggling fullscreen:', error);
  }

  showControls();
  resetControlsTimeout();
}

function handleFullscreenChange() {
  if (!elements.fullscreenPlayer) {
    logger.warn('Fullscreen player element not found');
    return;
  }

  try {
    if (document.fullscreenElement) {
      elements.fullscreenPlayer.classList.add('custom-fullscreen');
      if (ambientGlowManager) {
        ambientGlowManager.setFullscreen(true);
      }
      logger.info('Entered fullscreen mode');
    } else {
      elements.fullscreenPlayer.classList.remove('custom-fullscreen');
      elements.fullscreenPlayer.style.top = '51%';
      elements.fullscreenPlayer.style.left = '50%';
      elements.fullscreenPlayer.style.transform = 'translate(-50%, -50%)';
      if (ambientGlowManager) {
        ambientGlowManager.setFullscreen(false);
      }
      logger.info('Exited fullscreen mode');
    }

    showControls();
    resetControlsTimeout();
  } catch (error) {
    logger.error('Error handling fullscreen change:', error);
  }
}

function handleFullscreenMouseLeave() {
  if (document.fullscreenElement) {
    hideControls();
  }
}

function isVideoInFullscreen(videoElement) {
  return (
    document.fullscreenElement === videoElement ||
    document.webkitFullscreenElement === videoElement ||
    document.mozFullScreenElement === videoElement ||
    document.msFullscreenElement === videoElement
  );
}

// a press is one frame; held past this, it steps on its own. a tap is ~100 ms, which used to be
// 3-4 steps at the held rate
const FRAME_HOLD_MS = 300;

function moveFrame(direction) {
  // the key's own auto-repeat while held: the loop below already steps
  if (state.isFrameStepping && state.frameStepDirection === direction) return;
  // stepping is for looking at single frames; paused, the frame engine can serve every step
  if (!elements.videoPlayer.paused) elements.videoPlayer.pause();
  state.isFrameStepping = true;
  state.frameStepDirection = direction;
  const now = performance.now();
  // the press's own step waits in the loop when the <video> is still busy with a seek
  state.frameStepFirstDue = !stepOnce(direction, now);
  state.frameStepHoldUntil = now + FRAME_HOLD_MS;

  if (!state.pendingFrameStep) {
    state.pendingFrameStep = true;
    requestAnimationFrame(frameStep);
  }
}

/** false when the <video> is still on the last seek and the step has to wait */
function stepOnce(direction, now) {
  if (frameEngine.ready() && elements.videoPlayer.paused) {
    frameEngine.step(direction);
  } else if (!elements.videoPlayer.seeking) {
    // one seek at a time: stacked ones each re-decoded from the keyframe and stalled the key
    // probe fps from get-clip-info; 60 when unknown (clips cached before it was stored)
    const frameTime = 1 / (state.currentClip?.fps || 60);
    const newTime = elements.videoPlayer.currentTime + (direction * frameTime);
    elements.videoPlayer.currentTime = Math.max(0, Math.min(newTime, elements.videoPlayer.duration));
  } else {
    return false;
  }
  state.lastFrameStepTime = now;
  return true;
}

function frameStep(timestamp) {
  if (!state.isFrameStepping) {
    state.pendingFrameStep = false;
    return;
  }

  // the engine has the frames decoded ahead, so a held key can step at ~30 a second
  const engine = frameEngine.ready() && elements.videoPlayer.paused;
  const minFrameInterval = engine ? 33 : 50;

  if (state.frameStepFirstDue) {
    if (stepOnce(state.frameStepDirection, timestamp)) {
      state.frameStepFirstDue = false;
      state.frameStepHoldUntil = timestamp + FRAME_HOLD_MS;
    }
  } else if (timestamp >= state.frameStepHoldUntil && timestamp - state.lastFrameStepTime >= minFrameInterval) {
    stepOnce(state.frameStepDirection, timestamp);
  }

  if (state.isFrameStepping) {
    requestAnimationFrame(frameStep);
  } else {
    state.pendingFrameStep = false;
  }
}

function updateVideoDisplay() {
  // the engine's canvas covers the video while it steps
  if (elements.videoPlayer.paused && !frameEngine.ready()) {
    // force a repaint
    elements.videoPlayer.style.display = 'none';
    // eslint-disable-next-line no-unused-expressions
    elements.videoPlayer.offsetHeight; // trigger reflow
    elements.videoPlayer.style.display = '';
  }
}

function calculateSkipTime(videoDuration) {
  return Math.min(5, videoDuration * 0.05);
}

function skipTime(direction) {
  const skipAmount = calculateSkipTime(elements.videoPlayer.duration);
  const newTime = elements.videoPlayer.currentTime + (direction * skipAmount);
  elements.videoPlayer.currentTime = Math.max(0, Math.min(newTime, elements.videoPlayer.duration));
}

function applyAmbientGlowSettings(glowSettings) {
  if (!elements.ambientGlowCanvas) return;

  const { enabled, smoothing, fps, blur, saturation, opacity } = glowSettings;

  if (ambientGlowManager) {
    if (!enabled) {
      ambientGlowManager.stop();
      return;
    }

    ambientGlowManager.blendFactor = smoothing || 0.15;
    ambientGlowManager.frameInterval = 1000 / (fps || 30);
  }

  elements.ambientGlowCanvas.style.filter = `blur(${blur || 100}px) saturate(${saturation || 1.5})`;
  elements.ambientGlowCanvas.style.opacity = opacity || 0.8;
}

function pauseVideoIfPlaying() {
  if (!elements.videoPlayer.paused) {
    elements.videoPlayer.pause();
  }
}

function handleVideoSeeked() {
  if (state.currentClip) {
    state.elapsedTime = Math.floor(elements.videoPlayer.currentTime);
    logger.info('Current clip:', state.currentClip.tags);
    if (!state.currentClip.tags || !state.currentClip.tags.includes('Private')) {
      if (callbacks.updateDiscordPresenceForClip) {
        callbacks.updateDiscordPresenceForClip(state.currentClip, !elements.videoPlayer.paused);
      }
    }
  }
}

function handleVideoCanPlay() {
  if (state.isLoading) {
    state.isLoading = false;
    hideLoadingOverlay();
  }
  // don't show video/hide thumbnail here, wait for 'playing' event
}

function updateLoadingProgress() {
  if (elements.videoPlayer.buffered.length > 0) {
    const loadedPercentage =
      (elements.videoPlayer.buffered.end(0) / elements.videoPlayer.duration) * 100;
    elements.progressBar.style.backgroundImage = `linear-gradient(to right, #c2c2c2 ${loadedPercentage}%, #3a3a3a ${loadedPercentage}%)`;
  }
}

function updatePreview(e, options = {}) {
  if (!elements.progressBarContainer || !elements.previewElement || !elements.tempVideo || !elements.videoPlayer) return;
  if (!e) return;
  const rect = elements.progressBarContainer.getBoundingClientRect();
  const position = (e.clientX - rect.left) / rect.width;
  const time = elements.videoPlayer.duration * position;
  // the timeline's trailing 90 ms seek can land after the clip closed or before its metadata, duration
  // is NaN then and assigning it to currentTime throws a TypeError
  if (!Number.isFinite(time)) return;

  if (!options.skipPosition) {
    const cursorXRelative = e.clientX - rect.left;
    const previewWidth = elements.previewElement.offsetWidth;
    
    elements.previewElement.style.position = 'absolute';
    elements.previewElement.style.left = `${cursorXRelative - (previewWidth / 2)}px`;
    elements.previewElement.style.bottom = '20px';
  }
  
  const previewTimestamp = document.getElementById('preview-timestamp');
  previewTimestamp.textContent = formatTime(time);

  if (frameEngine.previewAt(time, drawPreview)) return;
  if (elements.tempVideo.readyState >= 2) {
    elements.tempVideo.currentTime = time;
  }
}

function drawPreview(bitmap) {
  const canvas = document.getElementById('preview-canvas');
  if (canvas) canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
}

/** timeline drag while paused; false when the engine is off and the caller seeks the video */
function scrubTo(time) {
  return frameEngine.show(time);
}

function handleKeyRelease(e) {
  if (isShareModalOpen()) return;

  if (e.key === "," || e.key === ".") {
    state.isFrameStepping = false;
    state.frameStepDirection = 0;
  }

  if (e.key === ' ' || e.code === 'Space') {
    const isClipTitleFocused = document.activeElement === elements.clipTitle;
    const isSearching = document.activeElement === document.getElementById("search-input");
    const isPlayerActive = elements.playerOverlay.style.display === "block";
    if (!isPlayerActive || isClipTitleFocused || isSearching) return;

    if (state.spaceHoldTimeoutId) {
      clearTimeout(state.spaceHoldTimeoutId);
      state.spaceHoldTimeoutId = null;
    }

    if (state.wasSpaceHoldBoostActive) {
      elements.videoPlayer.playbackRate = state.speedBeforeSpaceHold;
    } else {
      if (elements.videoPlayer.src) togglePlayPause();
    }

    state.isSpaceHeld = false;
    state.wasSpaceHoldBoostActive = false;
  }
}

function handleKeyPress(e) {
  if (isShareModalOpen()) return;

  const isClipTitleFocused = document.activeElement === elements.clipTitle;
  const isSearching = document.activeElement === document.getElementById("search-input");
  const isPlayerActive = elements.playerOverlay.style.display === "block";

  showControls();

  if (!isClipTitleFocused && !isSearching && (e.key === ' ' || e.code === 'Space')) {
    e.preventDefault();
    if (!state.isSpaceHeld) {
      state.isSpaceHeld = true;
      state.wasSpaceHoldBoostActive = false;
      state.spaceHoldTimeoutId = setTimeout(() => {
        if (state.isSpaceHeld && !elements.videoPlayer.paused) {
          state.wasSpaceHoldBoostActive = true;
          // speed layers scale playbackRate, the hold restores the clip's own speed
          state.speedBeforeSpaceHold = typeof window.playerBaseRate === 'function' ? window.playerBaseRate() : elements.videoPlayer.playbackRate;
          elements.videoPlayer.playbackRate = 2;
        }
      }, 200);
    }
    return;
  }

  if (!isClipTitleFocused && !isSearching) {
    const action = callbacks.getActionFromEvent ? callbacks.getActionFromEvent(e) : null;
    if (!action) return;

    e.preventDefault();

    if (isPlayerActive) {
      switch (action) {
        case 'closePlayer':
          closePlayer();
          break;
        case 'playPause':
          if (elements.videoPlayer.src) togglePlayPause();
          break;
        case 'frameBackward':
          moveFrame(-1);
          break;
        case 'frameForward':
          moveFrame(1);
          break;
        case 'navigatePrev':
          if (callbacks.navigateToVideo) callbacks.navigateToVideo(-1);
          break;
        case 'navigateNext':
          if (callbacks.navigateToVideo) callbacks.navigateToVideo(1);
          break;
        case 'skipBackward':
          skipTime(-1);
          break;
        case 'skipForward':
          skipTime(1);
          break;
        case 'volumeUp':
          if (activeAudioTracksManager) {
            activeAudioTracksManager.nudgeAll(0.1);
          } else {
            changeVolume(0.1);
          }
          break;
        case 'volumeDown':
          if (activeAudioTracksManager) {
            activeAudioTracksManager.nudgeAll(-0.1);
          } else {
            changeVolume(-0.1);
          }
          break;
        case 'exportAudioFile':
          if (callbacks.exportAudioWithFileSelection) callbacks.exportAudioWithFileSelection();
          break;
        case 'exportVideo':
          if (callbacks.exportVideoWithFileSelection) callbacks.exportVideoWithFileSelection();
          break;
        case 'exportAudioClipboard':
          if (callbacks.exportAudioToClipboard) callbacks.exportAudioToClipboard();
          break;
        case 'exportDefault':
          if (callbacks.exportDefault) callbacks.exportDefault();
          break;
        case 'fullscreen':
          toggleFullscreen();
          break;
        case 'deleteClip':
          if (callbacks.confirmAndDeleteClip) callbacks.confirmAndDeleteClip();
          break;
        case 'setTrimStart':
          setTrimPoint('start');
          break;
        case 'setTrimEnd':
          setTrimPoint('end');
          break;
        case 'focusTitle':
          elements.clipTitle.focus();
          break;
        case 'toggleFavorite':
          // held key would flip it back and forth
          if (!e.repeat && callbacks.toggleFavorite) callbacks.toggleFavorite();
          break;
        default:
          break;
      }
    } else {
      if (!state.gridNavigationEnabled && callbacks.enableGridNavigation) {
        callbacks.enableGridNavigation();
      }
      
      switch (action) {
        case 'playPause':
          if (callbacks.openCurrentGridSelection) callbacks.openCurrentGridSelection();
          break;
        case 'skipBackward':
          if (callbacks.moveGridSelection) callbacks.moveGridSelection('left');
          break;
        case 'skipForward':
          if (callbacks.moveGridSelection) callbacks.moveGridSelection('right');
          break;
        case 'volumeUp':
          if (callbacks.moveGridSelection) callbacks.moveGridSelection('up');
          break;
        case 'volumeDown':
          if (callbacks.moveGridSelection) callbacks.moveGridSelection('down');
          break;
        case 'closePlayer':
          if (callbacks.disableGridNavigation) callbacks.disableGridNavigation();
          break;
        case 'exportDefault':
          if (callbacks.openCurrentGridSelection) callbacks.openCurrentGridSelection();
          break;
        default:
          break;
      }
    }
  }
}

function isShareModalOpen() {
  const shareModal = document.getElementById('clip-share-modal');
  return Boolean(shareModal && shareModal.classList.contains('is-open'));
}

async function flushPendingClipEdits({ clipName, oldCustomName, titleValue, flushTitle = true }) {
  if (!clipName) return;

  const pendingTasks = [];

  if (flushTitle && callbacks.clearSaveTitleTimeout) {
    callbacks.clearSaveTitleTimeout();
  }

  if (flushTitle && callbacks.saveTitleChange) {
    pendingTasks.push(
      Promise.resolve(
        callbacks.saveTitleChange(clipName, oldCustomName || "", titleValue || "", true)
      )
    );
  }

  if (debouncedSaveSpeed.hasPending && debouncedSaveSpeed.hasPending()) {
    const pendingSpeedArgs = debouncedSaveSpeed.getPendingArgs ? debouncedSaveSpeed.getPendingArgs() : null;
    if (pendingSpeedArgs && pendingSpeedArgs[0] === clipName) {
      pendingTasks.push(Promise.resolve(debouncedSaveSpeed.flush()));
    }
  }

  if (debouncedSaveVolume.hasPending && debouncedSaveVolume.hasPending()) {
    const pendingVolumeArgs = debouncedSaveVolume.getPendingArgs ? debouncedSaveVolume.getPendingArgs() : null;
    if (pendingVolumeArgs && pendingVolumeArgs[0] === clipName) {
      pendingTasks.push(Promise.resolve(debouncedSaveVolume.flush()));
    }
  }

  if (saveTrimTimeout && pendingTrimSave && pendingTrimSave.clipName === clipName) {
    clearTimeout(saveTrimTimeout);
    saveTrimTimeout = null;
    const trimSave = pendingTrimSave;
    pendingTrimSave = null;
    pendingTasks.push(persistTrimSave(trimSave));
  }

  if (pendingTasks.length === 0) return;

  const results = await Promise.allSettled(pendingTasks);
  results.forEach((result) => {
    if (result.status === 'rejected') {
      logger.error(`Failed to flush pending edits for ${clipName}:`, result.reason);
    }
  });
}

async function closePlayer() {
  if (window.justFinishedDragging) {
    return;
  }

  // backdrop click, Escape, delete all land here; label for perf traces
  if (window.__perf && window.__perf.interaction) window.__perf.interaction('close-clip');

  if (callbacks.logCurrentWatchSession) {
    callbacks.logCurrentWatchSession();
  }

  // where playback stopped, for the library's watched mark. read before the frame engine and the
  // video are released
  const stoppedAt = elements.videoPlayer.currentTime;
  const clipLength = elements.videoPlayer.duration;

  document.removeEventListener("keydown", handleKeyPress);
  document.removeEventListener("keyup", handleKeyRelease);
  setVolumeSource({ source: 'default' });
  audioScrub.release();
  frameEngine.closeClip();

  const originalName = state.currentClip ? state.currentClip.originalName : null;
  const oldCustomName = state.currentClip ? state.currentClip.customName : null;
  const newCustomName = elements.clipTitle.value;

  try {
    await flushPendingClipEdits({
      clipName: originalName,
      oldCustomName,
      titleValue: newCustomName,
      flushTitle: true
    });
  } catch (error) {
    logger.error("Error saving title on close:", error);
  }

  if (ambientGlowManager) {
    ambientGlowManager.stop();
  }

  elements.playerOverlay.style.display = "none";
  elements.fullscreenPlayer.style.display = "none";
  document.body.classList.remove('player-open');

  // signals any in-flight multi-track init for this clip to discard itself
  // instead of attaching to a closed player
  clipOpenGeneration += 1;

  if (activeAudioTracksManager) {
    try { activeAudioTracksManager.dispose(); } catch (err) { logger.warn(`[audio-tracks] dispose failed: ${err.message}`); }
    activeAudioTracksManager = null;
  }
  if (singleTrackMixer) {
    singleTrackMixer.dispose();
    singleTrackMixer = null;
  }
  if (elements.audioTracksPanel) {
    elements.audioTracksPanel.classList.add('hidden');
  }
  if (elements.volumeSlider) {
    elements.volumeSlider.style.display = '';
  }

  await releaseVideoElement();

  if (elements.clipTitle) {
    elements.clipTitle.value = "";
  }

  if (originalName) {
    if (callbacks.updateClipDisplay) callbacks.updateClipDisplay(originalName);
    // before the gamepad ring below (200 ms), so the card it lands on is mounted and on screen.
    // the card may be in a windowed row and not mounted yet, the library handles that
    setTimeout(() => {
      if (callbacks.revealClip) callbacks.revealClip(originalName, stoppedAt, clipLength);
    }, 50);
  }

  state.currentClip = null;
  if (state.currentCleanup) {
    state.currentCleanup();
    state.currentCleanup = null;
  }

  clearInterval(state.discordPresenceInterval);
  if (callbacks.updateDiscordPresence) {
    callbacks.updateDiscordPresence('Browsing clips', `Total: ${state.currentClipList.length}`);
  }

  if (state.gamepadManager && state.gamepadManager.isGamepadConnected() && callbacks.getVisibleClips && callbacks.getVisibleClips().length > 0) {
    setTimeout(() => {
      if (callbacks.enableGridNavigation) callbacks.enableGridNavigation(originalName);
    }, 200);
  }
}

/**
 * @param {string} originalName
 * @returns {Promise<Object|null>}
 */
async function preloadClipData(originalName) {
  const cached = state.clipDataCache.get(originalName);
  if (cached && (Date.now() - cached.timestamp) < state.CACHE_EXPIRY_MS) {
    // Still kick off audio warming in case it wasn't done on the previous
    // hover (e.g. cache hit from a fresh page-load without audio warming).
    warmAudioTracksForHover(originalName, cached.data?.clipInfo).catch(() => {});
    return cached.data;
  }

  try {
    // Preload in parallel
    const [clipInfo, trimData, clipTags, thumbnailPath] = await Promise.all([
      ipcRenderer.invoke("get-clip-info", originalName),
      ipcRenderer.invoke("get-trim", originalName),
      ipcRenderer.invoke("get-clip-tags", originalName),
      ipcRenderer.invoke("get-thumbnail-path", originalName)
    ]);

    const data = { clipInfo, trimData, clipTags, thumbnailPath };
    state.clipDataCache.set(originalName, { data, timestamp: Date.now() });

    if (state.clipDataCache.size > 50) {
      const oldestKey = state.clipDataCache.keys().next().value;
      state.clipDataCache.delete(oldestKey);
    }

    // fire-and-forget, has its own LRU cap + dedup so safe on every hover
    warmAudioTracksForHover(originalName, clipInfo).catch(() => {});

    return data;
  } catch (error) {
    logger.warn(`[Preload] Failed to preload ${originalName}:`, error.message);
    return null;
  }
}

// Multi-track clips: per-track AAC decoder warmup is the biggest open-time
// cost (~200ms waiting for all <audio> elements to reach readyState>=2).
// Warmed during hover instead: extract tracks, create hidden <audio> elements
// adopt them in AudioTracksManager.init on click. LRU cap evicts oldest clip.
//
// Entry shape: { audioEls: Map<ordinal, HTMLAudioElement>
//                trackMetas: Array, warmedAt: number
//                pending: Promise<void> }

const audioWarmCache = new Map();
const AUDIO_WARM_CAP = 3;

function warmCacheEvict(originalName) {
  const entry = audioWarmCache.get(originalName);
  if (!entry) return;
  audioWarmCache.delete(originalName);
  for (const audioEl of entry.audioEls.values()) {
    try { audioEl.pause(); } catch (_) {}
    try { audioEl.removeAttribute('src'); audioEl.load(); } catch (_) {}
    if (audioEl.parentNode) audioEl.parentNode.removeChild(audioEl);
  }
}

function warmCacheEnforceCap() {
  while (audioWarmCache.size > AUDIO_WARM_CAP) {
    // Map iteration order is insertion order, so oldest first
    const oldest = audioWarmCache.keys().next().value;
    if (!oldest) break;
    warmCacheEvict(oldest);
  }
}

/**
 * Idempotent, repeated hovers don't re-warm; returns the pending promise if
 * warming for this clip is already in flight.
 */
async function warmAudioTracksForHover(originalName, clipInfo) {
  const tracks = Array.isArray(clipInfo?.audioTracks) ? clipInfo.audioTracks : [];
  if (tracks.length <= 1) return;
  const existing = audioWarmCache.get(originalName);
  if (existing) {
    // refresh LRU position without retriggering work
    audioWarmCache.delete(originalName);
    audioWarmCache.set(originalName, existing);
    return existing.pending;
  }

  // reserve slot eagerly so concurrent hovers dedup
  const entry = {
    audioEls: new Map(),
    trackMetas: [],
    warmedAt: Date.now(),
    pending: null
  };
  audioWarmCache.set(originalName, entry);
  warmCacheEnforceCap();

  entry.pending = (async () => {
    try {
      const extracted = await audioTrackSources(originalName, clipInfo);
      if (!Array.isArray(extracted) || extracted.length === 0) {
        warmCacheEvict(originalName);
        return;
      }
      // cache may have been evicted while extract was running
      if (!audioWarmCache.has(originalName)) return;

      entry.trackMetas = extracted.map((e) => {
        const meta = tracks.find((t) => t.ordinal === e.ordinal) || {};
        return {
          ordinal: e.ordinal,
          streamIndex: e.streamIndex,
          path: e.path,
          src: e.src,
          name: meta.name || `Track ${e.ordinal + 1}`,
          channels: meta.channels || null
        };
      });

      for (const m of entry.trackMetas) {
        const audioEl = document.createElement('audio');
        audioEl.preload = 'auto';
        audioEl.src = m.src || `file://${m.path.replace(/\\/g, '/')}`;
        audioEl.style.display = 'none';
        audioEl.volume = 1;
        audioEl.dataset.warmedClip = originalName;
        audioEl.dataset.warmedOrdinal = String(m.ordinal);
        document.body.appendChild(audioEl);
        entry.audioEls.set(m.ordinal, audioEl);
      }
    } catch (err) {
      logger.warn(`[audio-warm] failed for ${originalName}: ${err.message}`);
      warmCacheEvict(originalName);
    }
  })();

  return entry.pending;
}

/**
 * one source per audio stream, the shape extract-audio-tracks returns: MediaSource urls read
 * straight from the clip when it allows (mse-audio.js), the extracted .m4a files otherwise
 * @returns {Promise<Array<{ordinal: number, streamIndex: number, src?: string, path?: string}>>}
 */
async function audioTrackSources(originalName, clipInfo) {
  const tracks = Array.isArray(clipInfo?.audioTracks) ? clipInfo.audioTracks : [];
  const clipPath = path.join(state.clipLocation || '', originalName);
  if (state.clipLocation && mseAudio.canStream(clipPath, tracks, clipInfo?.format?.duration)) {
    try {
      const urls = await mseAudio.trackUrls(clipPath, tracks.map((t) => t.streamIndex));
      if (urls) return tracks.map((t, i) => ({ ordinal: t.ordinal, streamIndex: t.streamIndex, src: urls[i] }));
    } catch (err) {
      logger.warn(`[${originalName}] streaming audio tracks failed, extracting instead: ${err.message}`);
    }
  }
  return ipcRenderer.invoke('extract-audio-tracks', originalName);
}

/**
 * Removes and returns the warm entry, or null. Caller takes ownership of the
 * audio elements: adopt into a manager or tear down.
 */
function takeWarmAudioTracks(originalName) {
  const entry = audioWarmCache.get(originalName);
  if (!entry) return null;
  audioWarmCache.delete(originalName);
  return entry;
}

/**
 * @param {Object} clip
 * @param {HTMLElement} clipElement
 */
async function handleMouseEnter(clip, clipElement) {
  preloadClipData(clip.originalName).catch(() => {});

  const clipGlowManager = getClipGlowManager();
  if (clipGlowManager) {
    clipGlowManager.show(clipElement);
  }

  if (clipElement.classList.contains("video-preview-disabled")) return;

  cleanupVideoPreview();

  const currentPreviewContext = {};
  state.activePreview = currentPreviewContext;

  state.previewCleanupTimeout = setTimeout(async () => {
    if (state.activePreview !== currentPreviewContext) return;

    try {
      const trimData = await ipcRenderer.invoke("get-trim", clip.originalName);
      const clipInfo = await ipcRenderer.invoke("get-clip-info", clip.originalName);

      if (state.activePreview !== currentPreviewContext) return;

      let startTime;
      if (trimData) {
        startTime = trimData.start;
      } else {
        startTime = clipInfo.format.duration > 40 ? clipInfo.format.duration / 2 : 0;
      }

      if (state.activePreview !== currentPreviewContext) return;

      const currentPreviewVolume = document.getElementById('previewVolumeSlider')?.value ?? state.settings?.previewVolume ?? 0.1;

      videoElement = document.createElement("video");
      videoElement.src = `file://${path.join(state.clipLocation, clip.originalName)}`;
      videoElement.volume = currentPreviewVolume;
      videoElement.loop = true;
      videoElement.preload = "metadata";
      videoElement.style.zIndex = "1";

      const mediaContainer = clipElement.querySelector(".clip-item-media-container");
      const imgElement = mediaContainer.querySelector("img");

      videoElement.poster = imgElement.src;

      currentPreviewContext.videoElement = videoElement;
      currentPreviewContext.imgElement = imgElement;

      videoElement.addEventListener('loadedmetadata', () => {
        if (state.activePreview !== currentPreviewContext || !clipElement.matches(':hover')) {
          cleanupVideoPreview();
          return;
        }

        imgElement.style.display = "none";
        videoElement.currentTime = startTime;
        videoElement.play().then(() => {
          // glow samples the playing video instead of the static thumbnail
          const clipGlowManager = getClipGlowManager();
          if (clipGlowManager) {
            clipGlowManager.updateSource(videoElement);
          }
        }).catch((error) => {
          if (error.name !== "AbortError") {
            logger.error("Error playing video:", error);
          }
          cleanupVideoPreview();
        });
      });

      mediaContainer.appendChild(videoElement);
    } catch (error) {
      logger.error("Error setting up preview:", error);
      cleanupVideoPreview();
    }
  }, 100);
}

/**
 * @param {Object} clip
 */
async function exportClipFromContextMenu(clip) {
  try {
    const clipInfo = await ipcRenderer.invoke("get-clip-info", clip.originalName);
    const trimData = await ipcRenderer.invoke("get-trim", clip.originalName);
    const start = trimData ? trimData.start : 0;
    const end = trimData ? trimData.end : clipInfo.format.duration;
    const volume = await loadVolume(clip.originalName);
    const speed = await loadSpeed(clip.originalName);

    if (callbacks.showExportProgress) {
      callbacks.showExportProgress(0, 100);
    }

    const result = await ipcRenderer.invoke(
      "export-trimmed-video",
      clip.originalName,
      start,
      end,
      volume,
      speed
    );
    if (result.success) {
      logger.info("Clip exported successfully:", result.path);
      if (callbacks.showExportProgress) {
        callbacks.showExportProgress(100, 100, true); // context menu export always goes to clipboard
      }
    } else {
      throw new Error(result.error);
    }
  } catch (error) {
    logger.error("Error exporting clip:", error);
    if (callbacks.showCustomAlert) {
      await callbacks.showCustomAlert(`Failed to export clip. Error: ${error.message}`);
    }
  }
}

/**
 * Used when the clip probe comes back empty; old path let the open run on
 * and surfaced a null-property error instead.
 */
function abortOpenUnreadable(originalName, customName) {
  elements.playerOverlay.style.display = "none";
  elements.fullscreenPlayer.style.display = "none";
  document.body.classList.remove('player-open');
  if (callbacks.isBenchmarkMode || !callbacks.showCustomAlert) return;
  const name = customName || originalName;
  callbacks.showCustomAlert(`Error opening clip: "${name}" could not be read, it may be corrupted or still recording.`);
}

/** the file was deleted, renamed or moved outside the app after the grid listed it; main drops the card */
function abortOpenMissing(originalName, customName) {
  elements.playerOverlay.style.display = "none";
  elements.fullscreenPlayer.style.display = "none";
  document.body.classList.remove('player-open');
  if (callbacks.isBenchmarkMode || !callbacks.showCustomAlert) return;
  const name = customName || originalName;
  callbacks.showCustomAlert(`Clip not found: "${name}" was moved, renamed or deleted outside Setsu.`);
}

/**
 * @param {string} originalName
 * @param {string} customName
 */
async function openClip(originalName, customName) {
  // later async work checks this against clipOpenGeneration before mutating shared state
  clipOpenGeneration += 1;
  const openGen = clipOpenGeneration;
  logger.info(`Opening clip: ${originalName} (gen=${openGen})`);

  const timings = {};
  const startTime = performance.now();
  const mark = (name) => {
    timings[name] = performance.now() - startTime;
    if (callbacks.isBenchmarkMode) {
      logger.info(`[TIMING] ${name}: ${timings[name].toFixed(1)}ms`);
    }
  };
  mark('start');

  const previousClip = state.currentClip ? { ...state.currentClip } : null;
  if (previousClip && previousClip.originalName !== originalName) {
    await flushPendingClipEdits({
      clipName: previousClip.originalName,
      oldCustomName: previousClip.customName,
      titleValue: elements.clipTitle ? elements.clipTitle.value : previousClip.customName,
      flushTitle: true
    });
  }

  cleanupVideoPreview();

  // Ensure grid glow is cleared when opening a clip
  const clipGlowManager = getClipGlowManager();
  if (clipGlowManager) {
    clipGlowManager.hide();
  }
  
  state.elapsedTime = 0;

  state.isAutoResetDisabled = false;
  state.wasLastSeekManual = false;

  if (callbacks.logCurrentWatchSession) {
    await callbacks.logCurrentWatchSession();
  }
  mark('logSession');

  if (state.currentCleanup) {
    state.currentCleanup();
    state.currentCleanup = null;
  }

  if (activeAudioTracksManager) {
    try { activeAudioTracksManager.dispose(); } catch (err) { logger.warn(`[audio-tracks] dispose failed: ${err.message}`); }
    activeAudioTracksManager = null;
  }
  if (singleTrackMixer) {
    singleTrackMixer.dispose();
    singleTrackMixer = null;
  }
  if (elements.audioTracksPanel) {
    elements.audioTracksPanel.classList.add('hidden');
  }
  if (elements.volumeSlider) {
    elements.volumeSlider.style.display = '';
  }

  if (callbacks.initializeVolumeControls) {
    callbacks.initializeVolumeControls();
  }
  elements.loadingOverlay.style.display = "none";
  // clear a lingering darkener state from a clip closed before it played
  elements.loadingOverlay.classList.remove('thumbnail-backdrop');

  let thumbnailOverlay = document.getElementById('thumbnail-overlay');
  if (!thumbnailOverlay) {
    thumbnailOverlay = document.createElement('img');
    thumbnailOverlay.id = 'thumbnail-overlay';
    thumbnailOverlay.style.position = 'absolute';
    thumbnailOverlay.style.top = '0';
    thumbnailOverlay.style.left = '0';
    thumbnailOverlay.style.width = '100%';
    thumbnailOverlay.style.height = '100%';
    thumbnailOverlay.style.objectFit = 'contain';
    elements.videoPlayer.parentElement.appendChild(thumbnailOverlay);
  }

  logger.info(`[${originalName}] Setting up thumbnail overlay`);
  elements.videoPlayer.style.opacity = '0';

  // show player overlay immediately with thumbnail while video loads in the background
  elements.playerOverlay.style.display = "block";
  elements.fullscreenPlayer.style.display = "block";
  document.body.classList.add('player-open');
  mark('playerVisibleEarly');

  let clipInfo, trimData, clipTags, thumbnailPath;
  // volume/speed/layers/track state all arrive in the same round trip
  // so later stages never touch IPC again
  let openState = null;
  const cachedData = callbacks.getCachedClipData ? await callbacks.getCachedClipData(originalName) : null;

  if (cachedData) {
    clipInfo = cachedData.clipInfo;
    trimData = cachedData.trimData;
    clipTags = cachedData.clipTags;
    thumbnailPath = cachedData.thumbnailPath;
    mark('usedCachedData');
    logger.info(`[${originalName}] Using preloaded cached data`);
  } else {
    // single batched IPC: one round trip instead of ~9 handles over several await waves
    logger.info(`[${originalName}] Loading clip data (not cached)...`);
    try {
      const openStatePromise = ipcRenderer.invoke("get-clip-open-state", originalName);
      // batch can include a first-time ffprobe (~250ms); thumbnail lookup is just
      // fs.access, so run separately and paint the low-res placeholder right away
      // instead of waiting on the probe (else the hover-warmed video starts first)
      try {
        const earlyThumb = await (callbacks.getThumbnailPath
          ? callbacks.getThumbnailPath(originalName)
          : ipcRenderer.invoke("get-thumbnail-path", originalName));
        if (earlyThumb && openGen === clipOpenGeneration) {
          thumbnailOverlay.src = `file://${earlyThumb}`;
          thumbnailOverlay.style.display = 'block';
          // plain darkener, no spinner, see #loading-overlay.thumbnail-backdrop;
          // shown explicitly since updatePlayhead isn't running yet for the first clip
          elements.loadingOverlay.classList.add('thumbnail-backdrop');
          elements.loadingOverlay.style.display = 'flex';
        }
      } catch (_) { /* placeholder is cosmetic */ }
      openState = await openStatePromise;
      // the react timeline takes duration, thumbnail and waveform from here
      document.dispatchEvent(new CustomEvent('clip-open-state', { detail: { originalName, openState } }));
      if (openState.clipMissing) {
        abortOpenMissing(originalName, customName);
        return;
      }
      clipInfo = openState.clipInfo;
      trimData = openState.trimData;
      clipTags = openState.clipTags;
      thumbnailPath = openState.thumbnailPath;
      if (!clipInfo) throw new Error('get-clip-open-state returned no clip info');
      mark('fetchedClipData');
    } catch (error) {
      logger.error(`[${originalName}] Error loading clip data:`, error);
      abortOpenUnreadable(originalName, customName);
      return;
    }
  }
  mark('getClipData');

  // hover-preloaded path can carry a null clipInfo too (main swallows a failed
  // probe); without this check the open blew up later with an opaque null-property error
  if (!clipInfo || !clipInfo.format) {
    logger.error(`[${originalName}] No clip info available, aborting open`);
    abortOpenUnreadable(originalName, customName);
    return;
  }

  // kick off track extraction now so the one-time ffmpeg stream-copy (~200-350ms)
  // overlaps the video load/seek below; multi-track init awaits this same promise later
  let earlyExtractPromise = null;
  if (Array.isArray(clipInfo?.audioTracks) && clipInfo.audioTracks.length > 1
      && !audioWarmCache.has(originalName)) {
    earlyExtractPromise = audioTrackSources(originalName, clipInfo);
    earlyExtractPromise.catch(() => {}); // observed where awaited
  }

  if (thumbnailPath) {
    thumbnailOverlay.src = `file://${thumbnailPath}`;
    thumbnailOverlay.style.display = 'block';
    elements.loadingOverlay.classList.add('thumbnail-backdrop');
    elements.loadingOverlay.style.display = 'flex';
    logger.info(`[${originalName}] Thumbnail loaded: ${thumbnailPath}`);
  } else {
    logger.warn(`[${originalName}] No thumbnail path found`);
  }

  if(elements.videoPlayer.src) {
    logger.info(`[${originalName}] Cleaning up previous video`);
    elements.videoPlayer.pause();
    // load() after removing src causes MEDIA_ERR_SRC_NOT_SUPPORTED, new src set below
    elements.videoPlayer.removeAttribute('src');
  }
  mark('cleanupPrevious');

  logger.info(`[${originalName}] Clip data ready. Duration: ${clipInfo?.format?.duration}, Trim: ${trimData ? 'Yes' : 'No'}, Tags: ${clipTags?.length || 0}`);

  state.currentClip = { originalName, customName, tags: clipTags, fps: clipInfo.fps || null };

  if (elements.clipTitle) {
    elements.clipTitle.value = customName || path.basename(originalName, path.extname(originalName));
    elements.clipTitle.dataset.originalName = originalName;
  }

  // Set up trim points before video loads
  if (trimData) {
    state.trimStartTime = trimData.start;
    state.trimEndTime = trimData.end;
    state.initialPlaybackTime = trimData.start;
    logger.info(`[${originalName}] Using trim data - Start: ${state.trimStartTime}, End: ${state.trimEndTime}, Initial: ${state.initialPlaybackTime}`);
  } else {
    state.trimStartTime = 0;
    state.trimEndTime = clipInfo.format.duration;
    state.initialPlaybackTime = clipInfo.format.duration > 40 ? clipInfo.format.duration / 2 : 0;
    logger.info(`[${originalName}] No trim data - Start: ${state.trimStartTime}, End: ${state.trimEndTime}, Initial: ${state.initialPlaybackTime}`);
  }
  lastTrim = { clip: originalName, start: state.trimStartTime, end: state.trimEndTime };

  logger.info(`[${originalName}] Setting up video load promise...`);
  const videoLoadPromise = new Promise((resolve, reject) => {
    let isMetadataLoaded = false;
    let isSeeked = false;
    let timeoutId;

    const checkComplete = () => {
      if (isMetadataLoaded && isSeeked) {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        logger.info(`[${originalName}] Video load promise resolved - metadata and seek complete`);
        resolve();
      }
    };

    const loadHandler = () => {
      isMetadataLoaded = true;
      logger.info(`[${originalName}] Video metadata loaded - duration: ${elements.videoPlayer.duration}, readyState: ${elements.videoPlayer.readyState}`);
      updateTrimControls();
      
      logger.info(`[${originalName}] Attempting to seek to time: ${state.initialPlaybackTime} (duration: ${elements.videoPlayer.duration})`);
      const oldTime = elements.videoPlayer.currentTime;
      elements.videoPlayer.currentTime = state.initialPlaybackTime;

      setTimeout(() => {
        logger.info(`[${originalName}] After seek attempt - oldTime: ${oldTime}, currentTime: ${elements.videoPlayer.currentTime}, target: ${state.initialPlaybackTime}`);
      }, 50);
      
      elements.videoPlayer.removeEventListener('loadedmetadata', loadHandler);
      checkComplete();
    };

    const seekHandler = () => {
      isSeeked = true;
      logger.info(`[${originalName}] Video seek completed to time: ${elements.videoPlayer.currentTime}`);
      elements.videoPlayer.removeEventListener('seeked', seekHandler);
      checkComplete();
    };

    const errorHandler = (e) => {
      const mediaError = elements.videoPlayer.error;
      const errorCode = mediaError ? mediaError.code : 'unknown';
      const errorMessage = mediaError ? mediaError.message : 'Unknown error';

      // code 1 (MEDIA_ERR_ABORTED): we intentionally aborted (clip switch/close)
      if (errorCode === 1) {
        logger.info(`[${originalName}] Video loading aborted (intentional)`);
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        elements.videoPlayer.removeEventListener('loadedmetadata', loadHandler);
        elements.videoPlayer.removeEventListener('seeked', seekHandler);
        elements.videoPlayer.removeEventListener('error', errorHandler);
        reject(createAbortError('Video loading aborted'));
        return;
      }

      if (isIntentionalSourceResetError(errorCode, errorMessage)) {
        logger.info(`[${originalName}] Ignoring load error from intentional source reset`);
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        elements.videoPlayer.removeEventListener('loadedmetadata', loadHandler);
        elements.videoPlayer.removeEventListener('seeked', seekHandler);
        elements.videoPlayer.removeEventListener('error', errorHandler);
        reject(createAbortError('Video source reset'));
        return;
      }

      logger.error(`[${originalName}] Video error during loading - Code: ${errorCode}, Message: ${errorMessage}`);
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      elements.videoPlayer.removeEventListener('loadedmetadata', loadHandler);
      elements.videoPlayer.removeEventListener('seeked', seekHandler);
      elements.videoPlayer.removeEventListener('error', errorHandler);
      reject(new Error(`Video error (code ${errorCode}): ${errorMessage}`));
    };

    timeoutId = setTimeout(() => {
      logger.error(`[${originalName}] Video load timeout after 15 seconds`);
      elements.videoPlayer.removeEventListener('loadedmetadata', loadHandler);
      elements.videoPlayer.removeEventListener('seeked', seekHandler);
      elements.videoPlayer.removeEventListener('error', errorHandler);
      elements.videoPlayer.removeEventListener('playing', playHandler);
      reject(new Error('Video load timeout'));
    }, 15000);

    elements.videoPlayer.addEventListener('loadedmetadata', loadHandler);
    elements.videoPlayer.addEventListener('seeked', seekHandler);
    elements.videoPlayer.addEventListener('error', errorHandler);

    logger.info(`[${originalName}] Setting video source: ${path.join(state.clipLocation, originalName)}`);
    elements.videoPlayer.src = `file://${path.join(state.clipLocation, originalName)}`;
    frameEngine.openClip(path.join(state.clipLocation, originalName));

    if (elements.videoPlayer.readyState >= 2) {
       logger.info(`[${originalName}] Video ready state is ${elements.videoPlayer.readyState}, forcing events manually`);
       // metadata event won't refire if readyState is already past it
       if (!isMetadataLoaded) loadHandler();
    }

  });

  try {
    mark('beforeLoadPromise');
    await videoLoadPromise;
    mark('afterLoadPromise');

    // already fetched in the open-state batch unless served from the hover cache
    const [volumeDetail, loadedSpeed] = openState
      ? [openState.volumeDetail || { volume: openState.volume, source: 'default' }, openState.speed]
      : await Promise.all([
          loadVolumeDetail(originalName),
          loadSpeed(originalName)
        ]);

    const audioTracks = Array.isArray(clipInfo?.audioTracks) ? clipInfo.audioTracks : [];
    // a matched gain on a multi-track clip goes onto each unset track instead of the master,
    // so a track with its own saved level keeps it
    const matchedOnTracks = audioTracks.length > 1 && volumeDetail.source === 'normalized';

    // apply clip-specific volume/speed so prior clip's state does not leak
    const volumeMin = elements.volumeSlider ? Number(elements.volumeSlider.min) : 0;
    const volumeMax = elements.volumeSlider ? Number(elements.volumeSlider.max) : 2;
    const loadedVolume = matchedOnTracks ? 1 : Number(volumeDetail.volume);
    const normalizedVolume = Number.isFinite(loadedVolume) ? loadedVolume : 1;
    // matched gains can pass the slider's 2x; the slider shows the clamp, the gain node gets the real value
    const targetVolume = volumeDetail.source === 'normalized'
      ? Math.max(normalizedVolume, volumeMin)
      : Math.min(Math.max(normalizedVolume, volumeMin), volumeMax);

    updateVolumeSlider(Math.min(targetVolume, volumeMax));
    if (state.audioContext || targetVolume !== 1) {
      setupAudioContext();
      state.gainNode.gain.setValueAtTime(targetVolume, state.audioContext.currentTime);
    }
    setVolumeSource(volumeDetail);

    const speedMin = elements.speedSlider ? Number(elements.speedSlider.min) : 0.5;
    const speedMax = elements.speedSlider ? Number(elements.speedSlider.max) : 2;
    const normalizedSpeed = Number.isFinite(Number(loadedSpeed)) ? Number(loadedSpeed) : 1;
    const targetSpeed = Math.min(Math.max(normalizedSpeed, speedMin), speedMax);

    elements.videoPlayer.playbackRate = targetSpeed;
    updateSpeedSlider(targetSpeed);
    updateSpeedText(targetSpeed);
    
    mark('afterVolumeSpeed');
    
    // multi-track clips: extract each stream to its own .m4a, mute the <video>
    // build a per-track audio graph. Awaited before play(), a brief delay beats
    // playing the wrong (native default) track for a second then swapping it out
    if (audioTracks.length > 1) {
      try {
        setupAudioContext();
        // adopt hover-warmed entry if present: skips the extract IPC and <audio>
        // creation, and _waitForReady resolves near-instantly since decoders are
        // already past readyState>=2
        const warm = takeWarmAudioTracks(originalName);
        const extractedPromise = warm && warm.trackMetas.length > 0
          ? Promise.resolve(warm.trackMetas.map((m) => ({
              ordinal: m.ordinal,
              streamIndex: m.streamIndex,
              path: m.path,
              src: m.src
            })))
          : (earlyExtractPromise || audioTrackSources(originalName, clipInfo));
        const [extracted, persisted, globalPrefs] = await Promise.all([
          extractedPromise,
          openState ? Promise.resolve(openState.trackState) : ipcRenderer.invoke('get-track-state', originalName),
          openState ? Promise.resolve(openState.trackPreferences) : ipcRenderer.invoke('get-track-preferences')
        ]);
        if (openGen !== clipOpenGeneration) {
          logger.info(`[${originalName}] Multi-track init aborted (stale gen ${openGen} vs ${clipOpenGeneration})`);
          // warm entry was consumed but won't be used, drop its elements
          if (warm) {
            for (const el of warm.audioEls.values()) {
              try { el.pause(); el.removeAttribute('src'); el.load(); } catch (_) {}
              if (el.parentNode) el.parentNode.removeChild(el);
            }
          }
        } else if (Array.isArray(extracted) && extracted.length > 0) {
          const trackMetas = extracted.map((entry) => {
            const meta = audioTracks.find((t) => t.ordinal === entry.ordinal) || {};
            return {
              ordinal: entry.ordinal,
              streamIndex: entry.streamIndex,
              path: entry.path,
              src: entry.src,
              name: meta.name || `Track ${entry.ordinal + 1}`,
              channels: meta.channels || null
            };
          });
          const manager = new AudioTracksManager({
            videoEl: elements.videoPlayer,
            audioContext: state.audioContext,
            masterGainNode: state.gainNode,
            panelEl: elements.audioTracksPanel,
            onPersistClip: (trackState) => {
              ipcRenderer.invoke('save-track-state', originalName, trackState)
                .catch((err) => logger.warn(`[audio-tracks] save clip failed: ${err.message}`));
            },
            onPersistGlobal: (trackName, patch) => {
              ipcRenderer.invoke('save-track-preferences', trackName, patch)
                .catch((err) => logger.warn(`[audio-tracks] save global failed: ${err.message}`));
            }
          });
          const persistedWithGain = matchedOnTracks
            ? { ...(persisted || {}), normalizedGain: volumeDetail.gain, trackGains: volumeDetail.trackGains || null }
            : persisted;
          await manager.init(trackMetas, persistedWithGain, globalPrefs, warm ? warm.audioEls : null);
          if (openGen !== clipOpenGeneration) {
            logger.info(`[${originalName}] Multi-track init completed too late, disposing (gen ${openGen} vs ${clipOpenGeneration})`);
            try { manager.dispose(); } catch (_) {}
          } else {
            if (activeAudioTracksManager && activeAudioTracksManager !== manager) {
              try { activeAudioTracksManager.dispose(); } catch (_) {}
            }
            activeAudioTracksManager = manager;
            if (elements.volumeSlider) {
              elements.volumeSlider.style.display = 'none';
            }
            if (elements.audioTracksPanel) {
              elements.audioTracksPanel.classList.add('hidden');
            }
            logger.info(`[${originalName}] Multi-track audio initialized with ${trackMetas.length} tracks`);
          }
        }
      } catch (err) {
        logger.error(`[${originalName}] Failed to init multi-track audio:`, err);
      }
    } else if (openGen === clipOpenGeneration && elements.audioTracksPanel) {
      try {
        const globalPrefs = openState ? openState.trackPreferences : await ipcRenderer.invoke('get-track-preferences');
        if (openGen === clipOpenGeneration) {
          if (singleTrackMixer) singleTrackMixer.dispose();
          singleTrackMixer = new SingleTrackMixer({
            panelEl: elements.audioTracksPanel,
            globalPrefs,
            onLevel: setMasterVolumeFromUser,
            // matched loudness when it is on, else unity
            onReset: () => {
              if (loudnessEnabled()) void revertToMatchedVolume();
              else setMasterVolumeFromUser(1);
            },
            onPersistGlobal: (key, patch) => {
              ipcRenderer.invoke('save-track-preferences', key, patch)
                .catch((err) => logger.warn(`[audio-tracks] save global failed: ${err.message}`));
            }
          });
          singleTrackMixer.setLevel(lastMasterVolume, volumeSource.source === 'normalized');
          singleTrackMixer.render();
          if (elements.volumeSlider) elements.volumeSlider.style.display = 'none';
          elements.audioTracksPanel.classList.add('hidden');
        }
      } catch (err) {
        logger.error(`[${originalName}] Failed to init single-track mixer:`, err);
      }
    }
    mark('afterAudioTracks');

    // skipped past (prev/next held down) or closed meanwhile. going on would set presence for the
    // wrong clip, and after a close its play() never starts: 5 s later every one of them hid the
    // player and raised an error alert
    if (openGen !== clipOpenGeneration) throw createAbortError('Clip open superseded');

    startPlayheadLoop();

    if (state.settings?.ambientGlow?.enabled && ambientGlowManager) {
      logger.info(`[${originalName}] Starting ambient glow`);
      ambientGlowManager.start();
    }

    logger.info('Clip tags before Discord update:', clipTags);
    if (!clipTags || !clipTags.includes('Private')) {
      if (callbacks.updateDiscordPresenceForClip) {
        callbacks.updateDiscordPresenceForClip({ originalName, customName, tags: clipTags }, true);
      }
    }

    const currentIndex = state.currentClipList.findIndex(clip => clip.originalName === originalName);
    if (currentIndex !== -1) {
      if (callbacks.updateNavigationButtons) {
        callbacks.updateNavigationButtons();
      }
    }

    if (trimData && !isNaN(state.initialPlaybackTime)) {
      elements.videoPlayer.currentTime = state.initialPlaybackTime;
    }

    mark('beforePlayPromise');
    logger.info(`[${originalName}] Calling videoPlayer.play()`);

    const playPromise = new Promise((resolve, reject) => {
        let playTimeoutId = setTimeout(() => {
            logger.error(`[${originalName}] Play promise timeout - video did not start playing`);
            elements.videoPlayer.removeEventListener('playing', playHandler);
            elements.videoPlayer.removeEventListener('error', errorHandlerPlay);
            reject(new Error('Play promise timeout'));
        }, 5000);

        const playHandler = () => {
            // wait for 'playing' so we don't flash the first frame before the trim-start jump
            elements.videoPlayer.style.opacity = '1';
            const thumbnailOverlay = document.getElementById('thumbnail-overlay');
            if (thumbnailOverlay) {
                thumbnailOverlay.style.display = 'none';
            }
            // placeholder gone, restore normal spinner for later mid-playback buffering
            elements.loadingOverlay.classList.remove('thumbnail-backdrop');

            elements.videoPlayer.removeEventListener('playing', playHandler);
            elements.videoPlayer.removeEventListener('error', errorHandlerPlay);
            clearTimeout(playTimeoutId);
            logger.info(`[${originalName}] Video started playing successfully`);
            resolve();
        };

        const errorHandlerPlay = (e) => {
             const mediaError = elements.videoPlayer.error;
             const errorCode = mediaError ? mediaError.code : 'unknown';
             const errorMessage = mediaError ? mediaError.message : 'Unknown error';

             // code 1 = intentional abort
             if (errorCode === 1) {
                 logger.info(`[${originalName}] Video play aborted (intentional)`);
                 elements.videoPlayer.removeEventListener('playing', playHandler);
                 elements.videoPlayer.removeEventListener('error', errorHandlerPlay);
                 clearTimeout(playTimeoutId);
                 reject(createAbortError('Video play aborted'));
                 return;
             }

             if (isIntentionalSourceResetError(errorCode, errorMessage)) {
                 logger.info(`[${originalName}] Ignoring play error from intentional source reset`);
                 elements.videoPlayer.removeEventListener('playing', playHandler);
                 elements.videoPlayer.removeEventListener('error', errorHandlerPlay);
                 clearTimeout(playTimeoutId);
                 reject(createAbortError('Video source reset during play'));
                 return;
             }

             logger.error(`[${originalName}] Video play error - Code: ${errorCode}, Message: ${errorMessage}`);
             elements.videoPlayer.removeEventListener('playing', playHandler);
             elements.videoPlayer.removeEventListener('error', errorHandlerPlay);
             clearTimeout(playTimeoutId);
             reject(new Error(`Video play error (code ${errorCode}): ${errorMessage}`));
        };

        elements.videoPlayer.addEventListener('playing', playHandler);
        elements.videoPlayer.addEventListener('error', errorHandlerPlay);

        elements.videoPlayer.play().catch(e => {
            // rejection from .play() itself; let the timeout/error event handle
            // it unless AbortError, main promise isn't rejected here
            if (e.name !== 'AbortError') {
                 logger.error(`[${originalName}] videoPlayer.play() rejected:`, e);
            }
        });
    });

    await playPromise;
    mark('afterPlayPromise');

    logger.info(`[${originalName}] Clip opened successfully!`);
    mark('end');

    if (callbacks.isBenchmarkMode) {
      logger.info(`[PERF] Total: ${timings.end.toFixed(1)}ms`);
      // side-channel for the benchmark harness instead of plumbing through the return value
      try {
        const audioTrackCount = Array.isArray(clipInfo?.audioTracks) ? clipInfo.audioTracks.length : 0;
        window.__benchmarkLastOpenTimings = {
          clipName: originalName,
          audioTrackCount,
          timings: { ...timings }
        };
      } catch (_) { /* ignore */ }
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      logger.info(`[${originalName}] Clip open cancelled`);
      return;
    }

    logger.error(`[${originalName}] Error during clip opening:`, error);

    elements.playerOverlay.style.display = "none";
    elements.fullscreenPlayer.style.display = "none";
    document.body.classList.remove('player-open');

    if (!callbacks.isBenchmarkMode) {
      if (callbacks.showCustomAlert) {
        callbacks.showCustomAlert(`Error opening clip: ${error.message}`);
      }
    }
  }
}

async function persistTrimSave(trimSave) {
  await ipcRenderer.invoke(
    "save-trim",
    trimSave.clipName,
    trimSave.trimStartTime,
    trimSave.trimEndTime
  );
  logger.info(`Trim data saved successfully for ${trimSave.clipName}`);

  state.clipDataCache.delete(trimSave.clipName);

  const result = await ipcRenderer.invoke(
    "regenerate-thumbnail-for-trim",
    trimSave.clipName,
    trimSave.trimStartTime
  );

  if (result.success) {
    const clipElement = document.querySelector(
      `.clip-item[data-original-name="${trimSave.clipName}"]`
    );

    if (clipElement) {
      const imgElement = clipElement.querySelector(".clip-item-media-container img");
      if (imgElement) {
        imgElement.src = `file://${result.thumbnailPath}?t=${Date.now()}`;
      }
    }
  }

  if (
    state.currentClip &&
    state.currentClip.originalName === trimSave.clipName &&
    callbacks.updateDiscordPresence
  ) {
    callbacks.updateDiscordPresence('Editing a clip', state.currentClip.customName);
  }
}

// the trim as last saved, so each change can tell the layer store's undo what it replaced
let lastTrim = null;

/** undo puts an older trim back through here */
function setTrim(start, end) {
  const duration = elements.videoPlayer.duration;
  if (!Number.isFinite(duration) || !state.currentClip) return;
  state.trimStartTime = Math.max(0, Math.min(start, duration));
  state.trimEndTime = Math.max(state.trimStartTime, Math.min(end, duration));
  state.isAutoResetDisabled = false;
  updateTrimControls();
  saveTrimChanges();
}

async function saveTrimChanges() {
  const clipToUpdate = state.currentClip ? { ...state.currentClip } : null;

  if (!clipToUpdate) {
    logger.info("No clip to save trim data for");
    return;
  }

  const next = { start: state.trimStartTime, end: state.trimEndTime };
  if (lastTrim && lastTrim.clip === clipToUpdate.originalName && (lastTrim.start !== next.start || lastTrim.end !== next.end)) {
    window.dispatchEvent(new CustomEvent('cliplib:trim-change', {
      detail: { clip: clipToUpdate.originalName, prev: { start: lastTrim.start, end: lastTrim.end } }
    }));
  }
  lastTrim = { clip: clipToUpdate.originalName, ...next };

  if (saveTrimTimeout) {
    clearTimeout(saveTrimTimeout);
  }

  pendingTrimSave = {
    clipName: clipToUpdate.originalName,
    trimStartTime: state.trimStartTime,
    trimEndTime: state.trimEndTime
  };

  saveTrimTimeout = setTimeout(async () => {
    const trimSave = pendingTrimSave;
    pendingTrimSave = null;
    saveTrimTimeout = null;

    if (!trimSave) return;

    try {
      await persistTrimSave(trimSave);
    } catch (error) {
      logger.error("Error saving trim data:", error);
      if (callbacks.showCustomAlert) {
        callbacks.showCustomAlert(`Error saving trim: ${error.message}`);
      }
    }
  }, 500);
}

/**
 * @param {Object} clip
 */
async function resetClipTrimTimes(clip) {
  try {
    if (!callbacks.showCustomConfirm) return;

    const isConfirmed = await callbacks.showCustomConfirm(`Reset trim times for "${clip.customName}"? This will remove any custom start/end points.`);

    if (!isConfirmed) return;

    await ipcRenderer.invoke("delete-trim", clip.originalName);
    logger.info("Trim data reset successfully for:", clip.originalName);

    state.clipDataCache.delete(clip.originalName);

    if (state.currentClip && state.currentClip.originalName === clip.originalName) {
      state.trimStartTime = 0;
      state.trimEndTime = elements.videoPlayer.duration;
      updateTrimControls();
    }

    const result = await ipcRenderer.invoke(
      "regenerate-thumbnail-for-trim",
      clip.originalName,
      0
    );

    if (result.success) {
      const clipElement = document.querySelector(
        `.clip-item[data-original-name="${clip.originalName}"]`
      );

      if (clipElement) {
        const imgElement = clipElement.querySelector(".clip-item-media-container img");
        if (imgElement) {
          imgElement.src = `file://${result.thumbnailPath}?t=${Date.now()}`;
        }
      }
    }

    if (callbacks.showCustomAlert) {
      await callbacks.showCustomAlert("Trim times have been reset successfully.");
    }
  } catch (error) {
    logger.error("Error resetting trim data:", error);
    if (callbacks.showCustomAlert) {
      await callbacks.showCustomAlert(`Error resetting trim times: ${error.message}`);
    }
  }
}

// callback hooks wired up by init()
let callbacks = {
  onPlayerClose: null,
  logCurrentWatchSession: null,
  initializeVolumeControls: null,
  getCachedClipData: null,
  getThumbnailPath: null,
  updateDiscordPresenceForClip: null,
  updateNavigationButtons: null,
  showCustomAlert: null,
  showExportProgress: null,
  showCustomConfirm: null,
  isBenchmarkMode: false,
  updateDiscordPresence: null,
  markEditing: null,
  getActionFromEvent: null,
  navigateToVideo: null,
  exportAudioWithFileSelection: null,    // Called to export audio with file picker
  exportVideoWithFileSelection: null,    // Called to export video with file picker
  exportAudioToClipboard: null,          // Called to export audio to clipboard
  exportDefault: null,                   // Called to export using default settings
  confirmAndDeleteClip: null,            // Called to delete current clip
  toggleFavorite: null,
  enableGridNavigation: null,            // Called to enable grid navigation
  disableGridNavigation: null,
  openCurrentGridSelection: null,
  moveGridSelection: null,
  saveTitleChange: null,
  clearSaveTitleTimeout: null,
  removeClipTitleEditingListeners: null,
  updateClipDisplay: null,
  revealClip: null,
  getVisibleClips: null
};

function init(domElements, callbackOptions = {}) {
  elements = { ...elements, ...domElements };
  callbacks = { ...callbacks, ...callbackOptions };

  if (elements.videoPlayer && elements.ambientGlowCanvas) {
    ambientGlowManager = new AmbientGlowManager(elements.videoPlayer, elements.ambientGlowCanvas);
  }

  clipGlowManager = new ClipGlowManager();
  clipGlowManager.init();

  if (elements.videoPlayer && elements.frameCanvas) frameEngine.attach(elements.videoPlayer, elements.frameCanvas);

  setupEventListeners();
  setInterval(checkDragState, 100);

  logger.info('[VideoPlayer] Module initialized');
}

function setupEventListeners() {
  if (elements.speedSlider) {
    elements.speedSlider.addEventListener("input", (e) => {
      const newSpeed = parseFloat(e.target.value);
      changeSpeed(newSpeed);
    });
  }

  if (elements.speedButton) {
    elements.speedButton.addEventListener("click", () => {
      elements.speedSlider.classList.toggle("collapsed");
      clearTimeout(elements.speedContainer.timeout);
    });
  }

  // speed slider is click-to-expand only, hover-expand removed per design
  if (elements.volumeSlider) {
    elements.volumeSlider.addEventListener("input", (e) => {
      setMasterVolumeFromUser(parseFloat(e.target.value));
    });
  }

  ipcRenderer.on('loudness-measured', (_event, payload) => onLoudnessMeasured(payload));
  // a track level set by hand in the mixer counts as a manual volume too; every track back on its
  // matched level restores the badge
  document.addEventListener('audio-track-custom', () => markVolumeCustom());
  document.addEventListener('audio-tracks-auto', () => {
    if (lastMatchedSource && volumeSource.source !== 'normalized') setVolumeSource(lastMatchedSource);
  });

  if (elements.volumeButton) {
    elements.volumeButton.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      void revertToMatchedVolume();
    });
    elements.volumeButton.addEventListener("click", () => {
      if (mixerActive() && elements.audioTracksPanel) {
        elements.audioTracksPanel.classList.toggle('hidden');
      } else {
        elements.volumeSlider.classList.toggle("collapsed");
        clearTimeout(elements.volumeContainer.timeout);
      }
    });
  }

  if (elements.volumeContainer) {
    elements.volumeContainer.addEventListener("mouseenter", () => {
      clearTimeout(elements.volumeContainer.timeout);
      if (mixerActive()) return; // the mixer popout is click-only
      elements.volumeSlider.classList.remove("collapsed");
    });

    elements.volumeContainer.addEventListener("mouseleave", () => {
      // the mixer stays open until an outside click; mouseleave
      // auto-hide was too aggressive for drag handles/palette interaction
      if (mixerActive()) return;
      elements.volumeContainer.timeout = setTimeout(() => {
        elements.volumeSlider.classList.add("collapsed");
      }, 2000);
    });
  }

  // closes the multi-track panel; mousedown (not click) so it runs before
  // the player-overlay's own close logic on the same gesture
  document.addEventListener('mousedown', (e) => {
    if (!mixerActive()) return;
    const panel = elements.audioTracksPanel;
    if (!panel || panel.classList.contains('hidden')) return;
    if (e.target.closest('#volume-container')) return;
    panel.classList.add('hidden');
  });

  if (elements.videoPlayer) {
    elements.videoPlayer.addEventListener("loadedmetadata", () => {
      startPlayheadLoop();
      updateTimeDisplay();
    });

    elements.videoPlayer.addEventListener("timeupdate", updateTimeDisplay);

    elements.videoPlayer.addEventListener('seeked', function() {
      if (state.pendingFrameStep) {
        state.lastFrameStepTime = performance.now();
        state.pendingFrameStep = false;
        updateVideoDisplay();
      }
    });
  }

  if (elements.progressBarContainer) {
    // near a trim handle while paused: load the scrub audio before the press, the drag may follow
    elements.progressBarContainer.addEventListener("mousemove", (e) => {
      const video = elements.videoPlayer;
      if (!video.paused || !video.duration || state.isDragging) return;
      const rect = elements.progressBarContainer.getBoundingClientRect();
      const at = (e.clientX - rect.left) / rect.width;
      const near = (t) => Math.abs(at - t / video.duration) < 0.04;
      const handle = near(state.trimStartTime) ? state.trimStartTime : near(state.trimEndTime) ? state.trimEndTime : null;
      if (handle !== null) audioScrub.load({ manager: activeAudioTracksManager, around: handle });
    });
    elements.progressBarContainer.addEventListener("mousedown", (e) => {
      const rect = elements.progressBarContainer.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const width = rect.width;
      const clickPercent = x / width;

      state.dragStartX = e.clientX;

      if (Math.abs(clickPercent - state.trimStartTime / elements.videoPlayer.duration) < 0.02) {
        state.isDragging = "start";
      } else if (Math.abs(clickPercent - state.trimEndTime / elements.videoPlayer.duration) < 0.02) {
        state.isDragging = "end";
      }

      if (state.isDragging) {
        state.isDraggingTrim = false;
        trimDragMoved = false;
        if (dragSpring) finishDrag({ snap: true });
        if (elements.videoPlayer.paused) {
          const around = state.isDragging === "start" ? state.trimStartTime : state.trimEndTime;
          audioScrub.start({ setupAudioContext, manager: activeAudioTracksManager, around });
        }
        document.body.classList.add('dragging');
        document.addEventListener("mousemove", handleTrimDrag);
        document.addEventListener("mouseup", endTrimDrag);
      } else {
        state.wasLastSeekManual = true;
        const newTime = clickPercent * elements.videoPlayer.duration;

        if (newTime < state.trimStartTime || newTime > state.trimEndTime) {
          state.isAutoResetDisabled = true;
        }

        if (!frameEngine.show(newTime, { exact: true })) elements.videoPlayer.currentTime = newTime;
      }
    });
  }

  document.addEventListener('fullscreenchange', handleFullscreenChange);
  document.addEventListener('mouseleave', handleFullscreenMouseLeave);

  document.addEventListener("mousedown", () => {
    state.isMouseDown = true;
  });

  document.addEventListener("mouseup", () => {
    state.isMouseDown = false;
    state.isDragging = null;
    state.isDraggingTrim = false;
  });

  const fullscreenButton = document.getElementById("fullscreen-button");
  if (fullscreenButton) {
    fullscreenButton.addEventListener("click", toggleFullscreen);
  }

  if (elements.videoClickTarget) {
    elements.videoClickTarget.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePlayPause();
    });
  }

}

function cleanupVideoPreview() {
  if (state.previewCleanupTimeout) {
    clearTimeout(state.previewCleanupTimeout);
    state.previewCleanupTimeout = null;
  }

  if (state.activePreview && state.activePreview.videoElement) {
    const videoElement = state.activePreview.videoElement;
    videoElement.pause();
    videoElement.removeAttribute('src');
    videoElement.load();
    videoElement.remove();

    if (state.activePreview.imgElement) {
       state.activePreview.imgElement.style.display = "";
    }
  }

  state.activePreview = null;
}

async function releaseVideoElement() {
  if (!elements.videoPlayer) return;

  isReleasingVideoElement = true;
  try {
    elements.videoPlayer.pause();
    elements.videoPlayer.removeEventListener("canplay", handleVideoCanPlay);
    elements.videoPlayer.removeEventListener("progress", updateLoadingProgress);
    elements.videoPlayer.removeEventListener("waiting", showLoadingOverlay);
    elements.videoPlayer.removeEventListener("playing", hideLoadingOverlay);
    elements.videoPlayer.removeEventListener("seeked", handleVideoSeeked);

    elements.videoPlayer.srcObject = null;
    elements.videoPlayer.removeAttribute('src');
    elements.videoPlayer.src = '';
    elements.videoPlayer.load();

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        elements.videoPlayer.removeEventListener('emptied', finish);
        elements.videoPlayer.removeEventListener('abort', finish);
        elements.videoPlayer.removeEventListener('error', finish);
        resolve();
      };

      elements.videoPlayer.addEventListener('emptied', finish, { once: true });
      elements.videoPlayer.addEventListener('abort', finish, { once: true });
      elements.videoPlayer.addEventListener('error', finish, { once: true });

      setTimeout(finish, 250);
    });

    if (elements.tempVideo) {
      elements.tempVideo.pause();
      elements.tempVideo.removeAttribute('src');
      elements.tempVideo.src = '';
      elements.tempVideo.load();
      elements.tempVideo.currentTime = 0;
    }

    if (elements.previewElement) {
      elements.previewElement.style.display = 'none';
    }
  } finally {
    isReleasingVideoElement = false;
  }
}

module.exports = {
  // Initialization
  init,

  // Utility
  debounce,

  // Classes (for external instantiation if needed)
  AmbientGlowManager,
  ClipGlowManager,

  // Managers (access after init)
  getAmbientGlowManager,
  getClipGlowManager,

  // Speed controls
  changeSpeed,
  updateSpeedSlider,
  updateSpeedText,
  showSpeedContainer,
  loadSpeed,

  // Volume controls
  setupAudioContext,
  changeVolume,
  updateVolumeSlider,
  updateVolumeIcon,
  showVolumeContainer,
  loadVolume,
  getActiveAudioTracksManager: () => activeAudioTracksManager,

  // Playback controls
  togglePlayPause,
  showControls,
  hideControls,
  hideControlsInstantly,
  resetControlsTimeout,
  showLoadingOverlay,
  hideLoadingOverlay,

  // Time display
  updateTimeDisplay,
  formatTime,
  formatDuration,

  // Trim controls
  setTrimPoint,
  updateTrimControls,
  updatePlayhead,
  handleTrimDrag,
  endTrimDrag,
  checkDragState,

  // Fullscreen
  toggleFullscreen,
  handleFullscreenChange,
  handleFullscreenMouseLeave,
  isVideoInFullscreen,

  // Frame stepping
  moveFrame,
  frameStep,
  updateVideoDisplay,

  // Skip / navigation
  calculateSkipTime,
  skipTime,

  // Ambient glow
  applyAmbientGlowSettings,

  // Additional functions
  pauseVideoIfPlaying,
  handleVideoSeeked,
  updateLoadingProgress,
  cleanupVideoPreview,
  releaseVideoElement,
  preloadClipData,
  handleMouseEnter,
  exportClipFromContextMenu,
  openClip,
  saveTrimChanges,
  setTrim,
  resetClipTrimTimes,
  closePlayer,
  handleKeyPress,
  handleKeyRelease,
  updatePreview,
  scrubTo,
  playheadDrag,
  frameEngineReady: () => frameEngine.ready(),

  // Volume icons (for external use)
  volumeIcons,

  // DOM elements (for external access after init)
  getElements: () => elements,
};
