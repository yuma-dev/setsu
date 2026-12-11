// proof that the studio left the real library and profile alone: `snap` records size + mtime of
// every file under both, `diff` compares against that. chromium's own dirs in the profile are
// skipped, a running setsu changes those by itself.
//   node design/check-untouched.mjs snap
//   node design/check-untouched.mjs diff
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1'));
const out = path.join(here, 'local', 'untouched.json');
const profile = process.env.CLIPLIB_PROFILE_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Clips');
const settings = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
const library = settings.clipLocation;

const CHROMIUM = new Set(['cache', 'code cache', 'gpucache', 'local storage', 'session storage', 'network', 'blob_storage', 'crashpad', 'dawngraphitecache', 'dawnwebgpucache', 'grshadercache', 'shadercache', 'gpupersistentcache', 'shared dictionary', 'sharedstorage', 'videodecodestats', 'dips', 'preferences', 'local state', 'shared_proto_db', 'extension state', 'devtoolsactiveport', 'declarative_performance_observer.db', 'declarative_performance_observer.db-journal']);

function walk(root, skipTop, acc = {}) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (skipTop && dir === root && CHROMIUM.has(e.name.toLowerCase())) continue;
      if (e.isDirectory()) stack.push(full);
      else {
        try {
          const st = fs.statSync(full);
          acc[full] = `${st.size}:${Math.round(st.mtimeMs)}`;
        } catch {}
      }
    }
  }
  return acc;
}

const now = () => ({ ...walk(profile, true), ...walk(library, false) });

if (process.argv[2] === 'snap') {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const data = now();
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), profile, library, files: data }));
  console.log(`snapshot: ${Object.keys(data).length} files under ${profile} and ${library}`);
} else if (process.argv[2] === 'diff') {
  const before = JSON.parse(fs.readFileSync(out, 'utf8'));
  const after = now();
  const changed = [];
  for (const [f, v] of Object.entries(after)) {
    if (!(f in before.files)) changed.push(`added    ${f}`);
    else if (before.files[f] !== v) changed.push(`changed  ${f}`);
  }
  for (const f of Object.keys(before.files)) if (!(f in after)) changed.push(`removed  ${f}`);
  console.log(changed.length ? changed.join('\n') : `untouched since ${before.at} (${Object.keys(after).length} files)`);
  process.exitCode = changed.length ? 1 : 0;
} else {
  console.log('usage: node design/check-untouched.mjs snap|diff');
}
