'use strict';
// motion editor writeback. a tween knows the line and column of the call that made it (guest/motion.js
// reads it off the stack), that call is found again with acorn and only its arguments change:
// a literal is replaced, an expression keeps its shape and gets an offset (b(3.5) + 0.12), so beat
// math and shared helpers stay readable. clips are data-* attributes in the html, css animations
// their animation declarations. one undo stack for every file the editor touched

const fs = require('fs');
const acorn = require('acorn');

const METHODS = new Set(['to', 'from', 'fromTo', 'set']);
const UNDO_MAX = 80;

const fmt = (n) => String(Math.round(n * 10000) / 10000);

function lineColToOffset(text, line, col) {
  let at = 0;
  for (let i = 1; i < line; i++) {
    const nl = text.indexOf('\n', at);
    if (nl < 0) return -1;
    at = nl + 1;
  }
  return at + col - 1;
}

const lineOf = (text, offset) => {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

// inline classic and module scripts, json and templates are skipped
function scripts(text, isJs) {
  if (isJs) return [{ start: 0, end: text.length, module: /^\s*(import|export)\b/m.test(text) }];
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (let m; (m = re.exec(text)); ) {
    const attrs = m[1];
    if (/\bsrc\s*=/.test(attrs)) continue;
    const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs) || [])[1];
    if (type && !/^(module|text\/javascript|application\/javascript)$/i.test(type)) continue;
    const start = m.index + m[0].indexOf('>') + 1;
    out.push({ start, end: start + m[2].length, module: type === 'module' });
  }
  return out;
}

function walk(node, fn, parent) {
  if (!node || typeof node.type !== 'string') return;
  fn(node, parent);
  for (const k of Object.keys(node)) {
    if (k === 'parent') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((x) => walk(x, fn, node));
    else if (v && typeof v.type === 'string') walk(v, fn, node);
  }
}

const parse = (code, module) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowHashBang: true });

function makeMotion({ resolve }) {
  const undo = [];

  // a sub composition's inline scripts run from the editor's runtime with a sourceURL of
  // <file>?inline=<n>, their lines count from the start of that script
  function load(url) {
    const u = new URL(url);
    const inline = u.searchParams.has('inline') ? Number(u.searchParams.get('inline')) : null;
    u.search = '';
    u.hash = '';
    const abs = resolve(u.href);
    if (!abs) throw new Error(`${url} is not in a folder from local/sources.json`);
    return { abs, url: u.href, text: fs.readFileSync(abs, 'utf8'), isJs: /\.m?js$/i.test(abs), inline };
  }

  function scriptAt(f, line, col) {
    const list = scripts(f.text, f.isJs);
    if (f.inline !== null) {
      const sc = list[f.inline];
      if (!sc) throw new Error(`no inline script ${f.inline} in ${f.abs}`);
      const code = f.text.slice(sc.start, sc.end);
      return { sc, pos: sc.start + lineColToOffset(code, line, col) };
    }
    const pos = lineColToOffset(f.text, line, col);
    const sc = list.find((s) => pos >= s.start && pos <= s.end);
    if (!sc) throw new Error(`no script at ${line}:${col}`);
    return { sc, pos };
  }

  // the gsap call at a stack position: v8 points at the method name of tl.to(...)
  function findCall(site) {
    const f = load(site.url);
    const { sc, pos } = scriptAt(f, site.line, site.col);
    const code = f.text.slice(sc.start, sc.end);
    const ast = parse(code, sc.module);
    const local = pos - sc.start;
    let exact = null;
    let inner = null;
    const parents = new Map();
    walk(ast, (n, parent) => {
      parents.set(n, parent);
      if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed) return;
      if (!METHODS.has(n.callee.property.name)) return;
      if (n.callee.property.start === local) exact = n;
      if (n.start <= local && local <= n.end && (!inner || n.end - n.start < inner.end - inner.start)) inner = n;
    });
    const call = exact || inner;
    if (!call) throw new Error(`no gsap call at ${site.line}:${site.col}`);
    return { ...f, sc, code, ast, parents, call, method: call.callee.property.name };
  }

  // number edits keep the expression: literals change, an expression gets or updates a + offset
  function shift(code, node, delta) {
    const text = code.slice(node.start, node.end);
    if (node.type === 'Literal' && typeof node.value === 'number') return fmt(node.value + delta);
    if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument.type === 'Literal') return fmt(-node.argument.value + delta);
    if (node.type === 'BinaryExpression' && (node.operator === '+' || node.operator === '-') && node.right.type === 'Literal' && typeof node.right.value === 'number') {
      const k = (node.operator === '+' ? node.right.value : -node.right.value) + delta;
      const left = code.slice(node.left.start, node.left.end);
      if (Math.abs(k) < 1e-4) return left;
      return `${left} ${k < 0 ? '-' : '+'} ${fmt(Math.abs(k))}`;
    }
    const simple = ['CallExpression', 'Identifier', 'MemberExpression'].includes(node.type);
    return `${simple ? text : `(${text})`} ${delta < 0 ? '-' : '+'} ${fmt(Math.abs(delta))}`;
  }

  // "<", "-=0.2", "label+=1" stay what they are with the number moved
  function shiftPosition(code, node, delta) {
    if (node.type !== 'Literal' || typeof node.value !== 'string') return shift(code, node, delta);
    const q = code[node.start];
    const v = node.value;
    let m = /^(.*?)([+-]=)(-?[\d.]+)$/.exec(v);
    if (m) {
      const k = (m[2] === '+=' ? 1 : -1) * parseFloat(m[3]) + delta;
      return `${q}${m[1]}${k < 0 ? '-=' : '+='}${fmt(Math.abs(k))}${q}`;
    }
    m = /^([<>])(-?[\d.]+)?$/.exec(v);
    if (m) return `${q}${m[1]}${fmt((parseFloat(m[2]) || 0) + delta)}${q}`;
    return `${q}${v}${delta < 0 ? '-=' : '+='}${fmt(Math.abs(delta))}${q}`;
  }

  const keyName = (p) => (p.key.type === 'Identifier' ? p.key.name : p.key.value);
  const quote = (code, n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? code[n.start] : "'");
  const valueText = (v, q = "'") => (typeof v === 'number' ? fmt(v) : typeof v === 'boolean' ? String(v) : `${q}${String(v).replace(new RegExp(q, 'g'), '\\' + q)}${q}`);

  // the edit for a key in a vars argument: its value replaced, or an add that finish() folds into one
  // edit per argument. a vars object that is a variable (pop) becomes { ...pop, key } so other
  // tweens sharing it don't change
  function setKey(code, arg, key, value) {
    if (arg.type === 'ObjectExpression') {
      const props = arg.properties.filter((p) => p.type === 'Property' && !p.computed && keyName(p) === key);
      const p = props[props.length - 1];
      // a spread after the key would win over it, so the key moves to the end instead
      const later = p && arg.properties.slice(arg.properties.indexOf(p) + 1).some((x) => x.type === 'SpreadElement');
      if (p && !later) return [{ start: p.value.start, end: p.value.end, text: value(p.value) }];
    }
    return [{ add: arg, key, text: value(null) }];
  }

  function finish(code, edits) {
    const out = edits.filter((e) => !e.add);
    const byArg = new Map();
    for (const e of edits.filter((x) => x.add)) byArg.set(e.add, [...(byArg.get(e.add) || []), `${e.key}: ${e.text}`]);
    for (const [arg, adds] of byArg) {
      const list = adds.join(', ');
      if (arg.type !== 'ObjectExpression') out.push({ start: arg.start, end: arg.end, text: `{ ...${code.slice(arg.start, arg.end)}, ${list} }` });
      else if (!arg.properties.length) out.push({ start: arg.start, end: arg.end, text: `{ ${list} }` });
      else {
        const last = arg.properties[arg.properties.length - 1];
        out.push({ start: last.end, end: last.end, text: `, ${list}` });
      }
    }
    return out;
  }

  function save(abs, before, after) {
    if (before === after) return false;
    undo.push({ abs, before });
    if (undo.length > UNDO_MAX) undo.shift();
    fs.writeFileSync(abs, after);
    return true;
  }

  function apply(f, edits) {
    let code = f.code;
    for (const e of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, e.start) + e.text + code.slice(e.end);
    save(f.abs, f.text, f.text.slice(0, f.sc.start) + code + f.text.slice(f.sc.end));
    return { file: f.abs };
  }

  const argsOf = (method) => ({ varsAt: method === 'fromTo' ? 2 : 1, posAt: method === 'fromTo' ? 3 : 2 });

  // change: { start: delta s, duration: { from, to }, ease, prop: { key, value, old, from }, remove: [keys] }
  function editTween(site, change) {
    const f = findCall(site);
    const { call, code, method } = f;
    const args = call.arguments;
    const isGlobal = call.callee.object.type === 'Identifier' && call.callee.object.name === 'gsap';
    const { varsAt, posAt } = argsOf(method);
    const vars = args[varsAt];
    const edits = [];
    if (change.start) {
      const d = change.start;
      if (isGlobal) {
        if (!vars) throw new Error('that call has no vars to put a delay in');
        edits.push(...setKey(code, vars, 'delay', (n) => (n ? shift(code, n, d) : fmt(Math.max(0, d)))));
      } else if (args[posAt]) edits.push({ start: args[posAt].start, end: args[posAt].end, text: shiftPosition(code, args[posAt], d) });
      else {
        const last = args[args.length - 1];
        edits.push({ start: last.end, end: last.end, text: `, '${d < 0 ? '-=' : '+='}${fmt(Math.abs(d))}'` });
      }
    }
    if (change.duration) {
      if (!vars) throw new Error('that call has no vars');
      const { from, to } = change.duration;
      edits.push(...setKey(code, vars, 'duration', (n) => (n ? shift(code, n, to - from) : fmt(to))));
    }
    if (change.ease) {
      if (!vars) throw new Error('that call has no vars');
      edits.push(...setKey(code, vars, 'ease', (n) => valueText(change.ease, quote(code, n))));
    }
    for (const key of ['repeat', 'yoyo', 'stagger', 'repeatDelay']) {
      if (change[key] === undefined) continue;
      if (!vars) throw new Error('that call has no vars');
      edits.push(...setKey(code, vars, key, (n) => valueText(change[key], quote(code, n))));
    }
    if (change.prop) {
      const { key, value, old } = change.prop;
      let target = vars;
      if (change.prop.from) {
        if (method === 'fromTo') target = args[1];
        else if (method === 'from') target = vars;
        else throw new Error('a to() starts from wherever the element is, give it a from value with fromTo in the code or move the keyframe before it');
      }
      if (!target) throw new Error('that call has no vars');
      edits.push(...setKey(code, target, key, (n) => (typeof value === 'number' && n && typeof old === 'number' ? shift(code, n, value - old) : valueText(value, quote(code, n)))));
    }
    if (!edits.length) return { file: f.abs };
    return apply(f, finish(code, edits));
  }

  // a call made once, at statement level. a loop or helper makes several tweens from one line, those
  // are left to the code
  function statementOf(f) {
    const stmt = f.parents.get(f.call);
    if (!stmt || stmt.type !== 'ExpressionStatement') throw new Error('that tween is part of a bigger expression, change it in the code');
    for (let p = f.parents.get(stmt); p; p = f.parents.get(p)) {
      if (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(p.type) || /Function/.test(p.type)) throw new Error('that line runs in a loop or a function and makes more than one tween, change it in the code');
    }
    return stmt;
  }

  function removeTween(site) {
    const f = findCall(site);
    const stmt = statementOf(f);
    let start = stmt.start;
    let end = stmt.end;
    const lineStart = f.code.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = f.code.indexOf('\n', end);
    // the whole line goes when the call was alone on it
    if (!f.code.slice(lineStart, start).trim() && !f.code.slice(end, lineEnd < 0 ? f.code.length : lineEnd).trim()) {
      start = lineStart;
      end = lineEnd < 0 ? f.code.length : lineEnd + 1;
    }
    return apply(f, [{ start, end, text: '' }]);
  }

  // a new tween goes at the end of the anchor's paragraph, so it lands in the same section. that is
  // only safe when the next call has a fixed position: "<", "+=1" or no position read the timeline as
  // it is when they run, an extra tween before them would move them. otherwise it goes after the
  // last call on that timeline
  function addTween({ anchor, selector, method = 'to', vars, from, position }) {
    const f = findCall(anchor);
    const obj = f.code.slice(f.call.callee.object.start, f.call.callee.object.end);
    const anchorStmt = f.parents.get(f.call);
    const level = anchorStmt && f.parents.get(anchorStmt);
    const calls = [];
    walk(f.ast, (n) => {
      if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed || !METHODS.has(n.callee.property.name)) return;
      if (f.code.slice(n.callee.object.start, n.callee.object.end) === obj) calls.push(n);
    });
    const fixed = (c) => {
      const p = c.arguments[argsOf(c.callee.property.name).posAt];
      return p && !(p.type === 'Literal' && typeof p.value === 'string') && p.type !== 'TemplateLiteral';
    };
    const body = level && Array.isArray(level.body) ? level.body : null;
    let last = null;
    if (body && body.includes(anchorStmt)) {
      let i = body.indexOf(anchorStmt);
      const tweens = (st) => calls.some((c) => c.start >= st.start && c.end <= st.end);
      while (i + 1 < body.length && tweens(body[i + 1]) && !/\n[ \t]*\r?\n/.test(f.code.slice(body[i].end, body[i + 1].start))) i++;
      const next = calls.filter((c) => c.start > body[i].end).sort((x, y) => x.start - y.start)[0];
      if (!next || fixed(next)) last = body[i];
    }
    if (!last) {
      last = anchorStmt;
      for (const c of calls) {
        const st = f.parents.get(c);
        if (st && st.type === 'ExpressionStatement' && f.parents.get(st) === level && st.end > last.end) last = st;
      }
    }
    if (!last) throw new Error('no place to put it next to the other tweens');
    const lineStart = f.code.lastIndexOf('\n', last.start - 1) + 1;
    const indent = /^[ \t]*/.exec(f.code.slice(lineStart))[0];
    const obj2 = (o) => `{ ${Object.entries(o).map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`}: ${valueText(v)}`).join(', ')} }`;
    const sel = valueText(selector);
    const pos = fmt(Math.max(0, position));
    const callText = method === 'fromTo' ? `${obj}.fromTo(${sel}, ${obj2(from || {})}, ${obj2(vars)}, ${pos});` : `${obj}.${method}(${sel}, ${obj2(vars)}, ${pos});`;
    const out = apply(f, [{ start: last.end, end: last.end, text: `\n${indent}${callText}` }]);
    return { ...out, text: callText };
  }

  // the call as written, for the properties panel and the agent
  function source(site) {
    const f = findCall(site);
    let line = site.line;
    if (f.inline !== null) line = lineOf(f.text, f.sc.start) + site.line - 1;
    return { file: f.abs, line, text: f.code.slice(f.call.start, f.call.end), method: f.method };
  }

  // the comment that opens the paragraph a line is in: "// intro: words on the beat". lines count
  // the way the stack does for that url
  function sections(url) {
    const f = load(url);
    const out = [];
    const list = scripts(f.text, f.isJs);
    const chosen = f.inline !== null ? [list[f.inline]].filter(Boolean) : list;
    for (const sc of chosen) {
      const code = f.text.slice(sc.start, sc.end);
      const base = f.inline !== null ? 0 : lineOf(f.text, sc.start) - 1;
      const lines = code.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = /^\s*\/\/\s?(.*\S)\s*$/.exec(lines[i]);
        if (!m) continue;
        const prev = i === 0 ? '' : lines[i - 1].trim();
        if (prev && !/^<\/?script/i.test(prev) && i !== 0) continue;
        out.push({ line: base + i + 1, title: m[1].replace(/[.,;:]$/, '').slice(0, 80) });
      }
    }
    return out;
  }

  // clips by id, else by their place among elements with data-start in document order
  const CLIP_ATTRS = { start: 'data-start', duration: 'data-duration', track: 'data-track-index', volume: 'data-volume', mediaStart: 'data-media-start', rate: 'data-playback-rate' };
  const TEXT_ATTRS = { src: 'src', name: 'data-name' };
  const escAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  function findClip(f, clip) {
    const re = /<([a-zA-Z][\w-]*)\b[^>]*?\bdata-start\s*=\s*(["'])[^"']*\2[^>]*>/g;
    let i = 0;
    for (let m; (m = re.exec(f.text)); i++) {
      const idm = /\bid\s*=\s*(["'])([^"']+)\1/.exec(m[0]);
      if ((clip.id && idm && idm[2] === clip.id) || (!clip.id && i === clip.i)) return { start: m.index, end: m.index + m[0].length, tag: m[0], name: m[1].toLowerCase() };
    }
    throw new Error(`no element ${clip.id ? '#' + clip.id : clip.i} with data-start in ${f.abs}`);
  }
  function editClip(url, clip, change) {
    const f = load(url);
    const hit = findClip(f, clip);
    let tag = hit.tag;
    const setAttr = (name, v) => {
      const text = typeof v === 'number' ? fmt(v) : escAttr(v);
      const a = new RegExp(`(\\s${name}\\s*=\\s*)(["'])[^"']*\\2`);
      tag = a.test(tag) ? tag.replace(a, (_, pre, q) => `${pre}${q}${text}${q}`) : tag.replace(/\s*\/?>$/, (end) => ` ${name}="${text}"${end}`);
    };
    for (const [k, attr] of Object.entries(TEXT_ATTRS)) if (typeof change[k] === 'string') setAttr(attr, change[k]);
    // an empty automation takes the attribute away, that is how a fade gets removed
    if (change.automation === '') tag = tag.replace(/\s+data-automation\s*=\s*(["'])[\s\S]*?\1/, '');
    else if (typeof change.automation === 'string') setAttr('data-automation', change.automation);
    for (const [k, attr] of Object.entries(CLIP_ATTRS)) {
      if (change[k] === undefined) continue;
      let v = Number(change[k]);
      if (k === 'start' || k === 'mediaStart') v = Math.max(0, v);
      if (k === 'duration') v = Math.max(0.01, v);
      if (k === 'track') v = Math.max(0, Math.round(v));
      if (k === 'volume') v = Math.max(0, Math.min(1, v));
      if (k === 'rate') v = Math.max(0.1, Math.min(5, v));
      setAttr(attr, v);
    }
    save(f.abs, f.text, f.text.slice(0, hit.start) + tag + f.text.slice(hit.end));
    return { file: f.abs };
  }

  // a new audio clip goes after the last one (or first thing in the composition root), on its own line
  function addClip(url, attrs) {
    const f = load(url);
    const used = new Set([...f.text.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]));
    let id = attrs.id || 'sfx';
    if (used.has(id) || !attrs.id) {
      const base = id.replace(/\d+$/, '');
      let n = 0;
      while (used.has(`${base}${String(n).padStart(2, '0')}`)) n++;
      id = `${base}${String(n).padStart(2, '0')}`;
    }
    const order = ['id', 'src', 'data-name', 'data-start', 'data-duration', 'data-media-start', 'data-track-index', 'data-volume', 'data-playback-rate'];
    const all = { ...attrs, id };
    const text = order.filter((k) => all[k] !== undefined && all[k] !== null).map((k) => `${k}="${typeof all[k] === 'number' ? fmt(all[k]) : escAttr(all[k])}"`).join(' ');
    let at = -1;
    let indent = '  ';
    for (const m of f.text.matchAll(/<audio\b[^>]*\bdata-start\b[^>]*>(\s*<\/audio>)?/gi)) at = m.index + m[0].length;
    if (at >= 0) {
      const ls = f.text.lastIndexOf('\n', at) + 1;
      indent = /^[ \t]*/.exec(f.text.slice(ls))[0];
    } else {
      const root = /<[a-z][\w-]*\b[^>]*\bdata-composition-id\b[^>]*>/i.exec(f.text);
      if (!root) throw new Error('no composition root (data-composition-id) to put a sound in');
      at = root.index + root[0].length;
    }
    save(f.abs, f.text, `${f.text.slice(0, at)}\n${indent}<audio ${text}></audio>${f.text.slice(at)}`);
    return { file: f.abs, id };
  }

  // only media clips go, a div clip has content and tweens pointing at it
  function removeClip(url, clip) {
    const f = load(url);
    const hit = findClip(f, clip);
    if (hit.name !== 'audio' && hit.name !== 'video') throw new Error('only sound and video clips can be removed here, a clip with content goes in the code');
    let end = hit.end;
    const close = new RegExp(`^\\s*</${hit.name}>`, 'i').exec(f.text.slice(end));
    if (close) end += close[0].length;
    let start = hit.start;
    const ls = f.text.lastIndexOf('\n', start - 1) + 1;
    const le = f.text.indexOf('\n', end);
    if (!f.text.slice(ls, start).trim() && !f.text.slice(end, le < 0 ? undefined : le).trim()) {
      start = ls;
      end = le < 0 ? f.text.length : le + 1;
    }
    save(f.abs, f.text, f.text.slice(0, start) + f.text.slice(end));
    return { file: f.abs };
  }

  // css animations: the animation shorthand that names it (first time is the duration, second the
  // delay) or the longhands next to animation-name, in the page's style blocks or its local sheets
  function editCss(url, name, change) {
    const f = load(url);
    const docs = [{ abs: f.abs, text: f.text }];
    for (const m of f.text.matchAll(/<link\b[^>]*rel\s*=\s*["']?stylesheet[^>]*>/gi)) {
      const href = (/href\s*=\s*["']([^"']+)["']/i.exec(m[0]) || [])[1];
      if (!href || /^(https?:)?\/\//.test(href)) continue;
      const abs = resolve(new URL(href, f.url).href);
      if (abs && fs.existsSync(abs)) docs.push({ abs, text: fs.readFileSync(abs, 'utf8') });
    }
    const word = new RegExp(`(^|[\\s,])${name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}(?=[\\s,;]|$)`);
    const sec = (v) => `${fmt(v)}s`;
    for (const d of docs) {
      const short = /animation\s*:\s*([^;}]+)/g;
      for (let m; (m = short.exec(d.text)); ) {
        const parts = m[1].split(',');
        const idx = parts.findIndex((p) => word.test(p));
        if (idx < 0) continue;
        let times = 0;
        parts[idx] = parts[idx].replace(/-?\d*\.?\d+m?s\b/g, (tok) => {
          times++;
          if (times === 1 && change.duration !== undefined) return sec(change.duration);
          if (times === 2 && change.delay !== undefined) return sec(change.delay);
          return tok;
        });
        if (times < 2 && change.delay !== undefined) parts[idx] = parts[idx].replace(/\s*$/, ` ${times < 1 ? sec(change.duration ?? 1) + ' ' : ''}${sec(change.delay)}`);
        if (times < 1 && change.duration !== undefined && change.delay === undefined) parts[idx] = `${parts[idx].replace(/\s*$/, '')} ${sec(change.duration)}`;
        const start = m.index + m[0].indexOf(m[1]);
        save(d.abs, d.text, d.text.slice(0, start) + parts.join(',') + d.text.slice(start + m[1].length));
        return { file: d.abs };
      }
      const named = new RegExp(`animation-name\\s*:\\s*[^;}]*\\b${name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b[^;}]*;?`);
      const m = named.exec(d.text);
      if (!m) continue;
      const open = d.text.lastIndexOf('{', m.index);
      const close = d.text.indexOf('}', m.index);
      let block = d.text.slice(open + 1, close);
      const setDecl = (prop, v) => {
        const re = new RegExp(`(${prop}\\s*:\\s*)[^;}]+`);
        block = re.test(block) ? block.replace(re, `$1${sec(v)}`) : `${block.replace(/\s*$/, '')}${/;\s*$/.test(block) ? '' : ';'} ${prop}: ${sec(v)};`;
      };
      if (change.duration !== undefined) setDecl('animation-duration', change.duration);
      if (change.delay !== undefined) setDecl('animation-delay', change.delay);
      save(d.abs, d.text, d.text.slice(0, open + 1) + block + d.text.slice(close));
      return { file: d.abs };
    }
    throw new Error(`no animation declaration names ${name}`);
  }

  function undoLast() {
    const last = undo.pop();
    if (!last) return { left: 0 };
    fs.writeFileSync(last.abs, last.before);
    return { file: last.abs, left: undo.length };
  }

  return { editTween, removeTween, addTween, editClip, addClip, removeClip, editCss, source, sections, undo: undoLast, undoCount: () => undo.length };
}

module.exports = { makeMotion, lineColToOffset };
