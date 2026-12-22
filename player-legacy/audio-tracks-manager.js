/**
 * for mp4 clips with >1 audio stream: builds an N-way Web Audio graph (MediaElementSource+GainNode
 * per track) from hidden <audio> elements over pre-extracted .m4a files, mutes <video>, mirrors
 * play/pause/seek/rate onto it (rAF snaps drift >~60ms), and renders a per-track mixer row.
 */

const logger = require('./logger');

const DRIFT_SNAP_THRESHOLD_SEC = 0.08;
const MIRROR_TICK_INTERVAL_MS = 90;
const COLOR_PALETTE = [
  '#3b82f6', '#f43f5e', '#10b981', '#a855f7',
  '#f59e0b', '#06b6d4', '#ec4899', '#84cc16'
];
const BOOSTED_COLOR = '#f59e0b';
// this install's own default colors, rolled once in main/track-palette.js; COLOR_PALETTE when
// the prefs have none (read failed, or an old main)
const PALETTE_KEY = 'track-palette';
// setsu mix colours by device name (main/mix/looks.js), set by main only while mix is on. a track
// the recorder took from a mix device ("Speakers (Music (Setsu Mix))") starts in that colour
const MIX_KEY = 'mix-colors';
const MIX_ENDPOINT = /\(([^()]+) \((?:Setsu Mix|OpenWave)\)\)\s*$/;
// shown as "Music", still keyed by the full name so earlier picks keep applying
const labelOf = (trackName) => (MIX_ENDPOINT.exec(trackName) || [])[1] || trackName;
const mixColorOf = (prefs, trackName) => {
  const m = MIX_ENDPOINT.exec(trackName);
  const c = m && prefs && prefs[MIX_KEY] && prefs[MIX_KEY].colors && prefs[MIX_KEY].colors[m[1].toLowerCase()];
  return typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : null;
};
const paletteOf = (prefs) => {
  const colors = prefs && prefs[PALETTE_KEY] && prefs[PALETTE_KEY].colors;
  return Array.isArray(colors) && colors.length > 0 && colors.every((c) => /^#[0-9a-f]{6}$/i.test(c)) ? colors : COLOR_PALETTE;
};
const ICON_X = '<svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><line x1="2" y1="2" x2="8" y2="8"/><line x1="8" y1="2" x2="2" y2="8"/></svg>';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Snap to unity (1.0 gain == 100%) within ±5% to give the slider a detent.
const detentSnap = (vol) => Math.abs(vol - 1) < 0.05 ? 1 : Math.round(vol * 100) / 100;
// wait this long after seeking settles before snapping audio; keeps one-shot seeks feeling
// instant, and the 'seeked' listener fast-paths the snap without waiting for the next tick
const SEEK_SETTLE_DELAY_MS = 25;
// coalesces a burst of mid-scrub-drag seeks into one snap
const SEEKED_SNAP_DEBOUNCE_MS = 20;
// "Mix" (first stream in clipdip multi-track recordings) exists only so single-stream players
// can play the clip; here it starts hidden unless a saved global pref restores it
const hiddenByDefault = (trackName) => trackName === 'Mix';
// during ~250ms after play() (or while video.currentTime stalls) the video element is warming up;
// audio racing ahead must be paused, not snapped, since snapping restarts the AAC decoder mid-syllable
const VIDEO_STALL_EPSILON_SEC = 0.0005;

// diagnostic: dumps a per-tick/event trace of the first ~2s of playback; leave false in prod
const TRACE_STARTUP = false;
const TRACE_DURATION_MS = 2500;

class AudioTracksManager {
  constructor({ videoEl, audioContext, masterGainNode, panelEl, onPersistClip, onPersistGlobal }) {
    this.videoEl = videoEl;
    this.audioContext = audioContext;
    this.masterGainNode = masterGainNode;
    this.panelEl = panelEl;
    // per-clip: only volume, keyed by ordinal
    this.onPersistClip = onPersistClip || (() => {});
    // global, keyed by track name: {color, hidden}; applies to every clip with that name
    this.onPersistGlobal = onPersistGlobal || (() => {});

    this.tracks = [];          // [{ ordinal, name, audioEl, sourceNode, gainNode, muted, volume }]
    this.disposed = false;
    this.lastMirrorTick = 0;
    this.lastVideoSeekingTs = 0;   // Timestamp (ms) of the last tick observing video.seeking==true.
    this.wasVideoSeeking = false;  // Tracks transition seeking==true to false.
    // stall detection: tracks whether video.currentTime is actually advancing; if not, video
    // is warming up after play()/seek and audio must not race ahead and get snap-restarted
    this._lastVideoTime = -1;
    this._lastVideoTimeAdvanceTs = 0;
    this._rafId = null;
    this._persistTimer = null;
    this._seekedSnapTimer = null;
    this._onVideoSeeked = null;
    this._traceStartTs = 0;
    this._traceEvtListeners = [];
  }

  _traceActive() {
    return TRACE_STARTUP && this._traceStartTs > 0
      && (performance.now() - this._traceStartTs) < TRACE_DURATION_MS;
  }

  _trace(label, extra) {
    if (!this._traceActive()) return;
    const t = (performance.now() - this._traceStartTs).toFixed(1);
    const v = this.videoEl;
    const base = `[trace +${t}ms] ${label} v.t=${v.currentTime.toFixed(3)} v.paused=${v.paused} v.seeking=${v.seeking} v.muted=${v.muted} v.readyState=${v.readyState}`;
    const audios = this.tracks.map((tr, i) => `a${i}{t=${tr.audioEl.currentTime.toFixed(3)} p=${tr.audioEl.paused} rs=${tr.audioEl.readyState}}`).join(' ');
    // eslint-disable-next-line no-console
    console.log(base + ' ' + audios + (extra ? ' | ' + extra : ''));
  }

  _attachTraceListeners() {
    if (!TRACE_STARTUP) return;
    const v = this.videoEl;
    const wrap = (target, evt) => {
      const h = () => this._trace(`evt ${target === v ? 'video' : 'audio'}:${evt}`);
      target.addEventListener(evt, h);
      this._traceEvtListeners.push({ target, evt, h });
    };
    ['play', 'playing', 'pause', 'seeking', 'seeked', 'waiting', 'stalled', 'canplay', 'timeupdate', 'ratechange'].forEach((e) => wrap(v, e));
    this.tracks.forEach((tr) => {
      ['play', 'playing', 'pause', 'seeking', 'seeked', 'waiting', 'stalled', 'canplay', 'ended'].forEach((e) => {
        const h = () => this._trace(`evt audio[${tr.ordinal}]:${e}`);
        tr.audioEl.addEventListener(e, h);
        this._traceEvtListeners.push({ target: tr.audioEl, evt: e, h });
      });
    });
  }

  /**
   * preloadedAudioEls (warmed on hover) are reused so _waitForReady returns instantly; caller
   * transfers ownership, dispose() tears them down.
   * @param {Array<{ordinal, streamIndex, path, src, name, channels}>} trackMetas
   * @param {{tracks: Object}} persistedState
   * @param {Object} globalPrefs
   * @param {Map<number, HTMLAudioElement>} [preloadedAudioEls]
   */
  async init(trackMetas, persistedState, globalPrefs, preloadedAudioEls) {
    if (!trackMetas || trackMetas.length === 0) return;

    if (this.audioContext.state === 'suspended') {
      try { await this.audioContext.resume(); } catch (_) { /* ignore */ }
    }

    const persisted = (persistedState && persistedState.tracks) || {};
    const prefs = globalPrefs || {};
    this.palette = paletteOf(prefs);
    // loudness-matched gain for tracks without their own level; null when matching is off
    // or the clip has a custom master volume
    this.normalizedGain = Number.isFinite(persistedState?.normalizedGain) ? persistedState.normalizedGain : null;
    // per-track matching: ordinal -> gain, tracks missing from it fall back to the clip gain
    this.trackGains = persistedState?.trackGains || null;

    for (const meta of trackMetas) {
      // prefer a pre-warmed <audio> element from hover: already in DOM, past readyState>=2
      const warm = preloadedAudioEls && preloadedAudioEls.get(meta.ordinal);
      let audioEl;
      if (warm) {
        audioEl = warm;
        delete audioEl.dataset.warmedClip;
        delete audioEl.dataset.warmedOrdinal;
      } else {
        audioEl = document.createElement('audio');
        audioEl.preload = 'auto';
        // a MediaSource url from mse-audio.js, or an extracted file
        audioEl.src = meta.src || `file://${meta.path.replace(/\\/g, '/')}`;
        audioEl.style.display = 'none';
        // intrinsic volume stays 1, gain comes from the GainNode
        audioEl.volume = 1;
        document.body.appendChild(audioEl);
      }

      const sourceNode = this.audioContext.createMediaElementSource(audioEl);
      const gainNode = this.audioContext.createGain();
      // volume layers automate this one, the mixer keeps writing gainNode
      const layerGainNode = this.audioContext.createGain();
      sourceNode.connect(gainNode);
      gainNode.connect(layerGainNode);
      layerGainNode.connect(this.masterGainNode);

      const saved = persisted[meta.ordinal] || {};
      // a saved level of exactly 1 from before the custom flag existed counts as unset
      const custom = Number.isFinite(saved.volume) && (saved.custom === true || saved.volume !== 1);
      const trackName = meta.name || `Track ${meta.ordinal + 1}`;
      const globalPref = prefs[trackName] || {};
      // match:false means leave this track alone (music that is quiet on purpose)
      const leftAlone = globalPref.match === false;
      const normalized = !custom && !leftAlone && this.normalizedGain != null;
      const trueVolume = custom ? saved.volume : (normalized ? this._matchedFor(meta.ordinal) : 1);
      const volume = clamp(trueVolume, 0, 2);
      const muted = !!saved.muted;
      // `hidden` = removed to the floating tray (global pref); `muted` = right-click soft
      // mute, per-clip. Either silences the track.
      const hidden = globalPref.hidden !== undefined ? !!globalPref.hidden : hiddenByDefault(trackName);
      const defaultColor = mixColorOf(prefs, trackName) || this.palette[meta.ordinal % this.palette.length];
      const color = typeof globalPref.color === 'string' && /^#[0-9a-f]{6}$/i.test(globalPref.color)
        ? globalPref.color
        : defaultColor;

      // matched gains above 2x reach the node unclamped; the row shows the clamp
      gainNode.gain.setValueAtTime((hidden || muted) ? 0 : (normalized ? trueVolume : volume), this.audioContext.currentTime);

      this.tracks.push({
        ordinal: meta.ordinal,
        streamIndex: meta.streamIndex,
        name: trackName,
        label: labelOf(trackName),
        channels: meta.channels || null,
        audioEl,
        sourceNode,
        gainNode,
        layerGainNode,
        hidden,
        muted,
        volume,
        // unclamped "true" volume; displayed `volume` is its [0,2] clamp. lets a track pushed
        // below 0 by a shift-drag return to the right level when the group shifts up again (session-local)
        _trueVolume: trueVolume,
        // custom: the user set this track's level, persisted and never overwritten by matching
        custom,
        normalized,
        leftAlone,
        color,
        defaultColor
      });
    }

    // wait for readyState>=2 on all tracks, cuts start-of-clip drift
    await Promise.all(this.tracks.map((t) => this._waitForReady(t.audioEl)));

    // mute original video element, all sound now comes from the track graph
    this.videoEl.muted = true;

    this._renderPanel();
    // saved hand-set levels take the badge off; the open put it on from the clip's volume detail
    this._emitCustomState();
    this._startMirrorLoop();
    this._attachPaletteOutsideClose();
    this._attachSeekFastPath();

    if (TRACE_STARTUP) {
      this._traceStartTs = performance.now();
      this._attachTraceListeners();
      this._trace('init complete (before forceSnap)');
    }

    // sync currentTime + playbackRate up front in case the video already moved
    this._enforceVideoState(performance.now(), true);
  }

  /** fast-path snap on video 'seeked', skips waiting for the ~90ms mirror tick; debounced so a
   * scrub burst collapses to one snap. mirror loop's seekInFlight gate still holds audio during the drag. */
  _attachSeekFastPath() {
    this._onVideoSeeked = () => {
      if (this.disposed) return;
      if (this._seekedSnapTimer) clearTimeout(this._seekedSnapTimer);
      this._seekedSnapTimer = setTimeout(() => {
        this._seekedSnapTimer = null;
        if (this.disposed || !this.videoEl || this.videoEl.seeking) return;
        const videoTime = this.videoEl.currentTime;
        this._trace(`seeked FAST-PATH snap → v.t=${videoTime.toFixed(3)}`);
        for (const t of this.tracks) {
          try { t.audioEl.currentTime = videoTime; } catch (_) { /* ignore */ }
        }
        // reset stall detector: fresh seek means video warms up again at the new position
        this._lastVideoTime = videoTime;
        this._lastVideoTimeAdvanceTs = performance.now();
      }, SEEKED_SNAP_DEBOUNCE_MS);
    };
    this.videoEl.addEventListener('seeked', this._onVideoSeeked);
  }

  _waitForReady(audioEl) {
    return new Promise((resolve) => {
      if (audioEl.readyState >= 2) {
        resolve();
        return;
      }
      const done = () => {
        audioEl.removeEventListener('canplay', done);
        audioEl.removeEventListener('loadeddata', done);
        audioEl.removeEventListener('error', done);
        resolve();
      };
      audioEl.addEventListener('canplay', done);
      audioEl.addEventListener('loadeddata', done);
      audioEl.addEventListener('error', done);
      // safety net, never block forever
      setTimeout(done, 2000);
    });
  }

  /**
   * mirrors video onto every track: freezes audio during/just-after a seek to avoid decoder-seek
   * glitches, snaps once on settle, else only snaps past DRIFT_SNAP_THRESHOLD_SEC drift.
   * @param {number} now
   * @param {boolean} forceSnap - bypass gating, snap immediately
   */
  _enforceVideoState(now, forceSnap) {
    const videoEl = this.videoEl;
    if (!videoEl) return;
    const videoTime = videoEl.currentTime;
    const videoRate = videoEl.playbackRate;
    const videoShouldPlay = !videoEl.paused && !videoEl.ended;
    const videoSeeking = !!videoEl.seeking;

    if (videoSeeking) this.lastVideoSeekingTs = now;
    const sinceSeek = now - this.lastVideoSeekingTs;
    // "in flight": actively seeking, or settled but still within SEEK_SETTLE_DELAY_MS;
    // audio stays frozen (paused, no currentTime writes) in this window
    const seekInFlight = videoSeeking || sinceSeek < SEEK_SETTLE_DELAY_MS;
    const seekJustSettled = this.wasVideoSeeking && !videoSeeking && sinceSeek >= SEEK_SETTLE_DELAY_MS;
    this.wasVideoSeeking = seekInFlight;

    // "stalled": should be playing but currentTime isn't advancing, decoder still warming after
    // play()/seek; pause audio instead of letting it race ahead and get snap-restarted
    const videoAdvanced = videoTime > this._lastVideoTime + VIDEO_STALL_EPSILON_SEC;
    if (videoAdvanced) {
      this._lastVideoTime = videoTime;
      this._lastVideoTimeAdvanceTs = now;
    } else if (this._lastVideoTime < 0) {
      this._lastVideoTime = videoTime;
      this._lastVideoTimeAdvanceTs = now;
    }
    const videoStalled = videoShouldPlay && !videoSeeking
      && (now - this._lastVideoTimeAdvanceTs) > MIRROR_TICK_INTERVAL_MS;

    for (const t of this.tracks) {
      const a = t.audioEl;

      if (a.playbackRate !== videoRate) a.playbackRate = videoRate;
      // tape or keep pitch, layers/speed.ts sets it on the video
      if (a.preservesPitch !== videoEl.preservesPitch) a.preservesPitch = videoEl.preservesPitch;

      if (forceSnap || seekJustSettled) {
        this._trace(`mirror SNAP (force=${!!forceSnap} settled=${seekJustSettled}) ord=${t.ordinal} from a.t=${a.currentTime.toFixed(3)} to v.t=${videoTime.toFixed(3)}`);
        try { a.currentTime = videoTime; } catch (_) { /* ignore */ }
      } else if (!seekInFlight && !videoStalled) {
        // skipped while stalled: snapping audio back just because video hasn't started yet
        // causes the "h-h-h-h-hallo" stutter at clip open
        const drift = a.currentTime - videoTime;
        if (drift > DRIFT_SNAP_THRESHOLD_SEC && videoShouldPlay) {
          // pause briefly instead of snapping (avoids decoder restart); resumes once video catches up
          this._trace(`mirror PAUSE-AHEAD ord=${t.ordinal} drift=${drift.toFixed(3)}`);
          if (!a.paused) a.pause();
          continue;
        }
        if (Math.abs(drift) > DRIFT_SNAP_THRESHOLD_SEC) {
          this._trace(`mirror DRIFT-SNAP ord=${t.ordinal} drift=${drift.toFixed(3)} → v.t=${videoTime.toFixed(3)}`);
          try { a.currentTime = videoTime; } catch (_) { /* ignore */ }
        }
      }

      // pause during seek-in-flight or warmup; otherwise mirror video's play state
      const targetPlay = videoShouldPlay && !seekInFlight && !videoStalled;
      if (targetPlay) {
        if (a.paused) {
          this._trace(`mirror PLAY ord=${t.ordinal} (vSP=${videoShouldPlay} sIF=${seekInFlight} stall=${videoStalled})`);
          const p = a.play();
          if (p && typeof p.catch === 'function') {
            p.catch((err) => {
              if (err && err.name !== 'AbortError') {
                logger.warn(`[audio-tracks] play() rejected ordinal=${t.ordinal}: ${err.message}`);
              }
            });
          }
        }
      } else if (!a.paused) {
        this._trace(`mirror PAUSE ord=${t.ordinal} (vSP=${videoShouldPlay} sIF=${seekInFlight} stall=${videoStalled})`);
        a.pause();
      }
    }
  }

  _startMirrorLoop() {
    const tick = (now) => {
      if (this.disposed) return;
      if (now - this.lastMirrorTick >= MIRROR_TICK_INTERVAL_MS) {
        this.lastMirrorTick = now;
        this._enforceVideoState(now, false);
      }
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _renderPanel() {
    if (!this.panelEl) return;
    this.panelEl.innerHTML = '';
    // hidden tray floats above the panel; sliders start at panel top for thumb reach
    const tray = document.createElement('div');
    tray.className = 'mixer__hidden-tray';
    tray.hidden = true;

    const tracksWrap = document.createElement('div');
    tracksWrap.className = 'mixer__tracks';

    this.panelEl.appendChild(tray);
    this.panelEl.appendChild(tracksWrap);

    this._panelRefs = { tracksWrap, tray };
    this._renderRows();
  }

  _renderRows() {
    const { tracksWrap, tray } = this._panelRefs;
    this._setFocus(null);
    tracksWrap.innerHTML = '';
    tray.innerHTML = '';

    const visible = this.tracks.filter((t) => !t.hidden);
    const hidden = this.tracks.filter((t) => t.hidden);

    visible.forEach((track) => tracksWrap.appendChild(this._buildRow(track)));
    if (hidden.length > 0) {
      tray.hidden = false;
      hidden.forEach((track) => tray.appendChild(this._buildChip(track)));
    } else {
      tray.hidden = true;
    }
    this._emitChange();
  }

  /** what the timeline waveform draws: colour and visibility per track, nothing about gain */
  getTracksView() {
    return this.tracks.map((t) => ({ ordinal: t.ordinal, name: t.name, color: t.color, hidden: !!t.hidden, muted: !!t.muted, volume: t.volume }));
  }

  _setFocus(ordinal, wrap) {
    if (this._focusOrdinal === ordinal) return;
    this._focusOrdinal = ordinal;
    if (this.panelEl) {
      this.panelEl.querySelectorAll('.mixer__row-wrap--focus').forEach((el) => el.classList.remove('mixer__row-wrap--focus'));
      if (ordinal == null) this.panelEl.removeAttribute('data-focus');
      else this.panelEl.setAttribute('data-focus', '');
      if (wrap) wrap.classList.add('mixer__row-wrap--focus');
    }
    document.dispatchEvent(new CustomEvent('audio-track-focus', { detail: ordinal }));
  }

  /** carries the view itself: during init the player has not stored this manager yet */
  _emitChange() {
    document.dispatchEvent(new CustomEvent('audio-tracks-changed', { detail: this.disposed ? [] : this.getTracksView() }));
  }

  _repaintTrackRow(track) {
    if (!this.panelEl) return;
    const row = this.panelEl.querySelector(`.mixer__row[data-ordinal="${track.ordinal}"]`);
    if (!row) return;
    const value = row.querySelector('.mixer__value');
    const dot = row.querySelector('.mixer__dot');
    this._paintRow(track, { row, value, dot });
  }

  _paintRow(track, els) {
    const v = track.volume;
    const above = v > 1;
    const pct = clamp(v / 2, 0, 1) * 100;
    els.row.style.setProperty('--fill', `${pct}%`);
    els.row.style.setProperty('--c1', `${track.color}55`);
    els.row.style.setProperty('--c2', above ? `${BOOSTED_COLOR}aa` : `${track.color}88`);
    els.row.style.color = track.color;
    els.value.textContent = `${Math.round(v * 100)}%`;
    els.row.classList.toggle('mixer__row--matched', !!track.normalized);
    els.row.title = track.normalized ? 'Loudness matched. Drag to set your own level, double-click to go back.' : '';
    // the timeline waveform scales each band with its track's level; drags paint straight through here
    this._emitChange();
  }

  _matchedFor(ordinal) {
    const own = this.trackGains ? this.trackGains[ordinal] : undefined;
    return Number.isFinite(own) ? own : this.normalizedGain;
  }

  /** marks a track as user-set; matching leaves it alone from now on */
  _setCustom(track) {
    if (track.custom && !track.normalized) return;
    track.custom = true;
    track.normalized = false;
    this._emitCustomState();
  }

  /** the player's "auto" badge: gone the moment any level is set by hand, back when every track is matched again */
  _emitCustomState() {
    const allAuto = this.tracks.every((t) => !t.custom);
    document.dispatchEvent(new CustomEvent(allAuto ? 'audio-tracks-auto' : 'audio-track-custom'));
  }

  /** right-click on the volume icon: every track back on the matched gain, hand-set levels dropped */
  revertAllToMatched(gain, trackGains) {
    if (!Number.isFinite(gain)) return;
    for (const t of this.tracks) t.custom = false;
    this.applyNormalizedGain(gain, true, trackGains);
    this._emitCustomState();
    this._schedulePersistClip();
  }

  /** new matched gain for every track without its own level (measurement landed, target changed) */
  applyNormalizedGain(clipGain, ramp, trackGains) {
    if (!Number.isFinite(clipGain)) return;
    this.normalizedGain = clipGain;
    if (trackGains !== undefined) this.trackGains = trackGains || null;
    const now = this.audioContext.currentTime;
    for (const t of this.tracks) {
      if (t.custom || t.leftAlone) continue;
      const gain = this._matchedFor(t.ordinal);
      t.normalized = true;
      t._trueVolume = gain;
      t.volume = clamp(gain, 0, 2);
      if (!t.hidden && !t.muted) {
        const param = t.gainNode.gain;
        if (ramp) {
          param.cancelScheduledValues(now);
          param.setValueAtTime(param.value, now);
          param.linearRampToValueAtTime(gain, now + 0.1);
        } else {
          param.setValueAtTime(gain, now);
        }
      }
      this._repaintTrackRow(t);
    }
  }

  _buildRow(track) {
    const wrap = document.createElement('div');
    wrap.className = 'mixer__row-wrap';

    const row = document.createElement('div');
    row.className = 'mixer__row' + (track.muted ? ' mixer__row--muted' : '');
    row.dataset.ordinal = String(track.ordinal);
    row.innerHTML = `
      <div class="mixer__fill"></div>
      <div class="mixer__unity"></div>
      <div class="mixer__overlay">
        <button class="mixer__dot" type="button" aria-label="Change color"></button>
        <div class="mixer__name"></div>
        <div class="mixer__value"></div>
        <button class="mixer__hide" type="button" aria-label="Hide from mix">${ICON_X}</button>
      </div>
    `;
    const dot = row.querySelector('.mixer__dot');
    const nameEl = row.querySelector('.mixer__name');
    const value = row.querySelector('.mixer__value');
    const hideBtn = row.querySelector('.mixer__hide');
    nameEl.textContent = track.label || track.name;
    nameEl.title = track.name;

    const els = { row, value, dot };
    this._paintRow(track, els);

    const paletteEl = this._buildPalette(track, els);
    wrap.appendChild(row);
    wrap.appendChild(paletteEl);

    // hovered track stays lit, the rest dim here and on the timeline; a drag keeps it past the edge
    wrap.addEventListener('mouseenter', () => this._setFocus(track.ordinal, wrap));
    wrap.addEventListener('mouseleave', () => {
      if (!row.dataset.dragging) this._setFocus(null);
    });

    dot.addEventListener('mousedown', (e) => e.stopPropagation());
    dot.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = this._openPalette && this._openPalette.el === paletteEl;
      this._closePalette();
      if (!wasOpen) {
        paletteEl.hidden = false;
        this._openPalette = { el: paletteEl, track };
      }
    });

    hideBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    hideBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._setHidden(track, true);
    });

    // snapshot at mousedown+shift locks the baseline so delta from the dragged track propagates
    // to every other track, preserving offsets for ones clamped at 0 or 2
    let dragShiftSnapshot = null;

    const applyFromClientX = (clientX) => {
      const r = row.getBoundingClientRect();
      const raw = clamp((clientX - r.left) / r.width, 0, 1) * 2;
      const next = detentSnap(raw);

      if (dragShiftSnapshot) {
        const delta = next - dragShiftSnapshot.dragged;
        let anyChanged = false;
        for (const snap of dragShiftSnapshot.all) {
          const t = this.tracks.find((x) => x.ordinal === snap.ord);
          if (!t) continue;
          const newTrue = snap.base + delta;
          const newDisplay = clamp(newTrue, 0, 2);
          if (newTrue === t._trueVolume && newDisplay === t.volume) continue;
          t._trueVolume = newTrue;
          if (newDisplay !== t.volume) {
            t.volume = newDisplay;
            this._setCustom(t);
            if (!t.hidden && !t.muted) {
              t.gainNode.gain.setValueAtTime(newDisplay, this.audioContext.currentTime);
            }
            if (t === track) this._paintRow(t, els);
            else this._repaintTrackRow(t);
            anyChanged = true;
          }
        }
        if (anyChanged) this._schedulePersistClip();
      } else if (next !== track.volume) {
        track.volume = next;
        track._trueVolume = next;
        this._setCustom(track);
        this._paintRow(track, els);
        if (!track.hidden && !track.muted) {
          track.gainNode.gain.setValueAtTime(next, this.audioContext.currentTime);
        }
        this._schedulePersistClip();
      }
    };

    let dragging = false;
    const onMove = (e) => {
      if (!dragging) return;
      e.preventDefault();
      const cx = e.touches ? e.touches[0].clientX : e.clientX;
      applyFromClientX(cx);
    };
    const onUp = () => {
      dragging = false;
      dragShiftSnapshot = null;
      delete row.dataset.dragging;
      if (!wrap.matches(':hover')) this._setFocus(null);
      // re-enable per-row transitions once the group drag ends
      if (this.panelEl) this.panelEl.removeAttribute('data-shift-drag');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onUp);
    };
    const onDown = (e) => {
      if (e.target.closest('.mixer__dot, .mixer__hide, .mixer__palette')) return;
      // ignore non-primary buttons: right-click is soft mute, must not drag before contextmenu fires
      if (typeof e.button === 'number' && e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      row.dataset.dragging = 'true';
      if (e.shiftKey) {
        const draggedBase = track._trueVolume != null ? track._trueVolume : track.volume;
        dragShiftSnapshot = {
          dragged: draggedBase,
          all: this.tracks.map((t) => ({
            ord: t.ordinal,
            base: t._trueVolume != null ? t._trueVolume : t.volume
          }))
        };
        // kill fill-width transition on every row so they track the drag 1:1
        if (this.panelEl) this.panelEl.setAttribute('data-shift-drag', 'true');
      } else {
        dragShiftSnapshot = null;
      }
      const cx = e.touches ? e.touches[0].clientX : e.clientX;
      applyFromClientX(cx);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('touchmove', onMove, { passive: false });
      window.addEventListener('touchend', onUp);
    };

    row.addEventListener('mousedown', onDown);
    row.addEventListener('touchstart', onDown, { passive: false });

    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.mixer__dot, .mixer__hide')) return;
      // back to the matched gain when matching is on, else unity
      const matched = this.normalizedGain != null && !track.leftAlone;
      const reset = matched ? this._matchedFor(track.ordinal) : 1;
      track.volume = clamp(reset, 0, 2);
      track._trueVolume = reset;
      track.custom = false;
      track.normalized = matched;
      this._emitCustomState();
      this._paintRow(track, els);
      if (!track.hidden && !track.muted) {
        track.gainNode.gain.setValueAtTime(reset, this.audioContext.currentTime);
      }
      this._schedulePersistClip();
    });

    row.addEventListener('wheel', (e) => {
      e.preventDefault();
      const step = 0.05;
      const next = clamp(track.volume + (e.deltaY < 0 ? step : -step), 0, 2);
      track.volume = detentSnap(next);
      track._trueVolume = track.volume;
      this._setCustom(track);
      this._paintRow(track, els);
      if (!track.hidden && !track.muted) {
        track.gainNode.gain.setValueAtTime(track.volume, this.audioContext.currentTime);
      }
      this._schedulePersistClip();
    }, { passive: false });

    // right-click toggles per-clip soft mute (separate from hide-to-tray)
    row.addEventListener('contextmenu', (e) => {
      if (e.target.closest('.mixer__dot, .mixer__hide, .mixer__palette')) return;
      e.preventDefault();
      this._setMuted(track, !track.muted);
    });

    return wrap;
  }

  _buildPalette(track, els) {
    const el = document.createElement('div');
    el.className = 'mixer__palette';
    el.hidden = true;
    this.palette.forEach((color) => {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'mixer__swatch';
      sw.style.background = color;
      sw.dataset.active = String(color.toLowerCase() === track.color.toLowerCase());
      sw.title = color;
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        this._applyColorByName(track.name, color);
        // the track's own default drops the key, so a saved color always means a real pick
        this._persistGlobal(track, { color: color.toLowerCase() === track.defaultColor.toLowerCase() ? null : color });
        this._closePalette();
      });
      el.appendChild(sw);
    });
    return el;
  }

  _buildChip(track) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mixer__chip';
    chip.style.color = track.color;
    chip.title = `Restore ${track.label || track.name} to mix`;
    chip.innerHTML = `<span class="mixer__chip-dot"></span><span class="mixer__chip-label">${this._escapeHtml(track.label || track.name)}</span>`;
    chip.addEventListener('click', () => this._setHidden(track, false));
    return chip;
  }

  _escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  _closePalette() {
    if (this._openPalette) {
      this._openPalette.el.hidden = true;
      this._openPalette = null;
    }
  }

  _attachPaletteOutsideClose() {
    this._paletteOutsideHandler = (e) => {
      if (!this._openPalette) return;
      if (!e.target.closest('.mixer__palette, .mixer__dot')) this._closePalette();
    };
    this._paletteEscHandler = (e) => {
      if (e.key === 'Escape') this._closePalette();
    };
    document.addEventListener('mousedown', this._paletteOutsideHandler);
    document.addEventListener('keydown', this._paletteEscHandler);
  }

  _setHidden(track, hidden) {
    const next = !!hidden;
    this._applyHiddenByName(track.name, next);
    // hidden-by-default tracks (Mix) need explicit false, a null would strip the key and re-hide them
    const persisted = next ? true : (hiddenByDefault(track.name) ? false : null);
    this._persistGlobal(track, { hidden: persisted });
    this._renderRows();
  }

  _applyColorByName(name, color) {
    for (const t of this.tracks) {
      if (t.name === name) t.color = color;
    }
    this._renderRows();
  }

  _applyHiddenByName(name, hidden) {
    for (const t of this.tracks) {
      if (t.name === name) {
        t.hidden = hidden;
        const gain = (hidden || t.muted) ? 0 : t.volume;
        t.gainNode.gain.setValueAtTime(gain, this.audioContext.currentTime);
      }
    }
  }

  /** Per-clip soft mute (right-click). Keeps the row in the active mix, just silences it. */
  _setMuted(track, muted) {
    const next = !!muted;
    if (track.muted === next) return;
    track.muted = next;
    const gain = (track.hidden || next) ? 0 : track.volume;
    track.gainNode.gain.setValueAtTime(gain, this.audioContext.currentTime);
    this._repaintTrackRow(track);
    // also toggle the class directly in case the row was just rebuilt
    const row = this.panelEl && this.panelEl.querySelector(`.mixer__row[data-ordinal="${track.ordinal}"]`);
    if (row) row.classList.toggle('mixer__row--muted', next);
    this._schedulePersistClip();
    this._emitChange();
  }

  /** Nudge all non-hidden tracks by `delta`, preserving relative offsets via _trueVolume. */
  nudgeAll(delta) {
    if (!Number.isFinite(delta) || delta === 0) return;
    let anyChanged = false;
    for (const t of this.tracks) {
      if (t.hidden) continue;
      const base = t._trueVolume != null ? t._trueVolume : t.volume;
      const newTrue = base + delta;
      const newDisplayRaw = clamp(newTrue, 0, 2);
      const newDisplay = detentSnap(newDisplayRaw);
      t._trueVolume = newTrue;
      if (newDisplay !== t.volume) {
        t.volume = newDisplay;
        this._setCustom(t);
        if (!t.muted) {
          t.gainNode.gain.setValueAtTime(newDisplay, this.audioContext.currentTime);
        }
        this._repaintTrackRow(t);
        anyChanged = true;
      }
    }
    if (anyChanged) this._schedulePersistClip();
    // reveal panel during nudge for feedback, auto-hide after
    this._showPanelTransient();
  }

  setLayerGain(ordinal, gain) {
    const t = this.tracks.find((x) => x.ordinal === ordinal);
    if (!t || !t.layerGainNode) return;
    // short time constant: no zipper noise, still tracks a fade ramp at frame rate
    t.layerGainNode.gain.setTargetAtTime(gain, this.audioContext.currentTime, 0.015);
  }

  /** one entry per track that isn't hidden or muted; carries the source stream index for ffmpeg */
  getExportMix() {
    return this.tracks
      .filter((t) => !t.hidden && !t.muted)
      .map((t) => ({
        streamIndex: t.streamIndex,
        ordinal: t.ordinal,
        // matched tracks export at the real gain, which can sit above the 2x row clamp
        volume: t.normalized && Number.isFinite(t._trueVolume) ? t._trueVolume : (Number.isFinite(t.volume) ? t.volume : 1)
      }));
  }

  _showPanelTransient(durationMs = 1600) {
    if (!this.panelEl) return;
    // opened by hand: leave it open
    if (!this.panelEl.classList.contains('hidden') && !this._panelHideTimer) return;
    this.panelEl.classList.remove('hidden');
    if (this._panelHideTimer) clearTimeout(this._panelHideTimer);
    this._panelHideTimer = setTimeout(() => {
      this._panelHideTimer = null;
      if (!this.disposed && this.panelEl) this.panelEl.classList.add('hidden');
    }, durationMs);
  }

  /** Debounced per-clip persistence (volume + muted, by ordinal). */
  _schedulePersistClip() {
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      const state = { tracks: {} };
      // only user-set levels are written; matched tracks stay unset so the target can move them
      this.tracks.forEach((t) => {
        state.tracks[t.ordinal] = t.custom
          ? { volume: t.volume, muted: !!t.muted, custom: true }
          : { muted: !!t.muted };
      });
      try {
        this.onPersistClip(state);
      } catch (err) {
        logger.error('[audio-tracks] persist clip failed:', err);
      }
    }, 300);
  }

  /** Immediate global preference write (color/hidden) keyed by track name. */
  _persistGlobal(track, patch) {
    try {
      this.onPersistGlobal(track.name, patch);
    } catch (err) {
      logger.error('[audio-tracks] persist global failed:', err);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    if (this._panelHideTimer) {
      clearTimeout(this._panelHideTimer);
      this._panelHideTimer = null;
    }
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (this._seekedSnapTimer) {
      clearTimeout(this._seekedSnapTimer);
      this._seekedSnapTimer = null;
    }
    if (this._onVideoSeeked && this.videoEl) {
      try { this.videoEl.removeEventListener('seeked', this._onVideoSeeked); } catch (_) {}
      this._onVideoSeeked = null;
    }
    if (this._traceEvtListeners && this._traceEvtListeners.length) {
      for (const { target, evt, h } of this._traceEvtListeners) {
        try { target.removeEventListener(evt, h); } catch (_) {}
      }
      this._traceEvtListeners = [];
    }
    if (this._paletteOutsideHandler) {
      document.removeEventListener('mousedown', this._paletteOutsideHandler);
      this._paletteOutsideHandler = null;
    }
    if (this._paletteEscHandler) {
      document.removeEventListener('keydown', this._paletteEscHandler);
      this._paletteEscHandler = null;
    }
    this._closePalette();
    this._setFocus(null);
    this.tracks.forEach((t) => {
      try { t.audioEl.pause(); } catch (_) {}
      try { t.gainNode.disconnect(); } catch (_) {}
      try { t.layerGainNode && t.layerGainNode.disconnect(); } catch (_) {}
      try { t.sourceNode.disconnect(); } catch (_) {}
      try { t.audioEl.removeAttribute('src'); t.audioEl.load(); } catch (_) {}
      if (t.audioEl.parentNode) t.audioEl.parentNode.removeChild(t.audioEl);
    });
    this.tracks = [];

    if (this.panelEl) {
      this.panelEl.innerHTML = '';
      this.panelEl.classList.add('hidden');
    }

    try { this.videoEl.muted = false; } catch (_) {}
    this._emitChange();
  }
}

// single-track clips: the audio stays on <video> and the master gain, so this is only the mixer's
// look over the player's volume. one row, no name, no hide or mute; the colour tints the timeline
const SINGLE_DEFAULT_COLOR = '#ffffff';
// own key in trackPreferences.json so it never shares a colour with a multi-track stream name
const SINGLE_PREF_KEY = 'single-track';

class SingleTrackMixer {
  /**
   * @param {{panelEl: HTMLElement, globalPrefs: Object, onLevel: (v: number) => void,
   *   onReset: () => void, onPersistGlobal: (name: string, patch: Object) => void}} opts
   */
  constructor({ panelEl, globalPrefs, onLevel, onReset, onPersistGlobal }) {
    this.panelEl = panelEl;
    this.onLevel = onLevel;
    this.onReset = onReset;
    this.onPersistGlobal = onPersistGlobal || (() => {});
    const pref = (globalPrefs && globalPrefs[SINGLE_PREF_KEY]) || {};
    this.palette = [SINGLE_DEFAULT_COLOR, ...paletteOf(globalPrefs)];
    this.color = typeof pref.color === 'string' && /^#[0-9a-f]{6}$/i.test(pref.color) ? pref.color : SINGLE_DEFAULT_COLOR;
    this.volume = 1;
    this.matched = false;
    this.disposed = false;
    this._els = null;
    this._panelHideTimer = null;
  }

  render() {
    if (!this.panelEl) return;
    this.panelEl.innerHTML = '';
    this.panelEl.classList.add('mixer--single');
    const tracksWrap = document.createElement('div');
    tracksWrap.className = 'mixer__tracks';
    const wrap = document.createElement('div');
    wrap.className = 'mixer__row-wrap';
    const row = document.createElement('div');
    row.className = 'mixer__row';
    row.innerHTML = `
      <div class="mixer__fill"></div>
      <div class="mixer__unity"></div>
      <div class="mixer__overlay">
        <button class="mixer__dot" type="button" aria-label="Change color"></button>
        <div class="mixer__name"></div>
        <div class="mixer__value"></div>
      </div>
    `;
    const dot = row.querySelector('.mixer__dot');
    const value = row.querySelector('.mixer__value');
    const palette = document.createElement('div');
    palette.className = 'mixer__palette';
    palette.hidden = true;
    wrap.appendChild(row);
    wrap.appendChild(palette);
    tracksWrap.appendChild(wrap);
    this.panelEl.appendChild(tracksWrap);
    this._els = { row, value, palette };
    this._buildSwatches();
    this._paint();

    dot.addEventListener('mousedown', (e) => e.stopPropagation());
    dot.addEventListener('click', (e) => {
      e.stopPropagation();
      palette.hidden = !palette.hidden;
    });

    const apply = (clientX) => {
      const r = row.getBoundingClientRect();
      const next = detentSnap(clamp((clientX - r.left) / r.width, 0, 1) * 2);
      if (next !== this.volume) this.onLevel(next);
    };
    const onMove = (e) => {
      e.preventDefault();
      apply(e.touches ? e.touches[0].clientX : e.clientX);
    };
    const onUp = () => {
      delete row.dataset.dragging;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onUp);
    };
    const onDown = (e) => {
      if (e.target.closest('.mixer__dot, .mixer__palette')) return;
      if (typeof e.button === 'number' && e.button !== 0) return;
      e.preventDefault();
      row.dataset.dragging = 'true';
      apply(e.touches ? e.touches[0].clientX : e.clientX);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('touchmove', onMove, { passive: false });
      window.addEventListener('touchend', onUp);
    };
    row.addEventListener('mousedown', onDown);
    row.addEventListener('touchstart', onDown, { passive: false });
    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.mixer__dot')) return;
      this.onReset();
    });
    row.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.onLevel(detentSnap(clamp(this.volume + (e.deltaY < 0 ? 0.05 : -0.05), 0, 2)));
    }, { passive: false });

    this._outsideHandler = (e) => {
      if (!palette.hidden && !e.target.closest('.mixer__palette, .mixer__dot')) palette.hidden = true;
    };
    this._escHandler = (e) => {
      if (e.key === 'Escape') palette.hidden = true;
    };
    document.addEventListener('mousedown', this._outsideHandler);
    document.addEventListener('keydown', this._escHandler);
    this._emitChange();
  }

  _buildSwatches() {
    const { palette } = this._els;
    palette.innerHTML = '';
    this.palette.forEach((color) => {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'mixer__swatch';
      sw.style.background = color;
      sw.dataset.active = String(color.toLowerCase() === this.color.toLowerCase());
      sw.title = color;
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        this.color = color;
        // white is the default, a null drops the key
        this.onPersistGlobal(SINGLE_PREF_KEY, { color: color === SINGLE_DEFAULT_COLOR ? null : color });
        palette.hidden = true;
        this._buildSwatches();
        this._paint();
        this._emitChange();
      });
      palette.appendChild(sw);
    });
  }

  /** the player's level moved (drag, wheel, keys, matching); matched shows the auto dot */
  setLevel(volume, matched) {
    if (Number.isFinite(volume)) this.volume = clamp(volume, 0, 2);
    if (matched !== undefined) this.matched = !!matched;
    this._paint();
  }

  _paint() {
    if (!this._els) return;
    const { row, value } = this._els;
    const v = this.volume;
    row.style.setProperty('--fill', `${clamp(v / 2, 0, 1) * 100}%`);
    row.style.setProperty('--c1', `${this.color}55`);
    row.style.setProperty('--c2', v > 1 ? `${BOOSTED_COLOR}aa` : `${this.color}88`);
    row.style.color = this.color;
    value.textContent = `${Math.round(v * 100)}%`;
    row.classList.toggle('mixer__row--matched', this.matched);
    row.title = this.matched ? 'Loudness matched. Drag to set your own level, double-click to go back.' : '';
  }

  getTracksView() {
    return [{ ordinal: 0, name: '', color: this.color, hidden: false, muted: false, volume: this.volume }];
  }

  _emitChange() {
    document.dispatchEvent(new CustomEvent('audio-tracks-changed', { detail: this.disposed ? [] : this.getTracksView() }));
  }

  /** keys and wheel on the icon flash the panel; one opened by hand stays open */
  showTransient(durationMs = 1600) {
    if (!this.panelEl) return;
    if (!this.panelEl.classList.contains('hidden') && !this._panelHideTimer) return;
    this.panelEl.classList.remove('hidden');
    if (this._panelHideTimer) clearTimeout(this._panelHideTimer);
    this._panelHideTimer = setTimeout(() => {
      this._panelHideTimer = null;
      if (!this.disposed && this.panelEl) this.panelEl.classList.add('hidden');
    }, durationMs);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this._panelHideTimer) clearTimeout(this._panelHideTimer);
    if (this._outsideHandler) document.removeEventListener('mousedown', this._outsideHandler);
    if (this._escHandler) document.removeEventListener('keydown', this._escHandler);
    if (this.panelEl) {
      this.panelEl.innerHTML = '';
      this.panelEl.classList.remove('mixer--single');
      this.panelEl.classList.add('hidden');
    }
    this._els = null;
    this._emitChange();
  }
}

module.exports = { AudioTracksManager, SingleTrackMixer };
