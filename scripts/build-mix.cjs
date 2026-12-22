// the Setsu Mix window (Setsu.exe --mix, main/mix/app.cjs) into renderer-dist/mix-app: one js and one
// css file, so a first open reads a handful of files instead of vite's chunks. runs after vite build,
// which empties renderer-dist and puts the mic pictures there, both windows use that one copy
const path = require('node:path');
const fs = require('node:fs');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'renderer-dist', 'mix-app');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const started = Date.now();
buildSync({
  entryPoints: { mix: path.join(root, 'src/renderer/mix/app/main.tsx') },
  outdir: out,
  bundle: true,
  minify: true,
  jsx: 'automatic',
  format: 'iife',
  target: 'chrome140',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.png': 'file', '.webp': 'file', '.woff2': 'file', '.woff': 'file' },
  assetNames: 'assets/[name]-[hash]',
  legalComments: 'none',
});
fs.writeFileSync(
  path.join(out, 'index.html'),
  `<!doctype html><html lang="en" data-mics="../mics/"><head><meta charset="UTF-8"><title>Setsu Mix</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'">
<style>html,body{margin:0;height:100%;background:#050608}</style>
<link rel="stylesheet" href="mix.css"></head><body><div id="root"></div><script src="mix.js"></script></body></html>
`,
);
const size = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size), 0);
console.log(`setsu mix window ${(size(out) / 1024).toFixed(0)} KB in ${Date.now() - started} ms -> ${out}`);
