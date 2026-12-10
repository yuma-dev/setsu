#!/usr/bin/env node
// screenshots of the dev app for release notes and broadcasts. by default they land in the feed
// clone's media/ under a content hash like the designer does, ready for ::image{src=...}. with --out
// they go to a folder as <name>.png instead, as raw material for scripts/note-card.mjs
//
//   node scripts/note-shot.mjs <name> --go settings/clipdip-video --crop ".vq-hero"
//        [--click <css>] [--hover <css>] [--eval <js>] [--wait <ms>] [--pad <px>] [--jpeg]
//        [--scale 2] [--out <dir>] [--repo <feed clone>]
//   node scripts/note-shot.mjs --spec shots.json [--scale 2] [--out <dir>]
//        shots.json: [{ "name", "go", "click", "eval", "hover", "crop", "wait", "pad", "jpeg", "dump" }, ...]
//
// go is "library" or "settings/<section id>" (settings/nav.ts). steps run in that order: go, wait,
// click, eval, hover, then the shot of crop (the whole window without one). a raw shot straight in a
// note is rarely right: the bubble shows it ~350 px wide, so a full page turns into a strip nobody
// can read. crop tight, or shoot at --scale 2 into --out and build a card with note-card.mjs.
// dump (with --out) is a js expression whose result lands in <name>.json beside the shot, element
// boxes for an animated card that has to line up with the real ui
// png for plain ui, --jpeg (q88) when gameplay or thumbnails are in it: a compare shot was 752 KB as png
//
// starts its own vite (if 5173 is free) and its own electron window with a debugging port, which
// shows on screen while it runs. electron holds the single-instance lock, so the installed Setsu
// and npm run dev have to be closed. a recorder the dev app starts from clipdip/target is stopped
// again at the end, one that was already running is left alone
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const PORT = 9333;
const VITE = 5173;

function args() {
  const a = process.argv.slice(2);
  const opt = (k) => {
    const i = a.indexOf(`--${k}`);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const common = {
    repo: path.resolve(opt('repo') ?? path.join(root, '..', 'setsu-messages')),
    out: opt('out') ? path.resolve(opt('out')) : null,
    scale: Number(opt('scale') ?? 1),
  };
  if (opt('spec')) return { ...common, shots: JSON.parse(fs.readFileSync(opt('spec'), 'utf8')) };
  const name = a[0] && !a[0].startsWith('--') ? a[0] : null;
  if (!name) {
    console.error('usage: node scripts/note-shot.mjs <name> --go settings/<section> [--crop <css>] [--click <css>] [--hover <css>] [--eval <js>]');
    console.error('                                         [--wait <ms>] [--pad <px>] [--jpeg] [--scale 2] [--out <dir>]');
    console.error('   or: node scripts/note-shot.mjs --spec shots.json [--scale 2] [--out <dir>]');
    process.exit(1);
  }
  const shot = { name, jpeg: a.includes('--jpeg') };
  for (const k of ['go', 'click', 'eval', 'hover', 'crop', 'wait', 'pad']) shot[k] = opt(k);
  return { ...common, shots: [shot] };
}

/** [{ pid, name, exe }] */
function processes() {
  const out = execFileSync(
    'powershell',
    ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath | ConvertTo-Json -Compress'],
    { encoding: 'utf8', maxBuffer: 32 << 20 },
  );
  return JSON.parse(out).map((p) => ({ pid: p.ProcessId, name: p.Name ?? '', exe: p.ExecutablePath ?? '' }));
}

const isRecorder = (p) => /^(Setsu Recorder|clipdip)\.exe$/i.test(p.name);
const killTree = (pid) => {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* already gone */
  }
};

const listening = (port) =>
  new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not yet */
    }
    if (Date.now() > end) throw Error(`timed out waiting for ${what}`);
    await sleep(400);
  }
}

const { repo, out, scale, shots } = args();
if (!out && !fs.existsSync(path.join(repo, 'feed.json'))) {
  console.error(`no feed clone at ${repo} (clone github.com/yuma-dev/setsu-messages there, pass --repo, or use --out)`);
  process.exit(1);
}

const before = processes();
const electronExe = require('electron');
const blocking = before.filter(
  (p) => /^Setsu\.exe$/i.test(p.name) || (p.exe && path.resolve(p.exe).toLowerCase() === path.resolve(electronExe).toLowerCase()),
);
if (blocking.length) {
  console.error(`close these first, electron allows one Setsu at a time: ${blocking.map((p) => `${p.name} (${p.pid})`).join(', ')}`);
  process.exit(1);
}
const recordersBefore = new Set(before.filter(isRecorder).map((p) => p.pid));

let vite = null;
let electron = null;
let browser = null;
const saved = [];
try {
  if (!(await listening(VITE))) {
    vite = spawn(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(VITE), '--strictPort'], {
      cwd: root,
      stdio: 'ignore',
    });
    await until('vite', () => listening(VITE), 60_000);
  }
  const env = { ...process.env };
  // set in some shells (the Claude Code one among them), electron then runs main.js as plain node
  delete env.ELECTRON_RUN_AS_NODE;
  electron = spawn(electronExe, ['.', `--remote-debugging-port=${PORT}`], { cwd: root, env, stdio: 'ignore' });
  let exited = false;
  electron.once('exit', () => (exited = true));
  const quit = () => Error('electron quit right away, is another Setsu still running?');

  browser = await until(
    'the dev app',
    async () => {
      if (exited) throw quit();
      return chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    },
    60_000,
  ).catch((e) => {
    throw exited ? quit() : e;
  });
  const page = await until(
    'the main window',
    () => browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes(`:${VITE}`)),
    60_000,
  );
  await until('the app to finish loading', () => page.evaluate(() => typeof window.__go === 'function'), 60_000);
  let cdp = null;
  if (scale !== 1) {
    // only the pixel density, the layout stays what the window shows
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: scale, mobile: false });
  }
  // intro zoom and the first library mount
  await sleep(3000);

  for (const s of shots) {
    if (s.go) await page.evaluate((to) => window.__go(to), s.go);
    await sleep(Number(s.wait ?? 1500));
    if (s.click) {
      await page.click(s.click);
      await sleep(400);
    }
    if (s.eval) {
      await page.evaluate(s.eval);
      await sleep(400);
    }
    if (s.hover) {
      await page.hover(s.hover);
      await sleep(600);
    }
    let clip;
    if (s.crop) {
      const el = page.locator(s.crop).first();
      await el.waitFor({ state: 'visible', timeout: 15_000 });
      const box = await el.boundingBox();
      const view = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
      const pad = Number(s.pad ?? 0);
      const x = Math.max(0, box.x - pad);
      const y = Math.max(0, box.y - pad);
      clip = { x, y, width: Math.min(view.w - x, box.width + pad * 2), height: Math.min(view.h - y, box.height + pad * 2) };
    }
    // page.screenshot over connectOverCDP comes out at 1x whatever the override says
    const img = cdp
      ? Buffer.from(
          (
            await cdp.send('Page.captureScreenshot', {
              format: s.jpeg ? 'jpeg' : 'png',
              ...(s.jpeg ? { quality: 88 } : {}),
              ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
            })
          ).data,
          'base64',
        )
      : await page.screenshot(s.jpeg ? { type: 'jpeg', quality: 88, clip } : { type: 'png', clip });
    const slug = String(s.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'shot';
    const ext = s.jpeg ? 'jpg' : 'png';
    let file;
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      file = path.join(out, `${slug}.${ext}`);
    } else {
      file = path.join(repo, 'media', `${slug}-${crypto.createHash('sha1').update(img).digest('hex').slice(0, 8)}.${ext}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    fs.writeFileSync(file, img);
    saved.push(file);
    if (s.dump && out) fs.writeFileSync(path.join(out, `${slug}.json`), JSON.stringify(await page.evaluate(s.dump), null, 1));
    const shown = out ? file : path.relative(repo, file).replace(/\\/g, '/');
    console.log(`${shown}  ${(img.length / 1024).toFixed(0)} KB${clip ? `  ${Math.round(clip.width * scale)}x${Math.round(clip.height * scale)}` : ''}`);
  }
} finally {
  await browser?.close().catch(() => {});
  if (electron?.pid) killTree(electron.pid);
  if (vite?.pid) killTree(vite.pid);
  // the dev app starts clipdip/target/release when no recorder was running; that one goes again
  for (const p of processes().filter(isRecorder)) {
    if (!recordersBefore.has(p.pid) && p.exe.toLowerCase().startsWith(root.toLowerCase())) killTree(p.pid);
  }
}
if (!saved.length) process.exitCode = 1;
