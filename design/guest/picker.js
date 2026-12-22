// runs inside every frame (injected by the host after each load, survives hmr). draws hover and
// selection boxes over the app and reports elements back through console.debug, which the host
// reads with 'console-message'. nothing here touches the app's own state
(() => {
  if (window.__studio) return;
  const TAG = '__studio__';
  const send = (msg) => console.debug(TAG + JSON.stringify(msg));
  const Z = 2147483646;
  let tool = 'use';
  let hoverEl = null;
  // the primary pick, the one the panel and the handles work on
  let selEl = null;
  // shift click adds more; style edits go to all of them
  let others = [];
  let editing = null;
  let previewProps = null;
  // leave() presses outside on purpose, the swallow below must let it through
  let dismissing = false;
  // state steps from the host send real clicks that are meant for the app
  let passing = false;

  const root = document.createElement('div');
  root.setAttribute('data-studio', '');
  root.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${Z};contain:strict`;
  const mk = (css) => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;display:none;box-sizing:border-box;' + css;
    root.appendChild(d);
    return d;
  };
  const hoverBox = mk('border:1px solid #c084fc;background:rgba(192,132,252,.06)');
  const hoverTag = mk('font:600 11px/1 Inter,system-ui,sans-serif;color:#0b0b10;background:#c084fc;padding:4px 6px;border-radius:4px;white-space:nowrap');
  const marginBox = mk('border-style:solid;border-color:rgba(251,146,60,.28)');
  const padBox = mk('border-style:solid;border-color:rgba(74,222,128,.22)');
  const selBox = mk('border:1.5px solid #a855f7;box-shadow:0 0 0 1px rgba(0,0,0,.35)');
  const handles = ['e', 's', 'se'].map((dir) => {
    const h = mk(`width:9px;height:9px;background:#fff;border:1.5px solid #a855f7;border-radius:2px;pointer-events:auto;cursor:${dir === 'e' ? 'ew' : dir === 's' ? 'ns' : 'nwse'}-resize`);
    h.dataset.dir = dir;
    return h;
  });
  const sizeTag = mk('font:600 10px/1 Inter,system-ui,sans-serif;color:#fff;background:#7e22ce;padding:3px 5px;border-radius:3px;white-space:nowrap');
  const otherBoxes = [];
  const otherBox = (i) => otherBoxes[i] || (otherBoxes[i] = mk('border:1.5px dashed #a855f7;background:rgba(168,85,247,.05)'));
  const attach = () => {
    if (!root.isConnected) document.documentElement.appendChild(root);
  };

  const isOurs = (el) => el && (el === root || root.contains(el));

  function cssPath(el) {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
      if (e.id && /^[a-z][\w-]*$/i.test(e.id)) {
        parts.unshift('#' + e.id);
        break;
      }
      let part = e.tagName.toLowerCase();
      const cls = [...e.classList].filter((c) => /^[a-z_-][\w-]*$/i.test(c)).slice(0, 3);
      if (cls.length) part += '.' + cls.join('.');
      const parent = e.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === e.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(e) + 1})`;
      }
      parts.unshift(part);
    }
    return parts.join(' > ');
  }

  function fiberOf(el) {
    const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
    return k ? el[k] : null;
  }

  function reactInfo(el) {
    const f = fiberOf(el);
    if (!f) return { components: [], source: null };
    const src = f._debugSource || null;
    const components = [];
    let ownerSource = null;
    for (let x = f.return; x && components.length < 5; x = x.return) {
      const t = x.type;
      if (typeof t === 'function' || (t && typeof t === 'object' && (t.render || t.type))) {
        const fn = typeof t === 'function' ? t : t.render || t.type;
        const name = (t.displayName || (fn && (fn.displayName || fn.name)) || '').replace(/^_+/, '');
        if (name && !/^(Anonymous|Fragment|Suspense)$/.test(name)) {
          components.push(name);
          if (!ownerSource && x._debugSource) ownerSource = x._debugSource;
        }
      }
    }
    const pick = (s) => (s ? { file: s.fileName, line: s.lineNumber, col: s.columnNumber } : null);
    return { components, source: pick(src), ownerSource: pick(ownerSource) };
  }

  function specificity(sel) {
    const s = sel.replace(/:not\(([^)]*)\)/g, ' $1').replace(/::?(before|after|first-line|first-letter|placeholder|selection)\b/g, ' ');
    const a = (s.match(/#[\w-]+/g) || []).length;
    const b = (s.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) || []).length;
    const c = (s.replace(/[#.][\w-]+|\[[^\]]+\]|:[\w-]+(\([^)]*\))?/g, ' ').match(/\b[a-z][\w-]*/gi) || []).length;
    return a * 10000 + b * 100 + c;
  }

  function matchedRules(el) {
    const out = [];
    let order = 0;
    const walk = (rules, media, file) => {
      for (const r of rules) {
        order++;
        if (r.type === 1) {
          // a selector list matches if any part does; keep the part that hit for specificity
          let hit = null;
          for (const part of r.selectorText.split(/,(?![^(]*\))/)) {
            try {
              if (el.matches(part.trim())) hit = hit && specificity(hit) >= specificity(part) ? hit : part.trim();
            } catch (_) {}
          }
          if (!hit) continue;
          const decls = [];
          for (let i = 0; i < r.style.length; i++) {
            const name = r.style[i];
            decls.push({ name, value: r.style.getPropertyValue(name), important: r.style.getPropertyPriority(name) === 'important' });
          }
          out.push({ selector: r.selectorText, hit, spec: specificity(hit), order, media, file, decls });
        } else if (r.cssRules && (r.type === 4 || r.type === 12 || r.type === 18 || r.type === 0)) {
          if (r.type === 4 && !window.matchMedia(r.media.mediaText).matches) continue;
          walk(r.cssRules, r.type === 4 ? r.media.mediaText : media, file);
        }
      }
    };
    for (const sheet of document.styleSheets) {
      const node = sheet.ownerNode;
      const file = (node && node.getAttribute && node.getAttribute('data-vite-dev-id')) || sheet.href || null;
      try {
        walk(sheet.cssRules, null, file);
      } catch (_) {}
    }
    return out.sort((x, y) => y.spec - x.spec || y.order - x.order);
  }

  const COMPUTED = ['display', 'position', 'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'gap', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'color', 'text-align', 'background-color', 'background-image', 'border-radius', 'border-top-width', 'border-top-style', 'border-top-color', 'opacity', 'box-shadow', 'overflow-x', 'overflow-y', 'z-index', 'flex-grow', 'flex-shrink', 'flex-basis'];

  function ownText(el) {
    if (!el.childNodes.length) return null;
    for (const n of el.childNodes) if (n.nodeType !== 3) return null;
    const t = el.textContent.trim();
    return t ? t : null;
  }

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  function info(el) {
    const cs = getComputedStyle(el);
    const computed = {};
    for (const p of COMPUTED) computed[p] = cs.getPropertyValue(p);
    return {
      path: cssPath(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: [...el.classList],
      text: ownText(el),
      rect: rectOf(el),
      viewport: { w: innerWidth, h: innerHeight },
      ...reactInfo(el),
      computed,
      rules: matchedRules(el),
      inline: el.getAttribute('style'),
      children: el.children.length,
      hasParent: !!(el.parentElement && el.parentElement !== document.body && el.parentElement !== document.documentElement),
    };
  }

  function place(box, r) {
    box.style.display = 'block';
    box.style.left = r.x + 'px';
    box.style.top = r.y + 'px';
    box.style.width = r.w + 'px';
    box.style.height = r.h + 'px';
  }

  function label(el) {
    const ri = reactInfo(el);
    const cls = [...el.classList].slice(0, 2).map((c) => '.' + c).join('');
    return `${ri.components[0] ? ri.components[0] + '  ' : ''}${el.tagName.toLowerCase()}${cls}`;
  }

  function drawHover() {
    if (!hoverEl || hoverEl === selEl || tool === 'use' || tool === 'select') {
      hoverBox.style.display = hoverTag.style.display = 'none';
      return;
    }
    const r = rectOf(hoverEl);
    place(hoverBox, r);
    hoverTag.textContent = `${label(hoverEl)}  ${Math.round(r.w)} x ${Math.round(r.h)}`;
    hoverTag.style.display = 'block';
    hoverTag.style.left = Math.max(2, Math.min(r.x, innerWidth - hoverTag.offsetWidth - 2)) + 'px';
    hoverTag.style.top = (r.y > 24 ? r.y - 22 : r.y + r.h + 4) + 'px';
  }

  function drawSel() {
    const show = selEl && selEl.isConnected && tool !== 'use' && tool !== 'select';
    const live = show ? others.filter((o) => o.isConnected) : [];
    otherBoxes.forEach((b, i) => {
      if (i < live.length) place(b, rectOf(live[i]));
      else b.style.display = 'none';
    });
    // margins, padding and handles only make sense for one element
    const single = show && !live.length;
    selBox.style.display = show ? 'block' : 'none';
    for (const b of [marginBox, padBox, sizeTag, ...handles]) b.style.display = single ? 'block' : 'none';
    if (!show) return;
    if (!single) {
      place(selBox, rectOf(selEl));
      return;
    }
    const r = rectOf(selEl);
    const cs = getComputedStyle(selEl);
    const n = (p) => parseFloat(cs.getPropertyValue(p)) || 0;
    place(selBox, r);
    const m = [n('margin-top'), n('margin-right'), n('margin-bottom'), n('margin-left')];
    place(marginBox, { x: r.x - m[3], y: r.y - m[0], w: r.w + m[1] + m[3], h: r.h + m[0] + m[2] });
    marginBox.style.borderWidth = m.map((v) => Math.max(0, v) + 'px').join(' ');
    const p = [n('padding-top') + n('border-top-width'), n('padding-right') + n('border-right-width'), n('padding-bottom') + n('border-bottom-width'), n('padding-left') + n('border-left-width')];
    place(padBox, r);
    padBox.style.borderWidth = p.map((v) => v + 'px').join(' ');
    const at = { e: [r.x + r.w, r.y + r.h / 2], s: [r.x + r.w / 2, r.y + r.h], se: [r.x + r.w, r.y + r.h] };
    for (const h of handles) {
      const [x, y] = at[h.dataset.dir];
      h.style.left = x - 4.5 + 'px';
      h.style.top = y - 4.5 + 'px';
    }
    sizeTag.textContent = `${Math.round(r.w)} x ${Math.round(r.h)}`;
    sizeTag.style.left = r.x + r.w / 2 - sizeTag.offsetWidth / 2 + 'px';
    sizeTag.style.top = Math.min(innerHeight - 18, r.y + r.h + 6) + 'px';
  }

  let raf = 0;
  function redraw() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      attach();
      drawHover();
      drawSel();
    });
  }

  let rectTimer = 0;
  function reportRect() {
    clearTimeout(rectTimer);
    rectTimer = setTimeout(() => {
      if (selEl && selEl.isConnected) send({ t: 'rect', path: cssPath(selEl), rect: rectOf(selEl) });
    }, 60);
  }

  function select(el, why, add = false) {
    clearPreview();
    if (add && selEl && el) {
      // shift click on a picked element takes it out, on a new one adds it and makes it the primary
      const all = [...others, selEl];
      const i = all.indexOf(el);
      if (i >= 0) all.splice(i, 1);
      else all.push(el);
      selEl = all.pop() || null;
      others = all;
    } else {
      selEl = el;
      others = [];
    }
    redraw();
    send(selEl ? { t: 'select', why, info: info(selEl), more: others.filter((o) => o.isConnected).map(info) } : { t: 'select', why, info: null, more: [] });
  }

  const active = () => tool === 'inspect' || tool === 'comment';

  function targetAt(e) {
    let el = e.target;
    if (isOurs(el)) return null;
    // svg internals are rarely what anyone means, the svg itself is
    while (el && el.ownerSVGElement) el = el.ownerSVGElement;
    return el && el.nodeType === 1 ? el : null;
  }

  const swallow = (e) => {
    if (!active() || editing || dismissing || passing) return;
    if (isOurs(e.target) && e.target.dataset && e.target.dataset.dir) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  window.addEventListener('pointermove', (e) => {
    if (!active() || editing || resizing) return;
    const el = targetAt(e);
    if (el !== hoverEl) {
      hoverEl = el;
      redraw();
    }
  }, true);
  window.addEventListener('pointerleave', () => {
    hoverEl = null;
    redraw();
  }, true);
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'contextmenu', 'auxclick']) window.addEventListener(type, swallow, true);
  window.addEventListener('click', (e) => {
    if (!active() || editing || passing) return;
    if (isOurs(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const el = targetAt(e);
    if (el) select(el, tool === 'comment' ? 'comment' : 'click', e.shiftKey);
  }, true);
  window.addEventListener('dblclick', (e) => {
    if (!active() || editing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const el = targetAt(e);
    if (el && ownText(el) != null) startEdit(el);
  }, true);
  window.addEventListener('keydown', (e) => {
    if (!active() || editing) return;
    if (e.key === 'Escape') {
      select(null, 'key');
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  // a studio zoom (canvas zoom, 1:1 captures) changes the element size and the zoom factor in two
  // steps, so the page sees a passing resize and its scrollers get clamped. the app closes menus and
  // popovers on resize and scroll, which would wipe a frame's state on every capture
  let held = null;
  const hush = (e) => {
    if (held) e.stopImmediatePropagation();
  };
  window.addEventListener('resize', hush, true);
  window.addEventListener('scroll', hush, true);
  function hold(ms) {
    if (!held) {
      const scrolls = [];
      for (const el of document.querySelectorAll('body *')) {
        if ((el.scrollTop > 0 || el.scrollLeft > 0) && !isOurs(el)) scrolls.push({ el, top: el.scrollTop, left: el.scrollLeft });
      }
      held = { w: innerWidth, h: innerHeight, scrolls, timer: 0 };
    }
    clearTimeout(held.timer);
    // A previous double-rAF release may still be queued when a new capture starts.
    const h = held = { ...held };
    h.timer = setTimeout(() => {
      if (held !== h) return;
      for (const s of h.scrolls) {
        if (s.el.isConnected && (s.el.scrollTop !== s.top || s.el.scrollLeft !== s.left)) s.el.scrollTo(s.left, s.top);
      }
      // the scroll events from that land a frame later, still hushed
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (held !== h) return;
        held = null;
        if (innerWidth !== h.w || innerHeight !== h.h) window.dispatchEvent(new Event('resize'));
        redraw();
        reportRect();
      }));
    }, ms);
  }
  window.addEventListener('scroll', () => {
    redraw();
    reportRect();
  }, true);
  window.addEventListener('resize', () => {
    redraw();
    reportRect();
  });
  new MutationObserver(() => {
    if (selEl || hoverEl) redraw();
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });

  // inline text edit: the element goes contenteditable, the host writes the change back to the jsx
  function startEdit(el) {
    const before = el.textContent;
    editing = el;
    select(el, 'edit');
    el.setAttribute('contenteditable', 'plaintext-only');
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(range);
    const finish = (keep) => {
      el.removeEventListener('keydown', onKey, true);
      el.removeEventListener('blur', onBlur, true);
      el.removeAttribute('contenteditable');
      editing = null;
      const after = el.textContent;
      if (!keep) el.textContent = before;
      else if (after.trim() !== before.trim()) send({ t: 'text', path: cssPath(el), before: before.trim(), after: after.trim(), info: info(el) });
      redraw();
    };
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    };
    const onBlur = () => finish(true);
    el.addEventListener('keydown', onKey, true);
    el.addEventListener('blur', onBlur, true);
  }

  // element resize: inline preview while dragging, the host writes width/height on release
  let resizing = null;
  for (const h of handles) {
    h.addEventListener('pointerdown', (e) => {
      if (!selEl) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      h.setPointerCapture(e.pointerId);
      const r = rectOf(selEl);
      resizing = { dir: h.dataset.dir, sx: e.clientX, sy: e.clientY, w: r.w, h: r.h, oldW: selEl.style.width, oldH: selEl.style.height };
    });
    h.addEventListener('pointermove', (e) => {
      if (!resizing) return;
      const snap = (v) => (e.shiftKey ? v : Math.round(v / 2) * 2);
      if (resizing.dir !== 's') selEl.style.width = snap(Math.max(1, resizing.w + e.clientX - resizing.sx)) + 'px';
      if (resizing.dir !== 'e') selEl.style.height = snap(Math.max(1, resizing.h + e.clientY - resizing.sy)) + 'px';
      redraw();
    });
    h.addEventListener('pointerup', () => {
      if (!resizing) return;
      const props = {};
      if (resizing.dir !== 's') props.width = selEl.style.width;
      if (resizing.dir !== 'e') props.height = selEl.style.height;
      selEl.style.width = resizing.oldW;
      selEl.style.height = resizing.oldH;
      // keep the look until the written css arrives over hmr
      preview(props);
      resizing = null;
      send({ t: 'resize', path: cssPath(selEl), props, info: info(selEl) });
    });
  }

  // style preview: inline values on the selected element until the file write comes back
  function preview(props) {
    if (!selEl) return;
    const els = [selEl, ...others];
    if (!previewProps) previewProps = els.map((el) => ({ el, old: el.getAttribute('style') }));
    for (const el of els) {
      for (const [k, v] of Object.entries(props)) {
        if (v === '' || v == null) el.style.removeProperty(k);
        else el.style.setProperty(k, v, 'important');
      }
    }
    redraw();
  }
  function clearPreview() {
    if (!previewProps) return;
    const list = previewProps;
    previewProps = null;
    for (const { el, old } of list) {
      if (old == null) el.removeAttribute('style');
      else el.setAttribute('style', old);
    }
    redraw();
  }

  // vite swaps a css module's <style> on hmr; once the write is in, drop the inline preview
  new MutationObserver((list) => {
    if (!previewProps) return;
    for (const m of list) {
      const t = m.target.nodeType === 3 ? m.target.parentNode : m.target;
      if (t && t.tagName === 'STYLE') {
        setTimeout(clearPreview, 50);
        return;
      }
    }
  }).observe(document.head, { subtree: true, childList: true, characterData: true });

  window.__studio = {
    setTool(next) {
      tool = next;
      if (!active()) hoverEl = null;
      document.documentElement.style.cursor = active() ? (tool === 'comment' ? 'crosshair' : 'default') : '';
      redraw();
    },
    selectPath(path, add) {
      const el = path ? document.querySelector(path) : null;
      select(el, 'host', Boolean(add));
      if (el) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return !!el;
    },
    parent() {
      if (selEl && selEl.parentElement && selEl.parentElement !== document.documentElement) select(selEl.parentElement, 'parent');
    },
    child() {
      if (selEl && selEl.firstElementChild) select(selEl.firstElementChild, 'child');
    },
    refresh() {
      if (selEl && selEl.isConnected) send({ t: 'select', why: 'refresh', info: info(selEl), more: others.filter((o) => o.isConnected).map(info) });
    },
    preview,
    clearPreview,
    editText() {
      if (selEl && ownText(selEl) != null) startEdit(selEl);
    },
    clear() {
      select(null, 'host');
    },
    // privacy mask: blur what matches, for captures and promos that must not show names
    setMask(on, selectors) {
      let st = document.getElementById('studio-mask');
      if (!st) {
        st = document.createElement('style');
        st.id = 'studio-mask';
        document.head.appendChild(st);
      }
      const list = (selectors || []).filter(Boolean);
      st.textContent = on && list.length ? `${list.join(',\n')} { filter: blur(7px) saturate(0.6) !important; }` : '';
    },
    // crops for comments should show the app, not our boxes
    overlay(show) {
      root.style.display = show ? '' : 'none';
    },
    rectOf(path) {
      const el = document.querySelector(path);
      return el ? rectOf(el) : null;
    },
    passthrough(on) {
      passing = Boolean(on);
    },
    hold,
    // a pooled copy leaving its frame: popovers get an outside press so they close (Escape would
    // navigate back in settings), and the scroll positions are handed to the host for that frame
    leave() {
      dismissing = true;
      try {
        if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) document.body.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 1, clientY: 1 }));
      } finally {
        dismissing = false;
      }
      const out = [];
      for (const el of document.querySelectorAll('body *')) {
        if ((el.scrollTop > 0 || el.scrollLeft > 0) && !isOurs(el)) out.push({ path: cssPath(el), top: el.scrollTop, left: el.scrollLeft });
      }
      return out;
    },
    // and arriving at one: whatever the last frame scrolled goes back to the top, then this frame's own
    arrive(list) {
      for (const el of document.querySelectorAll('body *')) {
        if ((el.scrollTop > 0 || el.scrollLeft > 0) && !isOurs(el)) el.scrollTo(0, 0);
      }
      for (const s of list || []) {
        const el = document.querySelector(s.path);
        if (el) el.scrollTo(s.left, s.top);
      }
    },
  };
  attach();
  send({ t: 'hello' });
})();
