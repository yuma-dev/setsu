// npm run design: setsu's vite (5173, reused when npm run dev already has it), the studio ui's
// vite (5174), then the studio host. ctrl+c or closing the window stops what this started.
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

if (await listening(5173)) console.log('[design] reusing the setsu vite already on 5173');
else run('vite', process.execPath, [viteBin]);

if (await listening(5174)) console.log('[design] reusing the studio vite already on 5174');
else run('ui', process.execPath, [viteBin, '--config', path.join(here, 'vite.config.mjs')]);

await Promise.all([waitFor(5173, 60000), waitFor(5174, 60000)]);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const host = spawn(electron, [path.join(here, 'host', 'main.cjs')], { cwd: repo, stdio: 'inherit', env });
host.on('exit', (code) => {
  stopAll();
  process.exit(code ?? 0);
});
