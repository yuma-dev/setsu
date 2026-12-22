// node scripts/if-changed.mjs <name> <output> <input...> -- <command>
// runs the command only when an input's content changed since it last passed, or the output is gone.
// content, not mtime: a checkout touches files that did not change
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const split = args.indexOf("--");
const [name, output, ...inputs] = args.slice(0, split);
const command = args.slice(split + 1).join(" ");

const hash = createHash("sha256").update(command);
function add(file) {
  const full = join(root, file);
  if (statSync(full).isDirectory()) for (const entry of readdirSync(full).sort()) add(`${file}/${entry}`);
  else hash.update(file).update("\0").update(readFileSync(full));
}
inputs.forEach(add);
const now = hash.digest("hex");

const stamp = join(root, "node_modules", ".cache", "if-changed", name);
if (existsSync(join(root, output)) && existsSync(stamp) && readFileSync(stamp, "utf8") === now) {
  console.log(`${name}: unchanged, skipped`);
  process.exit(0);
}
const { status } = spawnSync(command, { cwd: root, shell: true, stdio: "inherit" });
if (status !== 0) process.exit(status ?? 1);
mkdirSync(dirname(stamp), { recursive: true });
writeFileSync(stamp, now);
