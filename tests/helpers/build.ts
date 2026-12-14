// Builds dist/ once for tests that spawn the real CLI. `npm test` builds first (scripts/run-tests.mjs),
// so this is normally a no-op; it only builds when a test file is run on its own and dist/ is stale.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..", "..");
export const CLI_PATH = path.join(root, "dist", "cli", "index.js");

function newestMtime(dir: string): number {
  let newest = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestMtime(p) : fs.statSync(p).mtimeMs);
  }
  return newest;
}

export function ensureBuilt(): string {
  const stale = !fs.existsSync(CLI_PATH) || fs.statSync(CLI_PATH).mtimeMs < newestMtime(path.join(root, "src"));
  if (stale) {
    const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
    const r = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: root, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`build failed:\n${r.stdout}${r.stderr}`);
  }
  return CLI_PATH;
}
