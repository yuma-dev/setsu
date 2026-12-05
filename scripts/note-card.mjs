#!/usr/bin/env node
// renders a small html card into the feed clone's media/ for a release note or broadcast. the bubble
// shows pictures ~350 px wide (max 210 px tall, taller gets cropped), so a card is laid out at that
// size and rendered at 2x: one idea, a tight crop of what changed, labels big enough to read there
//
//   node scripts/note-card.mjs <name> <card.html> [--jpeg] [--repo <feed clone>]
//
// the card is the html's first element, size it in css (360 x 220 fits the bubble). relative paths
// in the html resolve next to it, so raw shots from note-shot.mjs --out can sit beside it.
// injected before the card's own css: inter (the app font), the app's colour tokens as
// --bg --card --line --text --text-2 --text-3 --accent --accent-glyph --coral, and .chip / .chip.accent
// (the compare's pill labels)
import crypto from 'node:crypto';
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
const [name, html] = a.filter((x, i) => !x.startsWith('--') && !(i > 0 && a[i - 1] === '--repo'));
if (!name || !html || !fs.existsSync(html)) {
  console.error('usage: node scripts/note-card.mjs <name> <card.html> [--jpeg] [--repo <feed clone>]');
  process.exit(1);
}
const jpeg = a.includes('--jpeg');
const repo = path.resolve(opt('repo') ?? path.join(root, '..', 'setsu-messages'));

const font = pathToFileURL(path.join(root, 'node_modules', '@fontsource-variable', 'inter', 'files', 'inter-latin-wght-normal.woff2')).href;
// mirrors :root in src/renderer/styles.css and .vq-chip in settings/sections/clipdip/video.css
// jpeg has no alpha: rounded corners get the bubble's colour instead of white
const base = `<style>
@font-face { font-family: "Inter Variable"; font-weight: 100 900; src: url("${font}") format("woff2"); }
:root {
  --bg: #050608; --card: #1c1c1c; --line: rgba(255, 255, 255, 0.07);
  --text: #f4f4f6; --text-2: rgba(255, 255, 255, 0.56); --text-3: rgba(255, 255, 255, 0.34);
  --accent: #8e329b; --accent-glyph: #c774e0; --coral: #ff5e5b;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: ${jpeg ? '#1f1f1f' : 'transparent'}; }
body { font-family: "Inter Variable", "Segoe UI", sans-serif; color: var(--text); -webkit-font-smoothing: antialiased; }
.chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 650;
  color: #fff; background: rgba(0, 0, 0, 0.62); backdrop-filter: blur(6px); }
.chip.accent { background: color-mix(in srgb, var(--accent) 72%, rgba(0, 0, 0, 0.5)); }
</style>`;

const src = fs.readFileSync(html, 'utf8');
const doc = /<head[^>]*>/i.test(src) ? src.replace(/<head[^>]*>/i, (m) => `${m}${base}`) : `${base}${src}`;
const tmp = path.join(path.dirname(path.resolve(html)), `.note-card-${process.pid}.html`);
fs.writeFileSync(tmp, doc);

const browser = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] });
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 800 }, deviceScaleFactor: 2 });
  await page.goto(pathToFileURL(tmp).href);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState('networkidle');
  const card = page.locator('body > *:not(style):not(script)').first();
  const box = await card.boundingBox();
  if (box.width > 380 || box.height > 230) console.warn(`card is ${Math.round(box.width)}x${Math.round(box.height)}, the bubble shows ~350x210`);
  const img = await card.screenshot(jpeg ? { type: 'jpeg', quality: 90 } : { type: 'png', omitBackground: true });
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'card';
  const rel = `media/${slug}-${crypto.createHash('sha1').update(img).digest('hex').slice(0, 8)}.${jpeg ? 'jpg' : 'png'}`;
  fs.mkdirSync(path.join(repo, 'media'), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), img);
  console.log(`${rel}  ${(img.length / 1024).toFixed(0)} KB  ${Math.round(box.width * 2)}x${Math.round(box.height * 2)}`);
} finally {
  await browser.close();
  fs.rmSync(tmp, { force: true });
}
