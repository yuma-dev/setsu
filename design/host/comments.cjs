'use strict';
// comments and agent requests pinned to an element in a frame. kept in design/local since the text
// and crops can show real clip names. an agent reads open requests over mcp (list_requests)

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const LOCAL = path.resolve(__dirname, '..', 'local');
// repo relative paths read better in a prompt and match what agents see in the tree
const rel = (p) => {
  if (!p) return p;
  const r = path.relative(REPO, p).replace(/\\/g, '/');
  return r.startsWith('..') ? String(p).replace(/\\/g, '/') : r;
};
const FILE = path.join(LOCAL, 'comments.json');
const CROPS = path.join(LOCAL, 'comments');

let list = [];
try {
  list = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (_) {}

const listeners = new Set();
function save() {
  fs.mkdirSync(LOCAL, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 1));
  listeners.forEach((fn) => fn(list));
}

let seq = Date.now();

/** @param {{ frameId: string, kind: 'comment'|'prompt', text: string, element?: object, at?: {x:number,y:number}, crop?: Buffer }} c */
function add(c) {
  const id = (seq++).toString(36);
  let crop = null;
  if (c.crop) {
    fs.mkdirSync(CROPS, { recursive: true });
    crop = path.join(CROPS, `${id}.png`);
    fs.writeFileSync(crop, c.crop);
  }
  const item = { id, createdAt: Date.now(), status: 'open', frameId: c.frameId, kind: c.kind, text: c.text, element: c.element || null, at: c.at || null, crop, replies: [] };
  list.push(item);
  save();
  return item;
}

function update(id, patch) {
  const c = list.find((x) => x.id === id);
  if (!c) throw new Error(`no comment ${id}`);
  Object.assign(c, patch);
  save();
  return c;
}

function reply(id, text, by) {
  const c = list.find((x) => x.id === id);
  if (!c) throw new Error(`no comment ${id}`);
  c.replies.push({ at: Date.now(), by: by || 'agent', text });
  save();
  return c;
}

function remove(id) {
  const c = list.find((x) => x.id === id);
  list = list.filter((x) => x.id !== id);
  if (c && c.crop) fs.rmSync(c.crop, { force: true });
  save();
}

const all = () => list;
const get = (id) => list.find((x) => x.id === id) || null;
const onChange = (fn) => listeners.add(fn);

// what goes to an agent: enough to find the element in the source without the studio open
function promptFor(c, frame) {
  const e = c.element || {};
  const lines = [];
  lines.push(c.kind === 'prompt' ? c.text : `Design comment: ${c.text}`);
  lines.push('');
  lines.push(`Where: setsu studio frame "${frame ? frame.title : c.frameId}"${frame ? ` (${frame.view.route}${frame.view.section ? '/' + frame.view.section : ''}, ${frame.w}x${frame.h})` : ''}`);
  if (e.components && e.components.length) lines.push(`Component: ${e.components.slice(0, 3).join(' < ')}`);
  if (e.source) lines.push(`JSX: ${rel(e.source.file)}:${e.source.line}`);
  if (e.path) lines.push(`Element: ${e.path}`);
  if (e.rule) lines.push(`CSS: ${e.rule.selector} in ${rel(e.rule.file)}${e.rule.line ? ':' + e.rule.line : ''}`);
  if (e.text) lines.push(`Text: "${e.text}"`);
  if (e.rect) lines.push(`Size: ${Math.round(e.rect.w)}x${Math.round(e.rect.h)} at ${Math.round(e.rect.x)},${Math.round(e.rect.y)}`);
  // the other elements picked with shift, the comment is about all of them
  for (const o of e.also || []) lines.push(`Also: ${o.path}${o.source ? ` (${rel(o.source.file)}:${o.source.line})` : ''}${o.rule ? `, css ${o.rule.selector} in ${rel(o.rule.file)}` : ''}`);
  if (c.crop) lines.push(`Screenshot: ${c.crop.replace(/\\/g, '/')}`);
  lines.push(`Studio request id: ${c.id} (resolve_request over the setsu-studio mcp when done)`);
  return lines.join('\n');
}

module.exports = { add, update, reply, remove, all, get, onChange, promptFor };
