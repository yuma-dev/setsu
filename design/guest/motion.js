// injected first into an html frame opened in the motion editor (studio-file ...?motion=1). gsap is
// caught as it loads so every tween remembers the line that made it, then the page is held still and
// played from the editor: gsap timelines, css animations, and data-start / data-duration clips with
// the same visibility and media rules the hyperframes renderer uses, so what plays here is what
// renders. talks to the editor over postMessage only
(() => {
  const RUNTIME = 'studio-motion-runtime.js';
  // the canvas frame only plays (no picking, no outlines), the motion editor gets everything
  const PLAYER = /[?&]player=1/.test(location.search);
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
  style.textContent = '[data-studio-off], [data-studio-off] * { visibility: hidden !important; } #__studio_hl { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; } #__studio_hl b { position: absolute; box-sizing: border-box; border-radius: 2px; } #__studio_hl i { position: absolute; font: 600 12px/1.5 system-ui, sans-serif; font-style: normal; padding: 0 6px; border-radius: 4px; white-space: nowrap; color: #14110a; transform-origin: 0 100%; }';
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
  const humanize = (id) =>
    String(id)
      .replace(/[-_]+/g, ' ')
      .replace(/([a-z])([A-Z0-9])/g, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  const textOf = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();

  function kindOf(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'audio' || tag === 'video') return tag;
    if (el.hasAttribute('data-composition-src')) return 'composition';
    if (tag === 'img' || tag === 'picture' || tag === 'canvas') return 'image';
    if (tag === 'svg' || el.ownerSVGElement) return 'shape';
    const inside = el.querySelectorAll('*').length;
    const text = textOf(el);
    if (text && inside <= 4 && !el.querySelector('img, video, svg')) return 'text';
    if (!text && !el.children.length) return 'shape';
    if (inside < 6 && el.querySelector('img, video')) return 'image';
    return 'group';
  }

  // a selector that finds only this element, short and readable: its id, else a path from the
  // nearest ancestor with an id
  function selectorOf(el) {
    if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${el.id}`;
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      if (e.id) {
        parts.unshift(`#${CSS.escape(e.id)}`);
        break;
      }
      const tag = e.tagName.toLowerCase();
      const cls = e.classList[0] ? `.${CSS.escape(e.classList[0])}` : '';
      const sibs = e.parentElement ? [...e.parentElement.children] : [e];
      const same = sibs.filter((x) => x.tagName === e.tagName && (!cls || x.classList.contains(e.classList[0])));
      parts.unshift(same.length > 1 ? `${tag}${cls}:nth-child(${sibs.indexOf(e) + 1})` : `${tag}${cls}`);
      try {
        if (parts.length > 1 && document.querySelectorAll(parts.join(' > ')).length === 1) return parts.join(' > ');
      } catch (_) {}
    }
    return parts.join(' > ');
  }

  // what an element is to a person: data-name when the page gives one, else its words, its file,
  // or its id spelled out
  function describe(el) {
    if (!el || !el.tagName) return { key: keyOf(el), label: 'object', name: 'object', text: '', kind: 'object', selector: '' };
    const tag = el.tagName.toLowerCase();
    const label = el.id ? `#${el.id}` : el.classList && el.classList.length ? `${tag}.${el.classList[0]}` : tag;
    const kind = kindOf(el);
    const src = el.currentSrc || el.getAttribute('src') || (el.querySelector && el.querySelector('img, video') ? el.querySelector('img, video').getAttribute('src') : '') || '';
    let text = '';
    if (kind === 'text') text = textOf(el).slice(0, 60);
    else if (kind === 'audio' || kind === 'video' || kind === 'image') text = el.getAttribute('alt') || fileName(src);
    let name = el.getAttribute('data-name');
    if (!name) {
      if (kind === 'text') name = `"${text.length > 34 ? `${text.slice(0, 32)}...` : text}"`;
      else if (el.id) name = humanize(el.id);
      else if (text) name = text;
      else if (el.classList && el.classList[0]) name = humanize(el.classList[0]);
      else name = tag;
    }
    return { key: keyOf(el), label, name, text, kind, selector: selectorOf(el) };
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

  // the data-automation volume lane the way the render reads it: points in seconds from data-start,
  // values times data-volume, held before the first point and after the last, straight between two
  // unless the left point has a curve. viaX/viaY bends are drawn straight here
  function laneOf(el) {
    const raw = el.getAttribute('data-automation');
    if (!raw) return null;
    try {
      const lane = (JSON.parse(raw).lanes || []).find((l) => l && l.target === 'volume');
      const pts = ((lane && lane.points) || []).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v)).map((p) => ({ t: p.t, v: p.v, curve: Number(p.curve) || 0 }));
      return pts.length ? pts.sort((a, b) => a.t - b.t) : null;
    } catch (_) {
      return null;
    }
  }
  function laneAt(pts, at) {
    if (at <= pts[0].t) return pts[0].v;
    const last = pts[pts.length - 1];
    if (at >= last.t) return last.v;
    let i = 0;
    while (pts[i + 1].t <= at) i++;
    const a = pts[i];
    const b = pts[i + 1];
    const x = b.t - a.t <= 0 ? 1 : (at - a.t) / (b.t - a.t);
    return a.v + (b.v - a.v) * (a.curve ? Math.pow(x, Math.pow(2, 2 * a.curve)) : x);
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
        // the runtime clones everything in the template, the <style> and <script> next to the root too.
        // taking only the root left those outros unstyled with no timeline
        const nodes = tpl || !inner ? [...scope.childNodes] : [inner];
        for (const n of nodes) host.appendChild(document.importNode(n, true));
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
          // a classic script runs in its own function like the runtime does it, or a `const tl` in the
          // sub file clashes with the page's. no newline after the opener, line numbers stay the file's
          const code = type === 'module' ? old.textContent : `(function(){${old.textContent}\n})();`;
          s.textContent = `${code}\n//# sourceURL=${src}?inline=${codes.indexOf(old.textContent)}`;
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

  const animated = new Set();
  function readTweens() {
    const out = [];
    if (PLAYER) return out;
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
          targets: targets.slice(0, 8).map((x) => {
            animated.add(x);
            return describe(x);
          }),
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
        lane: MEDIA.has(el.tagName) ? laneOf(el) : null,
        rate: Math.max(0.1, Math.min(5, num(el, 'data-playback-rate', 1))),
        name: d.name,
        kind: d.kind,
        muted: el.hasAttribute('muted'),
        src: MEDIA.has(el.tagName) ? el.currentSrc || el.src : null,
        composition: el.hasAttribute('data-composition-src'),
      };
    });
    for (const el of document.querySelectorAll('video, audio')) hookVolume(el);

    // on the canvas a page without a composition root is a clickable mockup, its css animations are
    // ui feedback on its own clock. taking them over looped every entrance forever
    css = document.getAnimations && (r || !PLAYER) ? document.getAnimations().filter((a) => a.effect && a.effect.target && !(a.effect.target instanceof Element && a.effect.target.closest('#__studio_hl'))) : [];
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
      playable: Boolean((tl && tl !== (window.gsap && window.gsap.globalTimeline) && tl.duration() > 0) || clips.length || css.length || (tl && tl.getChildren().length)),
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
    // the canvas player starts and loops from data-preview-start on the root, so a long piece whose
    // point is its end (an outro after a 30 s clip) plays the part worth watching
    if (PLAYER && !window.__studioMotion.ready) t = from();
    seek(t);
    window.__studioMotion.ready = true;
  }
  const from = () => {
    const r = root();
    const at = r ? parseFloat(r.getAttribute('data-preview-start')) : NaN;
    return PLAYER && Number.isFinite(at) && at < duration ? Math.max(0, at) : 0;
  };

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
      // after seekAll, so the lane wins over a volume tween like it does in the render
      if (c.lane) el.volume = c.volume * laneAt(c.lane, t - c.start);
      if (!on) {
        if (!el.paused) el.pause();
        continue;
      }
      if (el.playbackRate !== c.rate) el.playbackRate = c.rate;
      const local = (t - c.start) * c.rate + c.mediaStart;
      if (!playing) {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - local) > 0.001) el.currentTime = local;
        continue;
      }
      // the media clock runs on its own while playing, it only gets pulled back when it drifts
      if (el.paused) {
        el.currentTime = local;
        el.play().catch(() => {});
      } else if (!fromPlay || Math.abs(el.currentTime - local) > 0.15 * c.rate) el.currentTime = local;
    }
    draw();
  }

  // outlines for what the editor has selected, what the mouse is over in the timeline and on the
  // stage, each with its name so it is clear what a click or drag will take
  let hl = null;
  let stageHover = null;
  function box(el, color, tag, dashed) {
    if (!el || !el.getBoundingClientRect) return [];
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return [];
    const w = Math.max(1, 2 / scale);
    const b = document.createElement('b');
    const off = dashed || (el.hasAttribute && el.hasAttribute('data-studio-off'));
    b.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:${w}px ${off ? 'dashed' : 'solid'} ${color};`;
    if (!tag) return [b];
    const i = document.createElement('i');
    i.textContent = describe(el).name;
    i.style.cssText = `left:${r.left}px;top:${Math.max(0, r.top - 20 / scale)}px;background:${color};transform:scale(${1 / scale});`;
    return [b, i];
  }
  function draw() {
    if (PLAYER) return;
    if (!hl) {
      hl = document.createElement('div');
      hl.id = '__studio_hl';
      document.documentElement.appendChild(hl);
    }
    const out = [];
    for (const k of marks.hover.slice(0, 40)) out.push(...box(els[k], '#7cc4ff', marks.hover.length === 1, false));
    if (stageHover && !marks.sel.includes(keyOf(stageHover))) out.push(...box(stageHover, '#7cc4ff', true, true));
    for (const k of marks.sel.slice(0, 40)) out.push(...box(els[k], '#ffb020', true, false));
    hl.replaceChildren(...out);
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
  let loop = PLAYER;
  function tick(now) {
    if (!playing) return;
    const dt = last ? (now - last) / 1000 : 0;
    last = now;
    seek(t + dt, true);
    post({ type: 'time', t, playing });
    if (t >= duration && loop) {
      t = from();
      last = 0;
      seek(t);
    } else if (t >= duration) {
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
      if (t >= duration - 0.01) t = from();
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
      const read = (p) => {
        try {
          const v = window.gsap.getProperty(els[m.key], p);
          return typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
        } catch (_) {
          return null;
        }
      };
      if (m.props) post({ type: 'probe', id: m.id, value: Object.fromEntries(m.props.map((p) => [p, read(p)])) });
      else post({ type: 'probe', id: m.id, value: read(m.prop) });
    } else if (m.type === 'loop') {
      loop = Boolean(m.on);
    } else if (m.type === 'rescan') collect();
  });

  // the stage: hover shows what a click would pick, a click picks (the editor gets the chain from
  // the element up), dragging the selected or an animated element moves it and the editor writes
  // the new x and y as a keyframe at the playhead. shift keeps one axis
  const skipEl = (el) => !el || el === document.body || el === document.documentElement || (hl && hl.contains(el));
  const chainOf = (el) => {
    const out = [];
    for (let e = el; e && !skipEl(e); e = e.parentElement) out.push(e);
    return out;
  };
  const parentScale = (el) => {
    const p = el && el.parentElement;
    if (!p || !p.offsetWidth) return 1;
    return p.getBoundingClientRect().width / p.offsetWidth || 1;
  };
  let press = null;
  if (!PLAYER) {
    addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const chain = chainOf(e.target);
        const el = chain.find((x) => marks.sel.includes(keyOf(x))) || chain.find((x) => animated.has(x)) || chain[0] || null;
        const g = window.gsap;
        press = { chain, el, x0: e.clientX, y0: e.clientY, moved: false, start: el && g ? { x: Number(g.getProperty(el, 'x')) || 0, y: Number(g.getProperty(el, 'y')) || 0 } : null, k: parentScale(el) };
      },
      true,
    );
    addEventListener(
      'pointermove',
      (e) => {
        if (press) {
          let dx = e.clientX - press.x0;
          let dy = e.clientY - press.y0;
          if (!press.moved && Math.hypot(dx, dy) < 4) return;
          if (!press.el || !press.start || playing) return;
          if (!press.moved) post({ type: 'pick', chain: [describe(press.el)], drag: true });
          press.moved = true;
          if (e.shiftKey) {
            if (Math.abs(dx) > Math.abs(dy)) dy = 0;
            else dx = 0;
          }
          press.x = Math.round((press.start.x + dx / press.k) * 10) / 10;
          press.y = Math.round((press.start.y + dy / press.k) * 10) / 10;
          window.gsap.set(press.el, { x: press.x, y: press.y });
          stageHover = null;
          draw();
          post({ type: 'dragging', key: keyOf(press.el), x: press.x, y: press.y });
          return;
        }
        const el = skipEl(e.target) ? null : e.target;
        if (el !== stageHover) {
          stageHover = el;
          draw();
        }
      },
      true,
    );
    addEventListener(
      'pointerup',
      (e) => {
        if (!press) return;
        const p = press;
        press = null;
        if (p.moved && p.x !== undefined) post({ type: 'moved', key: keyOf(p.el), selector: describe(p.el).selector, x: p.x, y: p.y, from: p.start });
        else if (!p.moved) post({ type: 'pick', chain: p.chain.map(describe), alt: e.altKey });
      },
      true,
    );
    document.addEventListener('pointerleave', () => {
      stageHover = null;
      draw();
    });
    addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
  }

  window.__studioMotion = {
    ready: false,
    poster() {
      const r = root();
      const at = r ? parseFloat(r.getAttribute('data-poster')) : NaN;
      seek(Number.isFinite(at) ? at : duration * 0.4);
    },
  };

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
