// Copies the Setsu Mix engine from the in-repo cargo build (openwave/) into vendor/mix/ so
// electron-builder ships it as resources/mix/, the way vendor-clipdip.mjs does the recorder. cargo
// builds openwave.exe, the rename to "Setsu Audio.exe" happens only here. Setsu runs
// `resources/mix/Setsu Audio.exe --setup` once (one UAC) and stages newer builds through
// --apply-update after that (main/mix/setsu.js).
// Run via `npm run vendor:mix` (or as part of `npm run build`).
import { copyFileSync, mkdirSync, existsSync, statSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const release = join(repo, "openwave", "target", "release");
const outDir = join(repo, "vendor", "mix");

// [built name, shipped name]. the three siblings keep their names, setup copies them by name
const FILES = [
  ["openwave.exe", "Setsu Audio.exe"],
  ["openwave-vdev-svc.exe", "openwave-vdev-svc.exe"],
  ["openwave-vdev.exe", "openwave-vdev.exe"],
  ["openwave-vst-worker.exe", "openwave-vst-worker.exe"],
];

const missing = FILES.filter(([name]) => !existsSync(join(release, name)));
if (missing.length) {
  console.error(`vendor-mix: missing ${missing.map(([n]) => n).join(", ")} in ${release}`);
  console.error("Build it first: npm run build:mix");
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const [from, to] of FILES) {
  copyFileSync(join(release, from), join(outDir, to));
  console.log(`vendor-mix: ${to} (${(statSync(join(outDir, to)).size / 1048576).toFixed(1)} MB)`);
}
copyFileSync(join(repo, "openwave", "LICENSE"), join(outDir, "LICENSE"));
// the start menu shortcut's icon, a file outside the asar
copyFileSync(join(repo, "main", "mix", "mix.ico"), join(outDir, "mix.ico"));

// setsu compares these with the installed files instead of hashing ~60 MB on every launch, and
// only ever moves the engine forward (main/mix/setsu.js)
const version = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(join(repo, "openwave", "Cargo.toml"), "utf8"))[1];
const sha256 = {};
for (const [, to] of FILES) sha256[to] = createHash("sha256").update(readFileSync(join(outDir, to))).digest("hex");
writeFileSync(join(outDir, "manifest.json"), JSON.stringify({ version, sha256 }, null, 2));
console.log(`vendor-mix: engine ${version}`);
