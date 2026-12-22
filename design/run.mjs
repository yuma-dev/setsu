// npm run design: setsu's vite (5173, reused when npm run dev already has it), the studio ui's
// vite (5174), then the studio host. ctrl+c or closing the window stops what this started.
// a port held by some other project's vite (onlook kept one on 5173) is skipped, not reused
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const electron = require('electron');
const viteBin = path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js');

const started = [];

function listening(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

async function waitFor(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await listening(port)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`nothing came up on ${port} in ${ms / 1000} s`);
}

// only a vite in this repo serves its package.json over /@fs, and the probe, a file at the vite
// root, tells the app's vite from the studio ui's. a miss comes back as the spa index.html with a
// 200, so html counts as no
async function servesRepo(port, probe) {
  const get = (p) =>
    fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.ok && !String(r.headers.get('content-type')).includes('text/html'),
      () => false,
    );
  return (await get(`/@fs/${repo.replace(/\\/g, '/')}/package.json`)) && (await get(probe));
}

async function pickPort(port, label, probe, taken) {
  for (let p = port; p < port + 20; p++) {
    if (p === taken) continue;
    if (!(await listening(p))) return { port: p, reuse: false };
    if (await servesRepo(p, probe)) return { port: p, reuse: true };
    console.log(`[design] ${p} is held by something else, not ${label}`);
  }
  throw new Error(`no free port for ${label} near ${port}`);
}

function run(label, cmd, args) {
  // node directly, not npx: on windows npx goes through cmd
  const child = spawn(cmd, args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
  const tag = (d) => d.toString().split(/\r?\n/).filter(Boolean).map((l) => `[${label}] ${l}`).join('\n');
  child.stdout.on('data', (d) => console.log(tag(d)));
  child.stderr.on('data', (d) => console.error(tag(d)));
  started.push(child);
  return child;
}

function stopAll() {
  for (const c of started) if (c.exitCode === null) c.kill();
}

process.on('SIGINT', () => {
  stopAll();
  process.exit(0);
});

const app = await pickPort(5173, 'the setsu vite', '/settings/nav.ts');
if (app.reuse) console.log(`[design] reusing the setsu vite already on ${app.port}`);
else run('vite', process.execPath, [viteBin, '--port', String(app.port)]);
// localStorage is per origin, the copied profile only carries it for 5173
if (app.port !== 5173) console.log('[design] frames miss the app\'s localStorage prefs (rail pin, feed groups, boot intro) off 5173');

// the app's vite may not listen yet, so its port still looks free here
const ui = await pickPort(5174, 'the studio ui vite', '/FrameView.tsx', app.port);
if (ui.reuse) console.log(`[design] reusing the studio vite already on ${ui.port}`);
else run('ui', process.execPath, [viteBin, '--config', path.join(here, 'vite.config.mjs'), '--port', String(ui.port)]);

await Promise.all([waitFor(app.port, 60000), waitFor(ui.port, 60000)]);

const env = { ...process.env, STUDIO_RENDERER_URL: `http://127.0.0.1:${app.port}`, STUDIO_UI_URL: `http://127.0.0.1:${ui.port}` };
delete env.ELECTRON_RUN_AS_NODE;
const host = spawn(electron, [path.join(here, 'host', 'main.cjs')], { cwd: repo, stdio: 'inherit', env });
host.on('exit', (code) => {
  stopAll();
  process.exit(code ?? 0);
});
