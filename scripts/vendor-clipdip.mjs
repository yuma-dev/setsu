// Copies the clipdip binary from the in-repo cargo build into vendor/clipdip/
// as "Setsu Recorder.exe" so electron-builder ships it as resources/clipdip/.
// cargo keeps building clipdip.exe, the rename happens only here. ffmpeg is not vendored
// here: both apps use vendor/ffmpeg (resources/ffmpeg/ in the package), which
// main/clipdip.js writes into clipdip's output.ffmpeg_path.
// Run via `npm run vendor:clipdip` (or as part of `npm run build`).
import { copyFileSync, mkdirSync, existsSync, statSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const exe = join(repo, "clipdip", "target", "release", "clipdip.exe");
const outDir = join(repo, "vendor", "clipdip");

if (!existsSync(exe)) {
  console.error(`vendor-clipdip: missing ${exe}`);
  console.error("Build it first: npm run build:clipdip");
  process.exit(1);
}

// start empty: everything left here ships as resources/clipdip/ (the pre-merge
// ffmpeg pair and an old preparer exe both lingered)
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const dest = join(outDir, "Setsu Recorder.exe");
copyFileSync(exe, dest);
console.log(`vendor-clipdip: Setsu Recorder.exe (${(statSync(dest).size / 1048576).toFixed(1)} MB) -> ${outDir}`);

// the library's audio decode helper (main/media-helper.js); without it the library spawns ffmpeg
const helper = join(repo, "clipdip", "target", "release", "setsu-media.exe");
if (existsSync(helper)) {
  copyFileSync(helper, join(outDir, "setsu-media.exe"));
  console.log(`vendor-clipdip: setsu-media.exe -> ${outDir}`);
} else {
  console.warn(`vendor-clipdip: no ${helper}, the build ships without it`);
}
