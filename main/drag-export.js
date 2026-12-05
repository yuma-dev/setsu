// a card dragged out of the grid is exported first, the same export as the menu's "Copy video to
// clipboard", and the os drag carries the result. drop targets read the file at drop time and
// electron can't hold a drop open, so while the button is held a chip follows the cursor (over
// other apps too) and the os drag takes over once the file exists. let go early and the export
// parks where you let go as a small card, drag it the last bit in when it's ready or click it to
// copy. results stay per clip and edit state, the last 20 drag out again at once
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
const crypto = require('crypto');
const { BrowserWindow, screen } = require('electron');
const ffmpegModule = require('./ffmpeg');
const { loadExportLayers } = require('./layer-export');
const fileClipboard = require('../utils/file-clipboard');
const logger = require('../utils/logger');

const ROOT = path.join(os.tmpdir(), 'cliplib-drag');
const KEEP = 20;
// a drop target may still be reading a file it just took, nothing used this recently is deleted
const GRACE_MS = 10 * 60 * 1000;
const MAX_ITEMS = 50;
// bumped when the export itself changes, so the cache doesn't hand out files made the old way
const PIPELINE_VERSION = 2;
// two encodes side by side, a third would only slow the others down
const SLOTS = 2;

let deps = null;
const inflight = new Map();
const jobs = new Map();
let heldJob = null;
const watchedSenders = new WeakSet();

// the chip that waits on the cursor while the button is held, its own window so it follows the
// pointer over other apps too. click-through and never focused, main moves it with the cursor
const CHIP_HTML = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden;user-select:none}
.chip{display:inline-flex;align-items:center;gap:8px;margin:6px 10px 14px 6px;padding:7px 12px 7px 8px;border-radius:999px;
background:rgba(14,15,18,.96);border:.5px solid rgba(255,255,255,.13);box-shadow:0 6px 18px rgba(0,0,0,.5);color:#f1f1f4;
font:600 12px "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;white-space:nowrap;font-variant-numeric:tabular-nums}
.ring{width:14px;height:14px;border-radius:50%;background:conic-gradient(#c774e0 calc(var(--p,0)*360deg),rgba(255,255,255,.14) 0);
-webkit-mask:radial-gradient(circle,transparent 4px,#000 4.5px)}
</style><div class="chip" id="c"><span class="ring"></span><span id="t">Exporting</span></div>
<script>window.setChip=(p,t)=>{c.style.setProperty('--p',p);document.getElementById('t').textContent=t}</script>`;
const CHIP_OFFSET = { x: 14, y: 18 };

let chipWin = null;
let chipReady = null;
let followTimer = null;

function chipWindow() {
  if (chipWin && !chipWin.isDestroyed()) return chipWin;
  chipWin = new BrowserWindow({
    width: 260,
    height: 56,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true },
  });
  chipWin.setIgnoreMouseEvents(true);
  chipWin.setAlwaysOnTop(true, 'screen-saver');
  chipReady = chipWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(CHIP_HTML)}`).catch(() => undefined);
  chipWin.on('closed', () => {
    chipWin = null;
  });
  return chipWin;
}

function stateLabel(job) {
  if (job.state === 'wait') return 'Waiting';
  const pct = `${Math.round(job.progress * 100)}%`;
  return job.count > 1 ? `Exporting ${job.count} clips ${pct}` : `Exporting ${pct}`;
}

function paintChip() {
  if (!heldJob || !chipWin || chipWin.isDestroyed()) return;
  chipWin.webContents.executeJavaScript(`setChip(${heldJob.progress}, ${JSON.stringify(stateLabel(heldJob))})`).catch(() => undefined);
}

function followStart() {
  followEnd();
  const win = chipWindow();
  const place = () => {
    if (!heldJob || win.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    win.setPosition(p.x + CHIP_OFFSET.x, p.y + CHIP_OFFSET.y);
  };
  void chipReady.then(() => {
    if (!heldJob || win.isDestroyed()) return;
    place();
    paintChip();
    win.showInactive();
  });
  followTimer = setInterval(place, 16);
}

function followEnd() {
  if (followTimer) clearInterval(followTimer);
  followTimer = null;
  if (chipWin && !chipWin.isDestroyed()) chipWin.hide();
}

// the page sees the pointer only while it holds the mouse capture. a cursor that moved since the
// page last reported it means the capture (and so the button) is gone, and a drag started then
// would drop the file wherever the cursor happens to be
function stillHeld(job) {
  if (!job.seen) return false;
  const p = screen.getCursorScreenPoint();
  const moved = Math.hypot(p.x - job.seen.x, p.y - job.seen.y) > 6;
  return !moved || Date.now() - job.seen.at < 250;
}

// parked cards. one window per stack, a release near a stack joins it. the windows take clicks
// but never focus, so a click on a card leaves Discord the focused app
const CARD_W = 248;
const CARD_H = 56;
const GAP = 6;
// room around the cards for their shadow, must match drag-park.html
const PAD = 10;
const JOIN_PX = 140;

const stacks = [];

function stackSize(n) {
  return { width: CARD_W + PAD * 2, height: n * CARD_H + Math.max(0, n - 1) * GAP + PAD * 2 };
}

function layout(stack) {
  const { width, height } = stackSize(stack.ids.length);
  const wa = screen.getDisplayNearestPoint(stack.anchor).workArea;
  const x = Math.round(Math.min(Math.max(stack.anchor.x - PAD, wa.x), wa.x + wa.width - width));
  const y = Math.round(Math.min(Math.max(stack.anchor.y - PAD, wa.y), wa.y + wa.height - height));
  stack.win.setBounds({ x, y, width, height });
}

function cardFor(job) {
  return { id: job.id, title: job.title, thumb: job.thumb, state: job.state, progress: job.progress, count: job.count };
}

function paintStack(stack) {
  if (stack.win.isDestroyed()) return;
  const cards = stack.ids.map((id) => jobs.get(id)).filter(Boolean).map(cardFor);
  void stack.ready.then(() => {
    if (!stack.win.isDestroyed()) stack.win.webContents.send('drag-park-state', cards);
  });
}

function paint(job) {
  if (job === heldJob) paintChip();
  else if (job.stack) paintStack(job.stack);
}

function openStack(anchor) {
  const win = new BrowserWindow({
    ...stackSize(1),
    x: anchor.x - PAD,
    y: anchor.y - PAD,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'drag-park-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'pop-up-menu');
  const stack = { win, anchor, ids: [], ready: null };
  stack.ready = win.loadFile(path.join(__dirname, 'drag-park.html')).catch(() => undefined);
  void stack.ready.then(() => {
    if (!win.isDestroyed()) win.showInactive();
  });
  win.on('closed', () => {
    const i = stacks.indexOf(stack);
    if (i >= 0) stacks.splice(i, 1);
    for (const id of stack.ids) jobs.delete(id);
    stack.ids = [];
  });
  stacks.push(stack);
  return stack;
}

async function thumbFor(job) {
  try {
    const settings = await deps.getSettings();
    const icon = deps.dragIcon(path.join(settings.clipLocation, job.names[0]));
    return icon ? icon.resize({ width: 112, quality: 'good' }).toDataURL() : null;
  } catch {
    return null;
  }
}

function park(job, cursor) {
  const anchor = { x: cursor.x + CHIP_OFFSET.x, y: cursor.y + CHIP_OFFSET.y };
  let stack = stacks.find((s) => {
    if (s.win.isDestroyed()) return false;
    const b = s.win.getBounds();
    const inside = anchor.x >= b.x && anchor.x <= b.x + b.width && anchor.y >= b.y && anchor.y <= b.y + b.height;
    return inside || Math.hypot(anchor.x - s.anchor.x, anchor.y - s.anchor.y) < JOIN_PX;
  });
  if (!stack) stack = openStack(anchor);
  job.stack = stack;
  stack.ids.push(job.id);
  layout(stack);
  paintStack(stack);
  if (!job.thumb && job.names.length) {
    void thumbFor(job).then((t) => {
      job.thumb = t;
      if (job.stack) paintStack(job.stack);
    });
  }
}

/** the job leaves its card or chip; an export still running finishes into the cache */
function drop(job) {
  if (!job || job.gone) return;
  job.gone = true;
  jobs.delete(job.id);
  if (job === heldJob) {
    heldJob = null;
    followEnd();
  }
  const stack = job.stack;
  job.stack = null;
  if (!stack) return;
  stack.ids = stack.ids.filter((id) => id !== job.id);
  if (stack.win.isDestroyed()) return;
  if (!stack.ids.length) {
    stack.win.destroy();
    return;
  }
  layout(stack);
  paintStack(stack);
}

function closeAll() {
  heldJob = null;
  followEnd();
  for (const s of [...stacks]) if (!s.win.isDestroyed()) s.win.destroy();
  jobs.clear();
  if (chipWin && !chipWin.isDestroyed()) chipWin.destroy();
}

/** the button came up: over the app it's a cancel, anywhere else the card parks there */
function release(job) {
  if (job !== heldJob) return;
  heldJob = null;
  followEnd();
  const p = screen.getCursorScreenPoint();
  const win = !job.sender.isDestroyed() && BrowserWindow.fromWebContents(job.sender);
  const b = win && !win.isMinimized() && win.isVisible() ? win.getBounds() : null;
  if (b && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height) {
    drop(job);
    return;
  }
  park(job, p);
}

// discord shows the file name, so it's the clip's title, minus what windows won't take in a name
function fileName(title, clipName) {
  const base = String(title || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  return `${(base || path.parse(clipName).name).slice(0, 120)}.mp4`;
}

async function keyFor(item, settings) {
  const st = await fs.stat(path.join(settings.clipLocation, item.name));
  const layers = await loadExportLayers(item.name, deps.getSettings).catch(() => null);
  // every setting the export pipeline reads starts with export, plus the speed pitch mode
  const conf = Object.keys(settings)
    .filter((k) => k.startsWith('export') || k === 'speedPitch')
    .sort()
    .map((k) => [k, settings[k]]);
  const edit = [item.start, item.end, item.volume, item.speed, item.audioMix ?? null];
  const raw = JSON.stringify([PIPELINE_VERSION, item.name, st.size, st.mtimeMs, edit, layers, conf]);
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

// encode slots. the clip warmer's pause isn't counted, so it's held once for as long as any
// encode runs instead of per export
let running = 0;
const waiting = [];
let warmerDone = null;

async function takeSlot() {
  if (running < SLOTS) {
    running++;
    if (!warmerDone) {
      const held = new Promise((r) => {
        warmerDone = r;
      });
      void deps.wrap(() => held);
    }
    return;
  }
  await new Promise((r) => waiting.push(r));
}

function giveSlot() {
  const next = waiting.shift();
  if (next) {
    next();
    return;
  }
  running--;
  if (!running && warmerDone) {
    warmerDone();
    warmerDone = null;
  }
}

/** most recent first by mtime, so a reuse moves the entry to the front */
function touch(dir) {
  const now = new Date();
  return fs.utimes(dir, now, now).catch(() => undefined);
}

async function exportOne(item, job, onProgress) {
  const settings = await deps.getSettings();
  const key = await keyFor(item, settings);
  job.dirs.add(key);
  const dir = path.join(ROOT, key);
  const out = path.join(dir, fileName(item.title, item.name));
  try {
    await fs.access(out);
    await touch(dir);
    onProgress(100);
    return out;
  } catch {
    /* not under this name */
  }
  // exported before the clip was renamed: the same file, under its new title
  const done = (await fs.readdir(dir).catch(() => [])).find((f) => f.endsWith('.mp4') && !f.startsWith('part_'));
  if (done) {
    await fs.rename(path.join(dir, done), out);
    await touch(dir);
    onProgress(100);
    return out;
  }
  // a second drag while the first is still encoding waits on the same export
  const shared = inflight.get(key);
  if (shared) {
    shared.listeners.add(onProgress);
    return shared.work;
  }
  const listeners = new Set([onProgress]);
  const work = (async () => {
    if (running >= SLOTS) {
      job.state = 'wait';
      paint(job);
    }
    await takeSlot();
    try {
      job.state = 'run';
      paint(job);
      await fs.mkdir(dir, { recursive: true });
      // written under another name and renamed, a half-written file never looks finished
      const part = path.join(dir, `part_${Date.now()}.mp4`);
      const res = await ffmpegModule.exportTrimmedVideoForShare(
        item.name,
        item.start,
        item.end,
        item.volume,
        item.speed,
        deps.getSettings,
        (pct) => listeners.forEach((l) => l(pct)),
        { audioMix: Array.isArray(item.audioMix) ? item.audioMix : null, outputPath: part, destination: 'drag' },
      );
      if (!res?.success) {
        await fs.rm(part, { force: true }).catch(() => undefined);
        throw new Error(res?.error || 'Export failed');
      }
      await fs.rename(part, out);
      return out;
    } finally {
      giveSlot();
    }
  })().finally(() => {
    inflight.delete(key);
    void prune();
  });
  inflight.set(key, { work, listeners });
  return work;
}

/** one after another, progress is over the whole set */
async function exportForDrag(sender, id, items) {
  const job = jobs.get(id);
  if (!job || job.sender !== sender) return { success: false, error: 'Cancelled', quiet: true };
  const list = (Array.isArray(items) ? items : []).filter((i) => i && typeof i.name === 'string').slice(0, MAX_ITEMS);
  if (!list.length) {
    drop(job);
    return { success: false, error: 'Nothing to export' };
  }
  job.names = list.map((i) => i.name);
  job.count = list.length;
  job.title = list.length > 1 ? `${list.length} clips` : list[0].title || path.parse(list[0].name).name;
  const paths = [];
  try {
    for (let i = 0; i < list.length; i++) {
      const report = (pct) => {
        job.progress = Math.min(1, (i + pct / 100) / list.length);
        if (!job.gone) paint(job);
      };
      paths.push(await exportOne(list[i], job, report));
    }
  } catch (err) {
    logger.warn('drag export failed', err?.message || err);
    const error = err?.message || String(err);
    if (job.stack && !job.gone) {
      job.state = 'failed';
      paint(job);
      setTimeout(() => drop(job), 4000).unref?.();
      return { success: false, error, quiet: true };
    }
    const quiet = job.gone;
    drop(job);
    return { success: false, error, quiet };
  }
  job.files = paths;
  job.progress = 1;
  if (job.gone) return { success: true };
  if (job === heldJob && !stillHeld(job)) release(job);
  if (job === heldJob) {
    drop(job);
    startDrag(sender, job.names[0], paths);
    return { success: true };
  }
  job.state = 'ready';
  paint(job);
  return { success: true };
}

async function iconFor(clipName, fallback) {
  const settings = await deps.getSettings();
  return deps.dragIcon(clipName ? path.join(settings.clipLocation, clipName) : fallback);
}

function startDrag(contents, clipName, files) {
  void iconFor(clipName, files[0])
    .then((icon) => {
      if (!icon || contents.isDestroyed()) return;
      contents.startDrag({ file: files[0], files, icon });
    })
    .catch((err) => logger.warn('export drag failed', err?.message || err));
}

async function onPark(e, msg) {
  const job = jobs.get(msg?.id);
  if (!job?.stack || job.stack.win.webContents !== e.sender) return;
  if (msg.type === 'close') {
    drop(job);
    return;
  }
  if (job.state !== 'ready' || !job.files) return;
  if (msg.type === 'copy') {
    try {
      await fileClipboard.copyFiles(job.files);
      job.state = 'copied';
      paint(job);
      setTimeout(() => drop(job), 1100).unref?.();
    } catch (err) {
      logger.warn('park copy failed', err?.message || err);
    }
    return;
  }
  if (msg.type === 'drag') {
    const win = job.stack.win;
    const icon = await iconFor(job.names[0], job.files[0]).catch(() => null);
    if (!icon || win.isDestroyed()) return;
    // blocks until the drop; electron doesn't say whether one happened, a cursor that ended up off
    // the card is taken as a drop. one dragged back onto its card stays
    win.webContents.startDrag({ file: job.files[0], files: job.files, icon });
    if (win.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const b = win.getBounds();
    if (p.x < b.x || p.x >= b.x + b.width || p.y < b.y || p.y >= b.y + b.height) drop(job);
  }
}

async function prune() {
  let names = [];
  try {
    names = await fs.readdir(ROOT);
  } catch {
    return;
  }
  const live = new Set(inflight.keys());
  for (const job of jobs.values()) for (const d of job.dirs) live.add(d);
  const now = Date.now();
  const dirs = [];
  for (const name of names) {
    try {
      dirs.push({ name, at: (await fs.stat(path.join(ROOT, name))).mtimeMs });
    } catch {
      /* gone already */
    }
  }
  dirs.sort((a, b) => b.at - a.at);
  for (const [i, d] of dirs.entries()) {
    if (i < KEEP || live.has(d.name) || now - d.at < GRACE_MS) continue;
    await fs.rm(path.join(ROOT, d.name), { recursive: true, force: true }).catch(() => undefined);
  }
}

function onFollow(e, msg) {
  const id = typeof msg?.id === 'string' ? msg.id : null;
  if (!id) return;
  if (msg.type === 'start') {
    if (heldJob) release(heldJob);
    const job = {
      id,
      sender: e.sender,
      names: [],
      title: '',
      thumb: null,
      count: Math.max(1, Number(msg.count) || 1),
      progress: 0,
      state: 'run',
      seen: { x: Number(msg.x) || 0, y: Number(msg.y) || 0, at: Date.now() },
      stack: null,
      files: null,
      dirs: new Set(),
      gone: false,
    };
    jobs.set(id, job);
    heldJob = job;
    // the chip and parked cards would keep the app alive after its window closed
    if (!watchedSenders.has(e.sender)) {
      watchedSenders.add(e.sender);
      e.sender.once('destroyed', closeAll);
    }
    followStart();
    return;
  }
  const job = jobs.get(id);
  if (!job || job.sender !== e.sender) return;
  if (msg.type === 'move') job.seen = { x: Number(msg.x) || 0, y: Number(msg.y) || 0, at: Date.now() };
  else if (msg.type === 'up') release(job);
  else if (msg.type === 'cancel') drop(job);
}

function init(d) {
  deps = d;
  const { ipcMain } = d;
  ipcMain.handle('clip-drag-export', (e, id, items) => exportForDrag(e.sender, id, items));
  ipcMain.on('clip-drag-follow', onFollow);
  ipcMain.on('drag-park', (e, msg) => void onPark(e, msg));
  // off the launch path
  setTimeout(() => void prune(), 60_000).unref?.();
}

module.exports = { init };
