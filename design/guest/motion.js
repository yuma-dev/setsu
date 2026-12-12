// injected first into an html frame opened in the motion editor (studio-file ...?motion=1). gsap is
// caught as it loads so every tween remembers the line that made it, then the page is held still and
// played from the editor: gsap timelines, css animations, and data-start / data-duration clips with
// the same visibility and media rules the hyperframes renderer uses, so what plays here is what
// renders. talks to the editor over postMessage only
(() => {
  const RUNTIME = 'studio-motion-runtime.js';
  const MEDIA = new Set(['VIDEO', 'AUDIO']);
  let busy = false;
  let seq = 0;

  // hyperframes makes the registry before any page script runs, pages lean on that
  window.__timelines = window.__timelines || {};

  // the first stack frame outside gsap and this file is the call in the page's own code. a sub
  // composition's inline script keeps its ?inline=n, that is how the host finds the script again
  const site = () => {
    for (const line of String(new Error().stack).split('\n').slice(2)) {
      if (line.includes(RUNTIME) || line.includes('data:text/javascript') || /gsap[^/]*\.js/.test(line)) continue;
      const m = /((?:studio-file|file|https?):\/\/[^\s)]+?):(\d+):(\d+)\)?\s*$/.exec(line);
      if (!m) continue;
      const inline = /[?&]inline=(\d+)/.exec(m[1]);
      return { url: m[1].replace(/[?#].*$/, '') + (inline ? `?inline=${inline[1]}` : ''), line: +m[2], col: +m[3] };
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

  // a clip outside its window is hidden with everything in it. the children rule is there because a
  // gsap tween can set a child visible, which would show through a hidden parent
  const style = document.createElement('style');
  style.textContent = '[data-studio-off], [data-studio-off] * { visibility: hidden !important; } #__studio_hl { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; } #__studio_hl b { position: absolute; box-sizing: border-box; border-radius: 2px; }';
  (document.head || document.documentElement).appendChild(style);

  const post = (msg) => parent.postMessage({ studioMotion: true, ...msg }, '*');
  const root = () => document.querySelector('[data-composition-id]:not([data-composition-src])');
  const num = (el, a, d = 0) => {
    const v = parseFloat(el.getAttribute(a));
    return Number.isFinite(v) ? v : d;
  };
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

  const els = [];
  const keys = new WeakMap();
  const keyOf = (el) => {
    if (!el || typeof el !== 'object') return -1;
    if (!keys.has(el)) keys.set(el, els.push(el) - 1);
    return keys.get(el);
  };
  const fileName = (u) => {
    try {
      return decodeURIComponent(new URL(u, location.href).pathname.split('/').pop());
    } catch (_) {
      return '';
    }
  };
  // what an element is to a person: its id or class, plus what it shows (words, a file, an image)
  function describe(el) {
    if (!el || !el.tagName) return { key: keyOf(el), label: 'object', text: '' };
    const tag = el.tagName.toLowerCase();
    const label = el.id ? `#${el.id}` : el.classList && el.classList.length ? `${tag}.${el.classList[0]}` : tag;
    let text = '';
    if (MEDIA.has(el.tagName) || tag === 'img') text = el.getAttribute('alt') || fileName(el.currentSrc || el.getAttribute('src') || '');
    else if (tag === 'svg' || el.ownerSVGElement) text = 'drawing';
    else {
      const all = (el.textContent || '').replace(/\s+/g, ' ').trim();
      text = all.length > 90 ? '' : all.slice(0, 40);
      // a wrapper around one picture is that picture, a whole scene is not
      if (!text && el.querySelectorAll('*').length < 6 && el.querySelector('img, video')) text = fileName(el.querySelector('img, video').getAttribute('src') || '');
    }
    return { key: keyOf(el), label, text };
  }

  // media volume is the logical value (data-volume, what gsap tweens) times the editor's master
  const nativeVolume = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  let master = 1;
  let sound = false;
  function hookVolume(el) {
    if (el.__studioVolume !== undefined) return;
    el.__studioVolume = clamp01(num(el, 'data-volume', 1));
    Object.defineProperty(el, 'volume', {
      configurable: true,
      get: () => el.__studioVolume,
      set: (v) => {
        el.__studioVolume = clamp01(v);
        nativeVolume.set.call(el, clamp01(el.__studioVolume * master));
      },
    });
    nativeVolume.set.call(el, clamp01(el.__studioVolume * master));
    el.preload = 'auto';
  }

  // data-composition-src slots get their file mounted the way the hyperframes loader does it: the
  // root inside <template> (or the body), links hoisted, scripts run again so they execute
  const subs = [];
  const INLINE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  function inlineScripts(text) {
    const out = [];
    for (const m of text.matchAll(INLINE)) {
      if (/\bsrc\s*=/.test(m[1])) continue;
      const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(m[1]) || [])[1];
      if (type && !/^(module|text\/javascript|application\/javascript)$/i.test(type)) continue;
      out.push(m[2]);
    }
    return out;
  }
  const loadScript = (src) =>
    new Promise((res) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = s.onerror = res;
      document.head.appendChild(s);
    });
  async function mountSubs() {
    for (const host of document.querySelectorAll('[data-composition-src]')) {
      try {
        const src = new URL(host.getAttribute('data-composition-src'), location.href).href;
        const text = await (await fetch(src)).text();
        const doc = new DOMParser().parseFromString(text, 'text/html');
        const id = host.getAttribute('data-composition-id');
        const tpl = doc.querySelector('template');
        const scope = tpl ? tpl.content : doc.body;
        const inner = (id && scope.querySelector(`[data-composition-id="${CSS.escape(id)}"]`)) || scope.querySelector('[data-composition-id]');
        for (const l of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
          const n = document.createElement('link');
          n.rel = 'stylesheet';
          n.href = new URL(l.getAttribute('href'), src).href;
          document.head.appendChild(n);
        }
        if (!tpl) for (const s of doc.head.querySelectorAll('style')) document.head.appendChild(document.importNode(s, true));
        const codes = inlineScripts(text);
        // an imported script clone would run on insert with no url, the stack would lose it
        for (const sc of scope.querySelectorAll('script')) {
          sc.setAttribute('data-studio-type', sc.getAttribute('type') || '');
          sc.setAttribute('type', 'text/studio-hold');
        }
        for (const n of inner ? [inner] : [...scope.childNodes]) host.appendChild(document.importNode(n, true));
        // relative urls in the sub file are relative to it, not to the page it is mounted in
        for (const el of host.querySelectorAll('[src], [href], [poster]')) {
          for (const a of ['src', 'href', 'poster']) {
            const v = el.getAttribute(a);
            if (v && !/^([a-z][\w+.-]*:|\/|#)/i.test(v)) el.setAttribute(a, new URL(v, src).href);
          }
        }
        for (const old of [...host.querySelectorAll('script')]) {
          const sc = old.getAttribute('src');
          if (sc) {
            if (!(/gsap/i.test(sc) && window.gsap)) await loadScript(sc);
            old.remove();
            continue;
          }
          const s = document.createElement('script');
          const type = old.getAttribute('data-studio-type');
          if (type) s.type = type;
          s.textContent = `${old.textContent}\n//# sourceURL=${src}?inline=${codes.indexOf(old.textContent)}`;
          old.replaceWith(s);
        }
        const subId = (inner && inner.getAttribute('data-composition-id')) || id;
        subs.push({ host, src, id: subId, start: num(host, 'data-start'), duration: num(host, 'data-duration', 0) });
      } catch (e) {
        post({ type: 'note', text: `could not mount ${host.getAttribute('data-composition-src')}: ${e.message}` });
      }
    }
  }

  let tl = null;
  let clips = [];
  let css = [];
  let t = 0;
  let playing = false;
  let duration = 0;
  let scale = 1;
  let marks = { sel: [], hover: [] };

  const SKIP = new Set(['parent', 'startAt', 'onComplete', 'onUpdate', 'onStart', 'onRepeat', 'onReverseComplete', 'immediateRender', 'overwrite', 'id', 'runBackwards', 'data', 'lazy', 'paused', 'callbackScope', 'keyframes', 'inherit']);
  const TIMING = new Set(['duration', 'ease', 'delay', 'stagger', 'repeat', 'yoyo', 'repeatDelay', 'transformOrigin', 'svgOrigin', 'force3D', 'yoyoEase']);
  function plain(vars) {
    const out = {};
    for (const [k, v] of Object.entries(vars || {})) {
      if (SKIP.has(k)) continue;
      if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[k] = v;
      else if (k === 'ease' && v) out[k] = String(v.name || 'custom');
      else if (k === 'stagger' && v && typeof v === 'object') out[k] = typeof v.each === 'number' ? v.each : 'object';
    }
    return out;
  }

  function seekAll(at) {
    if (tl) tl.seek(at, false);
    for (const s of subs) if (s.tl && s.own) s.tl.seek(Math.max(0, at - s.start), false);
  }

  function readTweens() {
    const out = [];
    const walk = (line, offset, depth, sub) => {
      for (const c of line.getChildren(false, true, true)) {
        const at = offset + c.startTime();
        if (c.getChildren && !c.targets) {
          if (depth < 4) walk(c, at, depth + 1, sub);
          continue;
        }
        const meta = c.__studio || {};
        const targets = c.targets ? c.targets() : [];
        const vars = plain(c.vars);
        out.push({
          id: meta.id || 100000 + out.length,
          method: meta.method || 'to',
          site: meta.site || null,
          sel: meta.sel || null,
          global: Boolean(meta.global),
          sub,
          targets: targets.slice(0, 8).map(describe),
          count: targets.length,
          start: at,
          duration: c.duration(),
          total: c.totalDuration(),
          repeat: c.repeat ? c.repeat() : 0,
          yoyo: c.yoyo ? c.yoyo() : false,
          vars,
          from: c.vars && c.vars.startAt ? plain(c.vars.startAt) : null,
          props: Object.keys(vars).filter((k) => !TIMING.has(k)),
          first: targets[0] || null,
        });
      }
    };
    if (tl) walk(tl, 0, 0, null);
    subs.forEach((s, i) => s.tl && s.own && walk(s.tl, s.start, 0, i));
    out.sort((a, b) => a.start - b.start);

    // keyframe values: the first target's value where the tween starts and where it ends. one seek
    // per distinct time, everything that needs that time reads it then
    const want = new Map();
    const need = (time, fn) => {
      const k = Math.round(time * 1e5) / 1e5;
      want.set(k, [...(want.get(k) || []), fn]);
    };
    const get = (target, p) => {
      try {
        const v = window.gsap.getProperty(target, p);
        return typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
      } catch (_) {
        return null;
      }
    };
    for (const tw of out) {
      tw.values = {};
      if (!tw.first || !window.gsap) continue;
      for (const p of tw.props) tw.values[p] = [null, null];
      const zero = tw.duration <= 0;
      need(zero ? Math.max(0, tw.start - 0.002) : tw.start, () => tw.props.forEach((p) => (tw.values[p][0] = get(tw.first, p))));
      need(tw.start + tw.duration, () => tw.props.forEach((p) => (tw.values[p][1] = get(tw.first, p))));
    }
    for (const time of [...want.keys()].sort((a, b) => a - b)) {
      seekAll(time);
      for (const fn of want.get(time)) fn();
    }
    for (const tw of out) delete tw.first;
    return out;
  }

  function collect() {
    const r = root();
    const tls = window.__timelines || {};
    const id = r && r.getAttribute('data-composition-id');
    const subIds = new Set(subs.map((s) => s.id));
    tl = (id && tls[id]) || Object.entries(tls).find(([k]) => !subIds.has(k))?.[1] || (window.gsap ? window.gsap.globalTimeline : null);
    if (tl) tl.pause();
    // a sub timeline the page nested into its own plays with it, the rest are seeked here
    for (const s of subs) {
      s.tl = tls[s.id] || null;
      s.own = Boolean(s.tl && (!s.tl.parent || s.tl.parent === window.gsap.globalTimeline) && s.tl !== tl);
      if (s.tl) s.tl.pause();
    }

    const perUrl = new Map();
    clips = [...document.querySelectorAll('[data-start]')].map((el) => {
      const sub = subs.findIndex((s) => s.host !== el && s.host.contains(el));
      const url = sub >= 0 ? subs[sub].src : location.href.replace(/[?#].*$/, '');
      const i = perUrl.get(url) || 0;
      perUrl.set(url, i + 1);
      const offset = sub >= 0 ? subs[sub].start : 0;
      if (MEDIA.has(el.tagName)) hookVolume(el);
      const d = describe(el);
      return {
        el,
        i,
        url,
        sub: sub >= 0 ? sub : null,
        id: el.id || null,
        key: d.key,
        label: d.label,
        text: d.text,
        tag: el.tagName.toLowerCase(),
        start: offset + num(el, 'data-start'),
        local: num(el, 'data-start'),
        duration: num(el, 'data-duration', 0),
        track: num(el, 'data-track-index', 0),
        mediaStart: num(el, 'data-media-start'),
        volume: num(el, 'data-volume', 1),
        muted: el.hasAttribute('muted'),
        src: MEDIA.has(el.tagName) ? el.currentSrc || el.src : null,
        composition: el.hasAttribute('data-composition-src'),
      };
    });
    for (const el of document.querySelectorAll('video, audio')) hookVolume(el);

    css = document.getAnimations ? document.getAnimations().filter((a) => a.effect && a.effect.target && !(a.effect.target instanceof Element && a.effect.target.closest('#__studio_hl'))) : [];
    for (const a of css) a.pause();

    const end = (c) => c.start + c.duration;
    const fromClips = clips.reduce((m, c) => Math.max(m, end(c)), 0);
    const fromCss = css.reduce((m, a) => {
      const tm = a.effect.getComputedTiming();
      return Math.max(m, Number.isFinite(tm.endTime) ? tm.endTime / 1000 : 0);
    }, 0);
    // a repeat: -1 tween makes a timeline endless, two minutes is plenty for anything we make
    const fromTl = tl ? Math.min(tl.duration(), 120) : 0;
    duration = (r && num(r, 'data-duration')) || Math.max(Number.isFinite(fromTl) ? fromTl : 0, fromClips, fromCss) || 5;
    for (const c of clips) if (MEDIA.has(c.el.tagName)) c.el.pause();

    const tweens = readTweens();
    const size = r ? [num(r, 'data-width', innerWidth), num(r, 'data-height', innerHeight)] : [innerWidth, innerHeight];
    post({
      type: 'ready',
      duration,
      size,
      url: location.href.replace(/[?#].*$/, ''),
      composition: id || null,
      fps: (r && num(r, 'data-fps', 30)) || 30,
      subs: subs.map((s) => ({ src: s.src, id: s.id, start: s.start, duration: s.duration, traced: Boolean(s.tl) })),
      tweens,
      clips: clips.map(({ el, ...c }) => c),
      css: css.map((a, i) => {
        const tm = a.effect.getTiming();
        const target = a.effect.target;
        return { i, name: a.animationName || a.id || 'animation', target: describe(target), delay: (Number(tm.delay) || 0) / 1000, duration: (Number(tm.duration) || 0) / 1000, iterations: tm.iterations, editable: Boolean(a.animationName) };
      }),
    });
    seek(t);
  }

  // clips use the renderer's window: [start, end), except one that runs to the very end stays on
  // at the last instant so the final frame isn't empty
  const isOn = (c, at) => {
    if (at < c.start) return false;
    if (c.duration <= 0) return true;
    const end = c.start + c.duration;
    return at < end || (end >= duration - 1e-3 && at >= duration - 1e-3);
  };

  function seek(to, fromPlay) {
    t = Math.max(0, Math.min(duration, to));
    seekAll(t);
    for (const a of css) a.currentTime = t * 1000;
    for (const c of clips) {
      const on = isOn(c, t);
      const el = c.el;
      if (el.tagName !== 'AUDIO') {
        if (on) el.removeAttribute('data-studio-off');
        else el.setAttribute('data-studio-off', '');
      }
      if (!MEDIA.has(el.tagName)) continue;
      el.muted = !sound || c.muted;
      if (!on) {
        if (!el.paused) el.pause();
        continue;
      }
      const local = t - c.start + c.mediaStart;
      if (!playing) {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - local) > 0.001) el.currentTime = local;
        continue;
      }
      // the media clock runs on its own while playing, it only gets pulled back when it drifts
      if (el.paused) {
        el.currentTime = local;
        el.play().catch(() => {});
      } else if (!fromPlay || Math.abs(el.currentTime - local) > 0.15) el.currentTime = local;
    }
    draw();
  }

  // outlines for what the editor has selected or the mouse is over in the timeline
  let hl = null;
  function draw() {
    if (!marks.sel.length && !marks.hover.length) {
      if (hl) hl.replaceChildren();
      return;
    }
    if (!hl) {
      hl = document.createElement('div');
      hl.id = '__studio_hl';
      document.documentElement.appendChild(hl);
    }
    const w = Math.max(1, 2 / scale);
    const boxes = [];
    for (const [list, color] of [[marks.hover, '#7cc4ff'], [marks.sel, '#ffb020']]) {
      for (const k of list.slice(0, 40)) {
        const el = els[k];
        if (!el || !el.getBoundingClientRect) continue;
        const r = el.getBoundingClientRect();
        if (!r.width && !r.height) continue;
        const b = document.createElement('b');
        const off = el.hasAttribute && el.hasAttribute('data-studio-off');
        b.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:${w}px ${off ? 'dashed' : 'solid'} ${color};`;
        boxes.push(b);
      }
    }
    hl.replaceChildren(...boxes);
  }

  // whole file peaks for the waveform under an audio clip, max of every channel per bucket
  async function peaks(src) {
    try {
      const buf = await (await fetch(src)).arrayBuffer();
      const audio = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(buf);
      const rate = 100;
      const step = Math.max(1, Math.floor(audio.sampleRate / rate));
      const n = Math.ceil(audio.length / step);
      const data = new Float32Array(n);
      for (let ch = 0; ch < audio.numberOfChannels; ch++) {
        const s = audio.getChannelData(ch);
        for (let i = 0; i < n; i++) {
          let m = data[i];
          const end = Math.min(s.length, (i + 1) * step);
          for (let j = i * step; j < end; j += 4) {
            const v = s[j] < 0 ? -s[j] : s[j];
            if (v > m) m = v;
          }
          data[i] = m;
        }
      }
      post({ type: 'peaks', src, rate, data, length: audio.duration });
    } catch (e) {
      post({ type: 'peaks', src, rate: 0, data: null, error: e.message });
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
      if (typeof m.volume === 'number') master = clamp01(m.volume);
      for (const el of document.querySelectorAll('video, audio')) {
        hookVolume(el);
        el.volume = el.__studioVolume;
      }
      seek(t, true);
    } else if (m.type === 'highlight') {
      marks = { sel: m.sel || [], hover: m.hover || [] };
      if (m.scale) scale = m.scale;
      draw();
    } else if (m.type === 'peaks') {
      for (const src of new Set(m.srcs || [])) void peaks(src);
    } else if (m.type === 'probe') {
      let value = null;
      try {
        value = window.gsap.getProperty(els[m.key], m.prop);
      } catch (_) {}
      post({ type: 'probe', id: m.id, value: typeof value === 'number' ? Math.round(value * 1000) / 1000 : value });
    } else if (m.type === 'rescan') collect();
  });

  // a click on the stage picks what is under it, the editor selects its tweens or clip
  addEventListener(
    'click',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      const chain = [];
      for (let el = e.target; el && el !== document.documentElement; el = el.parentElement) chain.push(keyOf(el));
      post({ type: 'pick', chain });
    },
    true,
  );

  // sub compositions mount once the page is parsed, the timelines are read after load (fonts and
  // media settle a little later)
  const loaded = new Promise((res) => (document.readyState === 'complete' ? res() : addEventListener('load', res)));
  const parsed = new Promise((res) => (document.readyState !== 'loading' ? res() : addEventListener('DOMContentLoaded', res)));
  parsed
    .then(() => {
      for (const el of document.querySelectorAll('video, audio')) el.preload = 'auto';
    })
    .then(mountSubs)
    .then(() => loaded)
    .then(() => setTimeout(collect, 150));
})();
//# sourceURL=studio-motion-runtime.js
