// Keep `.ctx/` out of `git status` via .git/info/exclude (local, never committed), not .gitignore.
// Uses the same fenced block as config.toml so uninstall restores the file exactly.

import * as fs from "node:fs";
import * as path from "node:path";
import { runGit } from "../core/git.js";
import { applyBlock, hasBlock, removeBlock } from "./fence.js";
import { readTextIfExists, result, writeTextAtomic, type ConfigResult, type WriteOptions } from "./result.js";

const ENTRY = ".ctx/";

/** Absolute path of this repo's info/exclude (worktree-aware via `git rev-parse --git-path`), or null if not a repo. */
export function gitExcludePath(cwd: string): string | null {
  const r = runGit(cwd, ["rev-parse", "--git-path", "info/exclude"]);
  const out = r.stdout.trim();
  return r.ok && out ? path.resolve(cwd, out) : null;
}

const alreadyIgnored = (text: string): boolean =>
  text.split(/\r?\n/).some((l) => l.trim() === ENTRY || l.trim() === ".ctx" || l.trim() === "/.ctx/" || l.trim() === "/.ctx");

export function addGitExclude(cwd: string, opts: WriteOptions = {}): ConfigResult {
  const label = "git exclude";
  const file = gitExcludePath(cwd);
  if (!file) return result(label, path.join(cwd, ".git", "info", "exclude"), "skipped", "not a git repository");

  const existing = readTextIfExists(file);
  const text = existing ?? "";
  if (!hasBlock(text) && alreadyIgnored(text)) return result(label, file, "unchanged", ".ctx/ is already excluded");

  const next = applyBlock(text, [ENTRY]);
  if (!next.changed) return result(label, file, "unchanged");
  if (!opts.dryRun) writeTextAtomic(file, next.text);
  return result(label, file, existing === null ? "created" : "updated");
}

export function removeGitExclude(cwd: string, opts: WriteOptions = {}): ConfigResult {
  const label = "git exclude";
  const file = gitExcludePath(cwd);
  if (!file) return result(label, path.join(cwd, ".git", "info", "exclude"), "skipped", "not a git repository");
  const text = readTextIfExists(file);
  if (text === null) return result(label, file, "unchanged", "file does not exist");
  const r = removeBlock(text);
  if (!r.removed) return result(label, file, "unchanged", "no ctx-handover block");
  if (r.text === "") {
    if (!opts.dryRun) fs.unlinkSync(file); // the file existed only to hold our entry (git does not need it)
    return result(label, file, "removed", "file was empty after removal and has been deleted");
  }
  if (!opts.dryRun) writeTextAtomic(file, r.text);
  return result(label, file, "updated");
}
