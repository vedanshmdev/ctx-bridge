// Cross-platform test runner. Node 20's `--test` does not expand globs and
// shells differ on quoting, so we collect tests/**/*.test.ts ourselves.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : p.endsWith(".test.ts") ? [p] : [];
  });
}

// Build once up front: end-to-end tests spawn dist/cli/index.js, and parallel test files must not race to build it.
const tsc = join("node_modules", "typescript", "bin", "tsc");
const build = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const files = walk("tests").sort();
if (files.length === 0) {
  console.error("No test files found under tests/");
  process.exit(1);
}
const r = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
