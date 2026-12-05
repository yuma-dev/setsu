import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateChangelog } from './changelog.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { version, lastTag, body } = generateChangelog(root);
const draftFile = join(root, 'RELEASE_DRAFT.md');

writeFileSync(draftFile, `${body}\n`, 'utf8');

console.log(`\nRelease notes preview - v${version} (since ${lastTag ?? 'beginning'})\n`);
console.log('-'.repeat(50));
console.log(body);
console.log('-'.repeat(50));
console.log('\nEdit RELEASE_DRAFT.md to make changes, then run: npm run release');
console.log('To regenerate from scratch, delete RELEASE_DRAFT.md and re-run this command.\n');

if (process.argv.includes('--no-designer')) process.exit(0);

// which note the designer opens: a version passed in (npm run release:preview -- 3.10.0), else the
// newest note in the feed clone above package.json (a draft written before the version bump), else
// this version
const semver = (v) => (v.match(/\d+/g) ?? []).slice(0, 3).map(Number);
const newer = (a, b) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
let noteVersion = process.argv.slice(2).find((a) => /^\d+\.\d+\.\d+$/.test(a));
if (!noteVersion) {
  try {
    const feed = JSON.parse(readFileSync(join(root, '..', 'setsu-messages', 'feed.json'), 'utf8'));
    for (const n of feed.notes ?? []) if (newer(n.version, noteVersion ?? version)) noteVersion = n.version;
  } catch {
    /* no clone yet, the designer offers to make one */
  }
}
noteVersion ??= version;

// the in-app note is written in the designer and published to the feed repo, not baked in.
// the dev app shares the installed app's single-instance lock, so Setsu has to be closed
console.log(`Starting the dev app in the message designer with the note for v${noteVersion}.`);
console.log('Close the installed Setsu first if it is running. Skip this with --no-designer.\n');
const child = spawn('npm', ['run', 'dev'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, SETSU_DESIGNER: noteVersion },
});
child.on('exit', (code) => process.exit(code ?? 0));
