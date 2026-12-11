// demo cast, injected with the picker. real people in a frame (discord participants of clips, the
// signed in account, share users, users in api responses) are shown under made up names and
// avatars, so captures and promos never carry a real gamertag. this side finds people and swaps
// what is on screen; the host keeps one mapping for every frame (local/cast.json)
(() => {
  if (window.__studioCast) return;
  const TAG = '__studio__';
  const send = (msg) => console.debug(TAG + JSON.stringify(msg));

  let on = false;
  let byId = new Map();
  let re = null;
  let names = new Map();
  // what the app wrote, so a swap can be undone and a later app write is told apart from ours
  const textOrig = new WeakMap();
  const textOurs = new WeakMap();
  const attrOrig = new WeakMap();
  const ATTRS = ['alt', 'title', 'aria-label', 'placeholder'];
  const AVATAR = /cdn\.discordapp\.com\/avatars\/(\d+)\//;

  // finding people
  const seen = new Map();
  let reportTimer = 0;
  const learn = (id, list, self) => {
    if (!id) return;
    id = String(id);
    const set = seen.get(id) || new Set();
    let grew = !seen.has(id);
    for (const n of list) {
      const v = typeof n === 'string' ? n.trim() : '';
      if (v.length >= 2 && !set.has(v)) {
        set.add(v);
        grew = true;
      }
    }
    seen.set(id, set);
    if (self) selfId = id;
    if (!grew) return;
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => send({ t: 'people', self: selfId, list: [...seen].map(([pid, s]) => ({ id: pid, names: [...s] })) }), 250);
  };
  let selfId = null;
  let harvested = false;
  const NAME_KEYS = ['username', 'displayName', 'display_name', 'global_name', 'globalName', 'nick', 'name'];
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const id = v.discordId || v.discord_id || (v.username && v.id);
    if (id && /^\d{15,21}$/.test(String(id)) && (v.username || v.global_name || v.displayName)) learn(id, NAME_KEYS.map((k) => v[k]));
    for (const k in v) if (v[k] && typeof v[k] === 'object') walk(v[k], depth + 1);
  };
  const harvest = async () => {
    try {
      const roster = await window.clips?.getClipParticipants?.();
      walk(roster, 0);
    } catch (_) {}
    try {
      walk(await window.clips?.getShareUsers?.(), 0);
    } catch (_) {}
    try {
      // vite serves the app's own modules, this is the instance the app runs
      const me = (await import('/feed/me.ts')).getCachedMe?.();
      if (me) learn(me.discordId || me.id, NAME_KEYS.map((k) => me[k]), true);
    } catch (_) {}
  };
  // feed, profiles and comments come over fetch
  const realFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await realFetch.apply(this, args);
    try {
      const url = String(res.url || '');
      if (!/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url) && (res.headers.get('content-type') || '').includes('json')) {
        res.clone().json().then((j) => walk(j, 0), () => {});
      }
    } catch (_) {}
    return res;
  };

  // swapping
  const skip = (n) => {
    const el = n.nodeType === 1 ? n : n.parentElement;
    return !el || el.closest('[data-studio], script, style, textarea');
  };
  const swapText = (node) => {
    if (skip(node)) return;
    const cur = node.nodeValue;
    if (textOurs.get(node) === cur) return;
    textOrig.set(node, cur);
    if (!on || !re) return;
    re.lastIndex = 0;
    if (!re.test(cur)) return;
    re.lastIndex = 0;
    const next = cur.replace(re, (m) => names.get(m) || m);
    textOurs.set(node, next);
    node.nodeValue = next;
  };
  const swapEl = (el) => {
    if (skip(el)) return;
    let saved = attrOrig.get(el);
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v == null || (saved && saved['~' + a] === v)) continue;
      saved = saved || {};
      saved[a] = v;
      let next = v;
      if (on && re) {
        re.lastIndex = 0;
        next = v.replace(re, (m) => names.get(m) || m);
      }
      saved['~' + a] = next;
      attrOrig.set(el, saved);
      if (next !== v) el.setAttribute(a, next);
    }
    if (el.tagName === 'IMG') {
      const src = el.getAttribute('src') || '';
      if (saved && saved['~src'] === src) return;
      const m = src.match(AVATAR);
      if (!m) return;
      saved = saved || {};
      saved.src = src;
      if (!on) return;
      const p = byId.get(m[1]) || { id: m[1], name: '?', hue: hueOf(m[1]) };
      const next = avatarOf(p);
      saved['~src'] = next;
      attrOrig.set(el, saved);
      el.removeAttribute('srcset');
      el.setAttribute('src', next);
    }
  };
  const sweep = (root) => {
    if (root.nodeType === 3) return swapText(root);
    if (root.nodeType !== 1) return;
    swapEl(root);
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      if (n.nodeType === 3) swapText(n);
      else swapEl(n);
    }
  };
  const restore = () => {
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      if (n.nodeType === 3) {
        const o = textOrig.get(n);
        if (o != null && textOurs.get(n) === n.nodeValue) n.nodeValue = o;
        textOurs.delete(n);
      } else {
        const saved = attrOrig.get(n);
        if (!saved) continue;
        for (const a of [...ATTRS, 'src']) if (saved[a] != null && n.getAttribute(a) === saved['~' + a]) n.setAttribute(a, saved[a]);
        attrOrig.delete(n);
      }
    }
  };

  const hueOf = (id) => {
    let h = 0;
    for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 360;
  };
  const avatars = new Map();
  const avatarOf = (p) => {
    const key = `${p.name}|${p.hue}`;
    if (!avatars.has(key)) {
      const letter = (p.name[0] || '?').toUpperCase().replace(/[<&>"]/g, '');
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="hsl(${p.hue} 55% 42%)"/><circle cx="32" cy="80" r="34" fill="hsl(${p.hue} 60% 62%)"/><text x="32" y="38" font-family="Inter, Segoe UI, Arial" font-size="26" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`;
      avatars.set(key, `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
    }
    return avatars.get(key);
  };

  const mo = new MutationObserver((list) => {
    if (!on) return;
    for (const m of list) {
      if (m.type === 'characterData') swapText(m.target);
      else if (m.type === 'attributes') swapEl(m.target);
      else for (const n of m.addedNodes) sweep(n);
    }
  });
  mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRS, 'src'] });

  window.__studioCast = {
    // people: [{ id, names, name, hue }], the host leaves out who keeps their real name
    set(next) {
      const wasOn = on;
      on = Boolean(next && next.on);
      byId = new Map((next.people || []).map((p) => [String(p.id), p]));
      names = new Map();
      for (const p of next.people || []) for (const n of p.names || []) if (n.length >= 2 && n !== p.name) names.set(n, p.name);
      const alts = [...names.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      re = alts.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alts.join('|')})(?![\\p{L}\\p{N}_])`, 'gu') : null;
      if (wasOn) restore();
      if (on && document.body) sweep(document.body);
      // the roster scan reads every clip's sidecar in main.js, only worth it with the cast on
      if (on && !harvested) {
        harvested = true;
        void harvest();
      }
    },
    harvest,
    people: () => [...seen].map(([id, s]) => ({ id, names: [...s] })),
  };
})();
