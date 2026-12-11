'use strict';
// writes design edits back into the renderer source: a css declaration in the rule it lives in, a
// token in @theme or :root, a jsx text literal. every write goes in the journal (design/local) with
// the file before and after, so it can be undone, and checkpoints keep whole sets of files

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const SRC = path.join(REPO, 'src', 'renderer');
const LOCAL = path.join(REPO, 'design', 'local');
const JOURNAL = path.join(LOCAL, 'journal.json');
const BLOBS = path.join(LOCAL, 'journal');

const norm = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();

// vite dev ids are absolute paths with forward slashes, sometimes with a query
function resolveFile(id) {
  if (!id) throw new Error('no source file');
  let p = String(id).replace(/[?#].*$/, '');
  if (p.startsWith('/@fs/')) p = p.slice(5);
  if (p.startsWith('file:///')) p = decodeURIComponent(p.slice(8));
  p = path.resolve(p);
  if (!norm(p).startsWith(norm(SRC) + '/')) throw new Error(`only files under src/renderer are written, not ${p}`);
  if (!/\.(css|tsx|ts|jsx|js)$/.test(p)) throw new Error(`not a source file: ${p}`);
  return p;
}

const rel = (p) => path.relative(REPO, p).replace(/\\/g, '/');

// css scanning. a flat list of blocks with their prelude, body range and parent, enough to find a
// rule by selector (and media). comments and strings are skipped so braces in them do not count
function scanCss(text) {
  const blocks = [];
  const stack = [];
  let preludeStart = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      if (text.slice(preludeStart, i + 1).trim().startsWith('/*')) preludeStart = i + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (c === '{') {
      const prelude = text.slice(preludeStart, i).replace(/\/\*[\s\S]*?\*\//g, '').trim();
      const b = { prelude, start: preludeStart, open: i, close: -1, parent: stack.length ? stack[stack.length - 1] : null };
      blocks.push(b);
      stack.push(b);
      preludeStart = i + 1;
    } else if (c === '}') {
      const b = stack.pop();
      if (b) b.close = i;
      preludeStart = i + 1;
    } else if (c === ';' ) {
      preludeStart = i + 1;
    }
  }
  return blocks;
}

const normSel = (s) => s.replace(/\s+/g, ' ').replace(/\s*([,>+~])\s*/g, '$1').replace(/::(before|after)/g, ':$1').replace(/"/g, "'").trim().toLowerCase();
const normMedia = (s) => (s || '').replace(/^@media\s*/i, '').replace(/\s+/g, ' ').replace(/\s*:\s*/g, ':').replace(/\(\s*/g, '(').replace(/\s*\)/g, ')').trim().toLowerCase();

// where a block's selector really starts, past the whitespace before it
const ruleStart = (text, b) => b.start + Math.max(0, text.slice(b.start, b.open).search(/\S/));

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function findRule(text, selector, media) {
  const want = normSel(selector);
  const hits = scanCss(text).filter((b) => !b.prelude.startsWith('@') && normSel(b.prelude) === want);
  if (!hits.length) return null;
  const mediaOf = (b) => {
    for (let p = b.parent; p; p = p.parent) if (/^@media/i.test(p.prelude)) return normMedia(p.prelude);
    return '';
  };
  const wantMedia = normMedia(media);
  return hits.find((b) => mediaOf(b) === wantMedia) || (wantMedia ? null : hits.find((b) => !mediaOf(b))) || null;
}

// declarations at the top level of a block body (nested rules skipped)
function declsOf(text, b) {
  const out = [];
  let depth = 0;
  let start = b.open + 1;
  for (let i = b.open + 1; i < b.close; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (depth === 0 && !text.slice(start, i).trim()) start = end + 2;
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      for (i++; i < b.close && text[i] !== c; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '{') {
      // nested rule: skip to its end
      let d = 1;
      for (i++; i < b.close && d; i++) {
        if (text[i] === '{') d++;
        else if (text[i] === '}') d--;
      }
      i--;
      start = i + 1;
    } else if ((c === ';' && depth === 0) || i === b.close - 1) {
      const end = c === ';' ? i : i + 1;
      const raw = text.slice(start, end);
      const m = /^\s*([-\w]+)\s*:([\s\S]*)$/.exec(raw);
      if (m) {
        const lead = raw.length - raw.trimStart().length;
        out.push({ name: m[1].toLowerCase(), value: m[2].trim(), from: start + lead, to: c === ';' ? i + 1 : end });
      }
      start = i + 1;
    }
  }
  return out;
}

function indentOf(text, b) {
  const body = text.slice(b.open + 1, b.close);
  const m = /\n([ \t]+)\S/.exec(body);
  if (m) return m[1];
  const lineStart = text.lastIndexOf('\n', b.start) + 1;
  return (/^[ \t]*/.exec(text.slice(lineStart))[0] || '') + '  ';
}

// set (or with an empty value, remove) one declaration in a rule, in place
function setDecl(text, b, prop, value) {
  const decls = declsOf(text, b).filter((d) => d.name === prop.toLowerCase());
  const v = String(value == null ? '' : value).trim().replace(/;+$/, '');
  if (decls.length) {
    const last = decls[decls.length - 1];
    if (!v) {
      // the whole line goes when the declaration had it to itself
      const ls = text.lastIndexOf('\n', last.from - 1) + 1;
      let le = text.indexOf('\n', last.to);
      if (le < 0) le = text.length;
      if (!text.slice(ls, last.from).trim() && !text.slice(last.to, le).trim()) return text.slice(0, ls) + text.slice(le + 1);
      return text.slice(0, last.from) + text.slice(last.to).replace(/^[ \t]*/, '');
    }
    return text.slice(0, last.from) + `${prop}: ${v};` + text.slice(last.to);
  }
  if (!v) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = indentOf(text, b);
  const body = text.slice(b.open + 1, b.close);
  const trimmedEnd = b.open + 1 + body.trimEnd().length;
  const needsSemi = body.trim() && !/[;{}]\s*$/.test(body.trimEnd()) ? ';' : '';
  const closeIndent = body.includes('\n') ? text.slice(text.lastIndexOf('\n', b.close - 1) + 1, b.close).match(/^[ \t]*/)[0] : '';
  if (!body.includes('\n')) return text.slice(0, b.open + 1) + `${body.trim() ? ' ' + body.trim() + needsSemi : ''} ${prop}: ${v}; ` + text.slice(b.close);
  return text.slice(0, trimmedEnd) + needsSemi + `${eol}${indent}${prop}: ${v};${eol}${closeIndent}` + text.slice(b.close);
}

// journal

function readJournal() {
  try {
    return JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
  } catch (_) {
    return { entries: [], checkpoints: [] };
  }
}
let journal = readJournal();
function saveJournal() {
  fs.mkdirSync(LOCAL, { recursive: true });
  fs.writeFileSync(JOURNAL, JSON.stringify(journal, null, 1));
}

let seq = Date.now();
function blob(content) {
  fs.mkdirSync(BLOBS, { recursive: true });
  const id = (seq++).toString(36);
  fs.writeFileSync(path.join(BLOBS, id), content);
  return id;
}
const readBlob = (id) => fs.readFileSync(path.join(BLOBS, id), 'utf8');

const listeners = new Set();
const onChange = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn());

// edits within this window on the same rule and property fold into one entry, so a scrub is one undo
const FOLD_MS = 1500;

function write(file, before, after, meta) {
  if (before === after) return null;
  fs.writeFileSync(file, after);
  const last = journal.entries[journal.entries.length - 1];
  const at = Date.now();
  if (last && !last.undone && last.file === rel(file) && last.key && last.key === meta.key && at - last.at < FOLD_MS) {
    last.after = blob(after);
    last.at = at;
    last.summary = meta.summary;
    saveJournal();
    emit();
    return last;
  }
  const entry = { id: (seq++).toString(36), at, file: rel(file), kind: meta.kind, summary: meta.summary, key: meta.key || null, line: meta.line || null, before: blob(before), after: blob(after), by: meta.by || 'studio' };
  journal.entries.push(entry);
  if (journal.entries.length > 500) journal.entries.shift();
  saveJournal();
  emit();
  return entry;
}

function setCss({ file, selector, media, prop, value, by }) {
  const p = resolveFile(file);
  if (!/\.css$/.test(p)) throw new Error('css edits go to .css files');
  const text = fs.readFileSync(p, 'utf8');
  const b = findRule(text, selector, media);
  if (!b) throw new Error(`"${selector}"${media ? ` in ${media}` : ''} is not written in ${rel(p)} as is (generated by tailwind or nested)`);
  const prev = (declsOf(text, b).filter((d) => d.name === prop.toLowerCase()).pop() || {}).value || '';
  const next = setDecl(text, b, prop, value);
  const summary = `${selector} { ${prop}: ${value ? value : '(removed)'} }${prev ? `, was ${prev}` : ''}`;
  return write(p, text, next, { kind: 'css', summary, key: `${normSel(selector)}|${normMedia(media)}|${prop}`, line: lineOf(text, ruleStart(text, b)), by }) || { unchanged: true };
}

// a rule's declarations as written, for the panel
function readRule({ file, selector, media }) {
  const p = resolveFile(file);
  const text = fs.readFileSync(p, 'utf8');
  const b = findRule(text, selector, media);
  if (!b) return null;
  return { file: rel(p), line: lineOf(text, ruleStart(text, b)), decls: declsOf(text, b).map(({ name, value }) => ({ name, value })) };
}

// a new rule at the end of a css file, for elements styled only by utilities
function addRule({ file, selector, decls, by }) {
  const p = resolveFile(file);
  const text = fs.readFileSync(p, 'utf8');
  if (findRule(text, selector, null)) throw new Error(`${selector} already exists in ${rel(p)}`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const body = Object.entries(decls || {}).map(([k, v]) => `  ${k}: ${v};${eol}`).join('');
  const next = `${text.replace(/\s*$/, '')}${eol}${eol}${selector} {${eol}${body}}${eol}`;
  return write(p, text, next, { kind: 'css', summary: `new rule ${selector} in ${rel(p)}`, line: lineOf(next, next.length - 2), by });
}

// tokens: custom properties declared in @theme and :root blocks of the renderer's css
function cssFiles() {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.css')) out.push(p);
    }
  };
  walk(SRC);
  return out;
}

function tokens() {
  const out = [];
  for (const file of cssFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    for (const b of scanCss(text)) {
      if (!/^(@theme|:root)\b/.test(b.prelude) || b.parent) continue;
      for (const d of declsOf(text, b)) {
        if (!d.name.startsWith('--')) continue;
        out.push({ name: d.name, value: d.value, file: rel(file), block: b.prelude, line: lineOf(text, d.from) });
      }
    }
  }
  return out;
}

function setToken({ name, value, file, block, by }) {
  const p = resolveFile(path.join(REPO, file));
  const text = fs.readFileSync(p, 'utf8');
  const b = scanCss(text).find((x) => x.prelude === block && !x.parent && declsOf(text, x).some((d) => d.name === name));
  if (!b) throw new Error(`${name} not found in ${block} of ${file}`);
  const prev = declsOf(text, b).find((d) => d.name === name).value;
  return write(p, text, setDecl(text, b, name, value), { kind: 'token', summary: `${name}: ${value}, was ${prev}`, key: `token|${name}`, line: lineOf(text, ruleStart(text, b)), by });
}

// jsx text. the element's own source file first, then the whole renderer, and only a single
// unambiguous hit is written
function sourceFiles() {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx|jsx)$/.test(e.name)) out.push(p);
    }
  };
  walk(SRC);
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function textHits(text, needle) {
  const flexible = escapeRe(needle).replace(/\s+/g, '\\s+');
  const core = new RegExp(flexible);
  const hits = [];
  // as jsx text between tags, or as a whole string literal
  const res = [
    [new RegExp(`>\\s*${flexible}\\s*(?=<|\\{)`, 'g'), false],
    [new RegExp(`(["'\`])${flexible}\\1`, 'g'), true],
  ];
  for (const [re, quoted] of res) {
    for (let m; (m = re.exec(text)); ) {
      const l = core.exec(m[0]);
      hits.push({ index: m.index + l.index, length: l[0].length, quoted });
    }
  }
  return hits;
}

function setText({ before, after, file, by }) {
  if (!before || after == null) throw new Error('nothing to change');
  const candidates = [];
  const tried = new Set();
  const consider = (p) => {
    if (tried.has(p)) return;
    tried.add(p);
    const text = fs.readFileSync(p, 'utf8');
    for (const h of textHits(text, before)) candidates.push({ p, text, ...h });
  };
  let own = null;
  try {
    own = file ? resolveFile(file) : null;
  } catch (_) {}
  if (own) consider(own);
  if (!candidates.length) for (const p of sourceFiles()) consider(p);
  if (!candidates.length) throw new Error(`"${before}" is not in the jsx, it comes from data or is built at runtime`);
  if (candidates.length > 1) throw new Error(`"${before}" is in ${candidates.length} places (${[...new Set(candidates.map((c) => `${rel(c.p)}:${lineOf(c.text, c.index)}`))].slice(0, 4).join(', ')}), edit it there`);
  const c = candidates[0];
  const safe = c.quoted ? after.replace(/\\/g, '\\\\').replace(new RegExp(escapeRe(c.text[c.index - 1]), 'g'), `\\${c.text[c.index - 1]}`) : after.replace(/[{}<>]/g, (ch) => `{'${ch}'}`);
  const next = c.text.slice(0, c.index) + safe + c.text.slice(c.index + c.length);
  return write(c.p, c.text, next, { kind: 'text', summary: `"${before}" -> "${after}"`, line: lineOf(c.text, c.index), by });
}

function entries() {
  return { entries: journal.entries.slice(-200).reverse(), checkpoints: journal.checkpoints.slice().reverse() };
}

function undo(id, force) {
  const e = journal.entries.find((x) => x.id === id);
  if (!e) throw new Error('no such edit');
  const p = path.join(REPO, e.file);
  const cur = fs.readFileSync(p, 'utf8');
  const target = e.undone ? readBlob(e.after) : readBlob(e.before);
  const expected = e.undone ? readBlob(e.before) : readBlob(e.after);
  if (cur !== expected && !force) throw new Error(`${e.file} changed since this edit, undo would drop those changes`);
  fs.writeFileSync(p, target);
  e.undone = !e.undone;
  saveJournal();
  emit();
  return e;
}

function lastUndoable() {
  for (let i = journal.entries.length - 1; i >= 0; i--) if (!journal.entries[i].undone) return journal.entries[i];
  return null;
}

// a checkpoint keeps every file the journal ever touched, as it is now
function checkpoint(name) {
  const files = {};
  for (const f of new Set(journal.entries.map((e) => e.file))) {
    const p = path.join(REPO, f);
    if (fs.existsSync(p)) files[f] = blob(fs.readFileSync(p, 'utf8'));
  }
  const cp = { id: (seq++).toString(36), at: Date.now(), name: String(name || '').trim() || `checkpoint ${journal.checkpoints.length + 1}`, files };
  journal.checkpoints.push(cp);
  saveJournal();
  emit();
  return cp;
}

function restore(id) {
  const cp = journal.checkpoints.find((c) => c.id === id);
  if (!cp) throw new Error('no such checkpoint');
  for (const [f, b] of Object.entries(cp.files)) {
    const p = path.join(REPO, f);
    const before = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    write(p, before, readBlob(b), { kind: 'restore', summary: `restored "${cp.name}"`, by: 'studio' });
  }
  return cp;
}

module.exports = { setCss, readRule, addRule, tokens, setToken, setText, entries, undo, lastUndoable, checkpoint, restore, onChange, resolveFile, rel, REPO, SRC, _test: { scanCss, findRule, declsOf, setDecl, textHits } };
