'use strict';
// average colour per clip thumbnail, painted behind a card until its image is decoded. the
// renderer measures it from images it already decoded, so main never decodes a thumbnail for it.
// one small file next to the thumbnails, ~25 bytes a clip
const path = require('path');
const freshClips = require('./fresh-clips');
const fs = require('fs').promises;
const logger = require('../utils/logger');

const SAVE_DELAY_MS = 4000;
const HEX = /^#[0-9a-f]{6}$/;

let file = null;
let colors = null;
let loading = null;
let saveTimer = null;

async function load() {
  if (colors) return colors;
  if (!loading) {
    loading = fs
      .readFile(file, 'utf8')
      .then((raw) => {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      })
      .catch(() => ({}))
      .then((c) => (colors = c));
  }
  return loading;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      await fs.writeFile(`${file}.tmp`, JSON.stringify(colors));
      await fs.rename(`${file}.tmp`, file);
    } catch (err) {
      logger.warn('thumb colors save failed', err?.message || err);
    }
  }, SAVE_DELAY_MS);
}

async function merge(update) {
  if (!update || typeof update !== 'object') return;
  const c = await load();
  let changed = false;
  for (const [name, hex] of Object.entries(update)) {
    if (typeof name !== 'string' || typeof hex !== 'string' || !HEX.test(hex) || c[name] === hex) continue;
    c[name] = hex;
    changed = true;
  }
  if (changed) scheduleSave();
}

/** a new frame was grabbed, the old colour no longer matches it */
function forget(clipName) {
  if (!file) return;
  void load().then((c) => {
    if (!(clipName in c)) return;
    delete c[clipName];
    scheduleSave();
  });
}

function init({ ipcMain, cacheDir }) {
  file = freshClips.redirect(path.join(cacheDir, 'colors.json'));
  ipcMain.handle('thumb-colors-get', () => load());
  ipcMain.on('thumb-colors-set', (_e, update) => void merge(update));
}

module.exports = { init, forget };
