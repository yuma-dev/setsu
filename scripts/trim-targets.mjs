// cargo never deletes what an older toolchain, version or dependency left behind, the target folders
// filled the disk that way. a profile folder over the cap goes as a whole, the next build of it is
// a full one (engine about 3 min). last step of npm run build
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CAP_GB = 8;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function size(dir) {
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) bytes += size(full);
    else bytes += statSync(full, { throwIfNoEntry: false })?.size ?? 0;
  }
  return bytes;
}

for (const target of ["openwave/target", "clipdip/target"]) {
  for (const profile of ["debug", "fast", "release"]) {
    const dir = join(root, target, profile);
    if (!existsSync(dir)) continue;
    const gb = size(dir) / 2 ** 30;
    if (gb < CAP_GB) continue;
    console.log(`trim-targets: ${target}/${profile} is ${gb.toFixed(1)} GB, removed`);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      // something still runs from there, the next build tries again
      console.log(`trim-targets: ${e.message}`);
    }
  }
}
