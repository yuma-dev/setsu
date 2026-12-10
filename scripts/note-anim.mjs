#!/usr/bin/env node
// renders an animated note card into the feed clone's media/ as a looping mp4 for ::video{src=... loop}.
// the page drives its cards with window.__frame(t) (t in seconds) and skips its own rAF loop while
// window.__still is set, so every frame is stepped exactly and the loop closes on the same frame
//
//   node scripts/note-anim.mjs <name> <page.html> --el "#d2" --dur 8 [--fps 30] [--crf 24] [--out <dir>] [--repo <feed clone>]
//
// --dur is the card's loop length, frames are rendered at 2x. the bubble rounds media itself, so the
// element's own radius and border are dropped. inter is loaded from node_modules, not the network
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const a = process.argv.slice(2);
const opt = (k) => {
  const i = a.indexOf(`--${k}`);
  return i >= 0 ? a[i + 1] : undefined;
};
const [name, html] = a.filter((x, i) => !x.startsWith('--') && !(i > 0 && a[i - 1].startsWith('--')));
const sel = opt('el');
const dur = Number(opt('dur'));
if (!name || !html || !fs.existsSync(html) || !sel || !(dur > 0)) {
  console.error('usage: node scripts/note-anim.mjs <name> <page.html> --el <css> --dur <seconds> [--fps 30] [--crf 24] [--out <dir>]');
  process.exit(1);
}
const fps = Number(opt('fps') ?? 30);
const crf = String(opt('crf') ?? 24);
const repo = path.resolve(opt('repo') ?? path.join(root, '..', 'setsu-messages'));
const outDir = opt('out') ? path.resolve(opt('out')) : path.join(repo, 'media');
const ffmpeg = path.join(root, 'vendor', 'ffmpeg', 'ffmpeg.exe');
const font = pathToFileURL(path.join(root, 'node_modules', '@fontsource-variable', 'inter', 'files', 'inter-latin-wght-normal.woff2')).href;

const browser = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] });
const tmp = path.join(outDir, `.note-anim-${process.pid}.mp4`);
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 1600 }, deviceScaleFactor: 2 });
  await page.goto(pathToFileURL(path.resolve(html)).href);
  await page.addStyleTag({
    content: `@font-face{font-family:Inter;font-weight:100 900;src:url("${font}") format("woff2")}${sel}{border-radius:0!important;border:0!important}`,
  });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState('networkidle');
  if (!(await page.evaluate(() => typeof window.__frame === 'function'))) throw new Error('the page has no window.__frame(t)');
  await page.evaluate(() => (window.__still = true));
  const el = page.locator(sel);
  const box = await el.boundingBox();
  if (!box) throw new Error(`${sel} not found`);
  // x264 wants even sizes
  const clip = { x: box.x, y: box.y, width: Math.floor(box.width), height: Math.floor(box.height) };

  fs.mkdirSync(outDir, { recursive: true });
  const ff = spawn(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', crf, '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart', '-an', tmp],
    { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((res, rej) => ff.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exited ${code}`)))));
  const n = Math.round(dur * fps);
  for (let i = 0; i < n; i++) {
    await page.evaluate((t) => window.__frame(t), i / fps);
    const png = await page.screenshot({ clip, type: 'png' });
    if (!ff.stdin.write(png)) await new Promise((r) => ff.stdin.once('drain', r));
  }
  ff.stdin.end();
  await done;

  const buf = fs.readFileSync(tmp);
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'anim';
  const file = `${slug}-${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 8)}.mp4`;
  fs.renameSync(tmp, path.join(outDir, file));
  console.log(`${opt('out') ? path.join(outDir, file) : `media/${file}`}  ${(buf.length / 1024).toFixed(0)} KB  ${clip.width * 2}x${clip.height * 2}  ${n} frames`);
} finally {
  await browser.close();
  fs.rmSync(tmp, { force: true });
}
