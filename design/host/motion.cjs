'use strict';
// motion editor writeback. a tween knows the line and column of the call that made it (guest/motion.js
// reads it off the stack), that call is found again with acorn and only its arguments change:
// a literal is replaced, an expression keeps its shape and gets an offset (b(3.5) + 0.12), so beat
// math and shared helpers stay readable. clips are data-start / data-duration attributes in the html

const fs = require('fs');
const acorn = require('acorn');

const METHODS = new Set(['to', 'from', 'fromTo', 'set']);
const UNDO_MAX = 50;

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

function walk(node, fn) {
  if (!node || typeof node.type !== 'string') return;
  fn(node);
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach((x) => walk(x, fn));
    else if (v && typeof v.type === 'string') walk(v, fn);
  }
}

function makeMotion({ resolve }) {
  const undo = new Map();

  function load(url) {
    const abs = resolve(url);
    if (!abs) throw new Error(`${url} is not in a folder from local/sources.json`);
    return { abs, text: fs.readFileSync(abs, 'utf8'), isJs: /\.m?js$/i.test(abs) };
  }

  // the gsap call at a stack position: v8 points at the method name of tl.to(...)
  function findCall(site) {
    const f = load(site.url);
    const pos = lineColToOffset(f.text, site.line, site.col);
    const sc = scripts(f.text, f.isJs).find((s) => pos >= s.start && pos <= s.end);
    if (!sc) throw new Error(`no script at ${site.line}:${site.col}`);
    const code = f.text.slice(sc.start, sc.end);
    const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: sc.module ? 'module' : 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowHashBang: true });
    const local = pos - sc.start;
    let exact = null;
    let inner = null;
    walk(ast, (n) => {
      if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed) return;
      if (!METHODS.has(n.callee.property.name)) return;
      if (n.callee.property.start === local) exact = n;
      if (n.start <= local && local <= n.end && (!inner || n.end - n.start < inner.end - inner.start)) inner = n;
    });
    const call = exact || inner;
    if (!call) throw new Error(`no gsap call at ${site.line}:${site.col}`);
    return { ...f, sc, code, call, method: call.callee.property.name };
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
    const stack = undo.get(abs) || [];
    stack.push(before);
    if (stack.length > UNDO_MAX) stack.shift();
    undo.set(abs, stack);
    fs.writeFileSync(abs, after);
    return true;
  }

  function apply(f, edits) {
    let code = f.code;
    for (const e of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, e.start) + e.text + code.slice(e.end);
    const after = f.text.slice(0, f.sc.start) + code + f.text.slice(f.sc.end);
    save(f.abs, f.text, after);
    return { file: f.abs };
  }

  // change: { start: delta s, duration: { from, to }, ease, prop: { key, value, old, from } }
  function editTween(site, change) {
    const f = findCall(site);
    const { call, code, method } = f;
    const args = call.arguments;
    const isGlobal = call.callee.object.type === 'Identifier' && call.callee.object.name === 'gsap';
    const varsAt = method === 'fromTo' ? 2 : 1;
    const posAt = method === 'fromTo' ? 3 : 2;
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
      edits.push(...setKey(code, vars, 'ease', (n) => {
        const q = n && n.type === 'Literal' && typeof n.value === 'string' ? code[n.start] : "'";
        return `${q}${change.ease}${q}`;
      }));
    }
    if (change.prop) {
      const { key, value, old } = change.prop;
      const target = change.prop.from && method === 'fromTo' ? args[1] : vars;
      if (!target) throw new Error('that call has no vars');
      edits.push(...setKey(code, target, key, (n) => {
        if (typeof value === 'number') return n && typeof old === 'number' ? shift(code, n, value - old) : fmt(value);
        const q = n && n.type === 'Literal' && typeof n.value === 'string' ? code[n.start] : "'";
        return `${q}${String(value).replace(new RegExp(q, 'g'), '\\' + q)}${q}`;
      }));
    }
    if (!edits.length) return { file: f.abs };
    return apply(f, finish(code, edits));
  }

  // the call as written, for the properties panel and the agent
  function source(site) {
    const f = findCall(site);
    return { file: f.abs, line: site.line, text: f.code.slice(f.call.start, f.call.end), method: f.method };
  }

  // clips by id, else by their place among elements with data-start in document order
  function editClip(url, clip, change) {
    const f = load(url);
    const re = /<([a-zA-Z][\w-]*)\b[^>]*?\bdata-start\s*=\s*(["'])[^"']*\2[^>]*>/g;
    let hit = null;
    let i = 0;
    for (let m; (m = re.exec(f.text)); i++) {
      const idm = /\bid\s*=\s*(["'])([^"']+)\1/.exec(m[0]);
      if ((clip.id && idm && idm[2] === clip.id) || (!clip.id && i === clip.i)) {
        hit = { start: m.index, end: m.index + m[0].length, tag: m[0] };
        break;
      }
    }
    if (!hit) throw new Error(`no element ${clip.id ? '#' + clip.id : clip.i} with data-start`);
    let tag = hit.tag;
    const setAttr = (name, v) => {
      const a = new RegExp(`(\\b${name}\\s*=\\s*)(["'])[^"']*\\2`);
      tag = a.test(tag) ? tag.replace(a, `$1$2${fmt(v)}$2`) : tag.replace(/\s*\/?>$/, (end) => ` ${name}="${fmt(v)}"${end}`);
    };
    if (change.start !== undefined) setAttr('data-start', Math.max(0, change.start));
    if (change.duration !== undefined) setAttr('data-duration', Math.max(0.01, change.duration));
    if (change.track !== undefined) setAttr('data-track-index', Math.max(0, Math.round(change.track)));
    save(f.abs, f.text, f.text.slice(0, hit.start) + tag + f.text.slice(hit.end));
    return { file: f.abs };
  }

  function undoLast(url) {
    const abs = resolve(url);
    const stack = abs && undo.get(abs);
    if (!stack || !stack.length) return { file: abs, left: 0 };
    fs.writeFileSync(abs, stack.pop());
    return { file: abs, left: stack.length };
  }

  const undoCount = (url) => {
    const abs = resolve(url);
    return (abs && undo.get(abs) && undo.get(abs).length) || 0;
  };

  return { editTween, editClip, source, undo: undoLast, undoCount };
}

module.exports = { makeMotion, lineColToOffset };
