// injected first into an html frame opened in the motion editor (studio-file ...?motion=1). gsap is
// caught as it loads so every tween remembers the line that made it, then the page is held still
// and played from the editor: the gsap timeline (window.__timelines or the global one), css
// animations, and elements with data-start / data-duration (clips, video, audio) the way
// hyperframes compositions use them. talks to the editor over postMessage only
(() => {
  const RUNTIME = 'studio-motion-runtime.js';
  let busy = false;
  let seq = 0;

  // the first stack frame outside gsap and this file, it is the call in the page's own code
  const site = () => {
    for (const line of String(new Error().stack).split('\n').slice(2)) {
      if (line.includes(RUNTIME) || line.includes('data:text/javascript') || /gsap[^/]*\.js/.test(line)) continue;
      const m = /((?:studio-file|file|https?):\/\/[^\s)]+?):(\d+):(\d+)\)?\s*$/.exec(line);
      if (m) return { url: m[1].replace(/[?#].*$/, ''), line: +m[2], col: +m[3] };
    }
    return null;
  };

  const METHODS = ['to', 'from', 'fromTo', 'set'];
  function patch(g) {
    if (!g || g.__studioMotion) return;
    g.__studioMotion = true;
    const wrap = (owner, name, timeline) => {
      const orig = owner[name];
      if (typeof orig !== 'function') return;
      owner[name] = function (...args) {
        if (busy) return orig.apply(this, args);
        busy = true;
        try {
          const where = site();
          const out = orig.apply(this, args);
          // children are kept sorted by start, _recent is the one just added (what "<" refers to)
          const tween = timeline ? this._recent || this._last : out;
          if (tween) tween.__studio = { id: ++seq, method: name, site: where, sel: typeof args[0] === 'string' ? args[0] : null, global: !timeline };
          return out;
        } finally {
          busy = false;
        }
      };
    };
    for (const m of METHODS) wrap(g.core.Timeline.prototype, m, true);
    for (const m of METHODS) wrap(g, m, false);
  }

  // gsap from a script tag sets window.gsap, a module import doesn't, both get caught here or below
  let real = window.gsap;
  if (real) patch(real);
  else {
    try {
      Object.defineProperty(window, 'gsap', {
        configurable: true,
        get: () => real,
        set: (v) => {
          real = v;
          patch(v);
        },
      });
    } catch (_) {}
  }

  const post = (msg) => parent.postMessage({ studioMotion: true, ...msg }, '*');
  const root = () => document.querySelector('[data-composition-id]');
  const num = (el, a, d = 0) => {
    const v = parseFloat(el.getAttribute(a));
    return Number.isFinite(v) ? v : d;
  };

  let tl = null;
  let clips = [];
  let css = [];
  let t = 0;
  let playing = false;
  let sound = false;
  let duration = 0;

  const label = (el) => (el.id ? `#${el.id}` : el.classList && el.classList.length ? `${el.tagName.toLowerCase()}.${el.classList[0]}` : el.tagName ? el.tagName.toLowerCase() : 'target');

  function plain(vars) {
    const out = {};
    for (const [k, v] of Object.entries(vars || {})) {
      if (['parent', 'startAt', 'onComplete', 'onUpdate', 'onStart', 'immediateRender', 'overwrite', 'id', 'runBackwards', 'data', 'lazy', 'paused', 'callbackScope'].includes(k)) continue;
      if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[k] = v;
      else if (k === 'ease' && v) out[k] = String(v.name || 'custom');
    }
    return out;
  }

  function tweens() {
    const out = [];
    if (!tl) return out;
    const walk = (line, offset, depth) => {
      for (const c of line.getChildren(false, true, true)) {
        const at = offset + c.startTime();
        if (c.getChildren && !c.targets) {
          if (depth < 4) walk(c, at, depth + 1);
          continue;
        }
        const meta = c.__studio || {};
        const targets = c.targets ? c.targets() : [];
        out.push({
          id: meta.id || out.length + 100000,
          method: meta.method || 'to',
          site: meta.site || null,
          sel: meta.sel,
          targets: targets.slice(0, 6).map(label),
          count: targets.length,
          start: at,
          duration: c.duration(),
          total: c.totalDuration(),
          repeat: c.repeat ? c.repeat() : 0,
          yoyo: c.yoyo ? c.yoyo() : false,
          vars: plain(c.vars),
          from: c.vars && c.vars.startAt ? plain(c.vars.startAt) : null,
        });
      }
    };
    walk(tl, 0, 0);
    return out.sort((a, b) => a.start - b.start);
  }

  function collect() {
    const r = root();
    const tls = window.__timelines || {};
    const id = r && r.getAttribute('data-composition-id');
    tl = (id && tls[id]) || Object.values(tls)[0] || (window.gsap ? window.gsap.globalTimeline : null);
    if (tl) tl.pause();
    clips = [...document.querySelectorAll('[data-start]')].map((el, i) => ({
      el,
      i,
      id: el.id || null,
      label: label(el),
      tag: el.tagName.toLowerCase(),
      start: num(el, 'data-start'),
      duration: num(el, 'data-duration', 0),
      track: num(el, 'data-track-index', i),
      mediaStart: num(el, 'data-media-start'),
      volume: num(el, 'data-volume', 1),
      clip: el.classList.contains('clip') || el.tagName === 'VIDEO' || el.tagName === 'AUDIO',
    }));
    css = document.getAnimations ? document.getAnimations().filter((a) => a.effect && a.effect.target) : [];
    for (const a of css) a.pause();
    const fromClips = clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
    const fromCss = css.reduce((m, a) => {
      const tm = a.effect.getComputedTiming();
      return Math.max(m, Number.isFinite(tm.endTime) ? tm.endTime / 1000 : 0);
    }, 0);
    // a repeat: -1 tween makes the global timeline endless, two minutes is plenty for anything we make
    const fromTl = tl ? Math.min(tl.duration(), 120) : 0;
    duration = (r && num(r, 'data-duration')) || Math.max(Number.isFinite(fromTl) ? fromTl : 0, fromClips, fromCss) || 5;
    for (const c of clips) if (c.el.tagName === 'VIDEO' || c.el.tagName === 'AUDIO') c.el.pause();
    const size = r ? [num(r, 'data-width', innerWidth), num(r, 'data-height', innerHeight)] : [innerWidth, innerHeight];
    post({
      type: 'ready',
      duration,
      size,
      composition: id || null,
      tweens: tweens(),
      clips: clips.map(({ el, ...c }) => c),
      css: css.map((a, i) => ({ i, name: a.animationName || a.id || 'animation', target: label(a.effect.target), start: (a.effect.getComputedTiming().delay || 0) / 1000, duration: (a.effect.getComputedTiming().activeDuration || 0) / 1000 })),
    });
    seek(t);
  }

  function seek(to, fromPlay) {
    t = Math.max(0, Math.min(duration, to));
    if (tl) tl.seek(t, false);
    for (const a of css) a.currentTime = t * 1000;
    for (const c of clips) {
      const on = t >= c.start && (c.duration <= 0 || t < c.start + c.duration);
      if (c.clip) c.el.style.visibility = on ? '' : 'hidden';
      if (c.el.tagName !== 'VIDEO' && c.el.tagName !== 'AUDIO') continue;
      const local = t - c.start + c.mediaStart;
      c.el.muted = !sound || c.el.hasAttribute('muted');
      c.el.volume = Math.max(0, Math.min(1, c.volume));
      if (!on) {
        if (!c.el.paused) c.el.pause();
        continue;
      }
      if (!fromPlay || Math.abs(c.el.currentTime - local) > 0.2) c.el.currentTime = local;
      if (playing && c.el.paused) c.el.play().catch(() => {});
      if (!playing && !c.el.paused) c.el.pause();
    }
  }

  let last = 0;
  function tick(now) {
    if (!playing) return;
    const dt = last ? (now - last) / 1000 : 0;
    last = now;
    seek(t + dt, true);
    post({ type: 'time', t, playing });
    if (t >= duration) {
      playing = false;
      seek(t);
      post({ type: 'time', t, playing });
      return;
    }
    requestAnimationFrame(tick);
  }

  addEventListener('message', (e) => {
    const m = e.data;
    if (!m || !m.studioMotion) return;
    if (m.type === 'seek') {
      seek(m.t);
      post({ type: 'time', t, playing });
    } else if (m.type === 'play') {
      if (t >= duration - 0.01) t = 0;
      playing = true;
      last = 0;
      seek(t);
      requestAnimationFrame(tick);
    } else if (m.type === 'pause') {
      playing = false;
      seek(t);
      post({ type: 'time', t, playing });
    } else if (m.type === 'sound') {
      sound = Boolean(m.on);
      seek(t, true);
    } else if (m.type === 'rescan') collect();
  });

  // a click on the stage picks what is under it, the editor selects its tweens
  addEventListener(
    'click',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      const chain = [];
      for (let el = e.target; el && el !== document.documentElement; el = el.parentElement) chain.push(label(el));
      post({ type: 'pick', chain });
    },
    true,
  );

  // timelines are built by the page's scripts, fonts and media settle a little later
  addEventListener('load', () => setTimeout(collect, 150));
})();
//# sourceURL=studio-motion-runtime.js
