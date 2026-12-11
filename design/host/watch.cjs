'use strict';
// keeps the studio in step with the app without a restart:
//   src/renderer        vite hmr updates live frames by itself, snapshots get marked stale
//   settings/nav.ts     settings frames are rebuilt from it
//   main.js, main/, utils/   the scenario backends restart (they run main.js), frames reload
//   preload.js, player-legacy/   frames reload, the preload is read per load
// anything else that needs a hand is in design/README.md under "keeping up with the app"

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const START = Date.now();

// windows reports reads too (libuv watches last-access), so the backend booting or vite serving
// a file looks like an edit. only a newer mtime counts
const seen = new Map();
function edited(abs) {
  let m;
  try {
    m = fs.statSync(abs).mtimeMs;
  } catch (_) {
    // gone or renamed, that is a change
    return seen.delete(abs) || true;
  }
  if (m <= (seen.get(abs) ?? START)) return false;
  seen.set(abs, m);
  return true;
}

function debounce(fn, ms) {
  let t = null;
  const pending = new Set();
  return (file) => {
    if (file) pending.add(file);
    clearTimeout(t);
    t = setTimeout(() => {
      const files = [...pending];
      pending.clear();
      fn(files);
    }, ms);
  };
}

function watchDir(dir, opts, cb) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.watch(dir, opts, (_ev, name) => {
      if (!name) return;
      const rel = String(name).replace(/\\/g, '/');
      if (rel.includes('node_modules/') || !edited(path.join(dir, rel))) return;
      cb(rel);
    });
  } catch (error) {
    console.warn(`studio: cannot watch ${dir}: ${error.message}`);
  }
}

/** @param {{ onRenderer(files: string[]): void, onCatalog(): void, onMain(files: string[]): void, onPreload(files: string[]): void }} h */
function start(h) {
  const renderer = debounce(h.onRenderer, 400);
  const catalog = debounce(h.onCatalog, 600);
  // editors save in bursts (format on save, then the write); one restart for the lot
  const main = debounce(h.onMain, 1200);
  const preload = debounce(h.onPreload, 800);

  watchDir(path.join(REPO, 'src', 'renderer'), { recursive: true }, (name) => {
    renderer(name);
    if (name === 'settings/nav.ts') catalog(name);
  });
  watchDir(path.join(REPO, 'main'), { recursive: true }, (name) => {
    if (/\.(c?js|json)$/.test(name)) main(`main/${name}`);
  });
  watchDir(path.join(REPO, 'utils'), { recursive: true }, (name) => {
    if (/\.(c?js|json)$/.test(name)) main(`utils/${name}`);
  });
  watchDir(path.join(REPO, 'player-legacy'), { recursive: true }, (name) => {
    if (/\.(c?js)$/.test(name)) preload(`player-legacy/${name}`);
  });
  watchDir(REPO, {}, (name) => {
    if (name === 'main.js') main(name);
    else if (name === 'preload.js') preload(name);
  });
}

module.exports = { start };
