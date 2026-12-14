// Git extractor. Git is authoritative for workspace state (CLAUDE.md).
// Every call has a timeout and never throws: failures come back as ok=false / null.

import { spawnSync } from "node:child_process";
import type { DiffSnippet, TaggedFileChange } from "./schema.js";
import { isSensitivePath, redactAndTruncate } from "./redactor.js";

export const GIT_TIMEOUT_MS = 5000;
export const DIFF_PER_FILE_CHARS = 4 * 1024;
export const DIFF_TOTAL_CHARS = 24 * 1024;
export const DIFF_MAX_FILES = 10;

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run a binary with a hard timeout. Never throws. */
export function run(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number = GIT_TIMEOUT_MS,
  maxBuffer: number = 16 * 1024 * 1024,
): RunResult {
  const r = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer,
    windowsHide: true,
    // Read-only commands must not take index.lock and race a user's own git.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    ok: !r.error && r.status === 0,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    timedOut,
  };
}

export function runGit(cwd: string, args: string[], timeoutMs?: number, maxBuffer?: number): RunResult {
  return run("git", args, cwd, timeoutMs, maxBuffer);
}

/** Worktree root for `cwd`, or null if not a git repo / git unavailable / timed out. */
export function getRepoRoot(cwd: string): string | null {
  const r = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  const out = r.stdout.trim();
  return r.ok && out ? out : null;
}

/** HEAD SHA, or null on an unborn branch or failure. */
export function getHeadSha(root: string): string | null {
  const r = runGit(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  const out = r.stdout.trim();
  return r.ok && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
}

/** Current branch name (works on an unborn branch), or null if detached or on failure. */
export function getBranch(root: string): string | null {
  const r = runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const out = r.stdout.trim();
  return r.ok && out ? out : null;
}

// ---- status -------------------------------------------------------------

export interface StatusEntry {
  x: string; // index status
  y: string; // worktree status
  path: string; // repo-relative, forward slashes (new path for renames)
  origPath: string | null;
}

/** Parse `git status --porcelain=v1 -z` output. Renames/copies carry a second NUL-terminated path. */
export function parseStatusZ(out: string): StatusEntry[] {
  const tokens = out.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.length < 4) continue;
    const x = t[0]!;
    const y = t[1]!;
    const path = t.slice(3);
    let origPath: string | null = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") origPath = tokens[++i] ?? null;
    entries.push({ x, y, path, origPath });
  }
  return entries;
}

/** Status entries, or null if git failed. Lists untracked files individually. */
export function getStatus(root: string): StatusEntry[] | null {
  const r = runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  return r.ok ? parseStatusZ(r.stdout) : null;
}

type Change = TaggedFileChange["change"];

function codeToChange(c: string): Change {
  switch (c) {
    case "A":
    case "C":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    default:
      return "modified"; // M, T, U
  }
}

/** Expand status entries into tagged changes (a file with both staged and unstaged edits yields two). */
export function entriesToChanges(entries: StatusEntry[]): TaggedFileChange[] {
  const out: TaggedFileChange[] = [];
  const add = (path: string, change: Change, staged: boolean) =>
    out.push({ path, change, staged, source: "git_verified" });

  for (const { x, y, path } of entries) {
    if (x === "!" && y === "!") continue; // ignored
    if (x === "?" && y === "?") {
      add(path, "untracked", false);
      continue;
    }
    const unmerged = x === "U" || y === "U" || (x === "D" && y === "D") || (x === "A" && y === "A");
    if (unmerged) {
      add(path, "modified", false);
      continue;
    }
    if (x !== " ") add(path, codeToChange(x), true);
    if (y !== " ") add(path, codeToChange(y), false);
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : Number(b.staged) - Number(a.staged)));
  return out;
}

// ---- diffs --------------------------------------------------------------

export interface DiffLimits {
  perFileChars?: number;
  totalChars?: number;
  maxFiles?: number;
}

/**
 * Redacted, size-capped diff snippets (Layer 2). Sensitive files (.env*, *.pem, ...)
 * are listed in the summary but their diff body is never captured. Untracked files have no diff.
 */
export function getDiffSnippets(root: string, changes: TaggedFileChange[], limits: DiffLimits = {}): DiffSnippet[] {
  const perFile = limits.perFileChars ?? DIFF_PER_FILE_CHARS;
  const total = limits.totalChars ?? DIFF_TOTAL_CHARS;
  const maxFiles = limits.maxFiles ?? DIFF_MAX_FILES;

  const snippets: DiffSnippet[] = [];
  let used = 0;
  const seen = new Set<string>();

  for (const c of changes) {
    if (snippets.length >= maxFiles || used >= total) break;
    if (c.change === "untracked" || isSensitivePath(c.path)) continue;
    const key = `${c.staged ? "s" : "w"}:${c.path}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
    if (c.staged) args.push("--cached");
    args.push("--", c.path);
    const r = runGit(root, args);
    if (!r.ok || !r.stdout) continue;

    // Redact first, then truncate (CRLF normalised so limits are platform independent).
    const budget = Math.min(perFile, total - used);
    const t = redactAndTruncate(r.stdout.replace(/\r\n/g, "\n"), budget, "start");
    used += t.text.length;
    snippets.push({ path: c.path, staged: c.staged, patch: t.text, truncated: t.truncated, source: "git_verified" });
  }
  return snippets;
}
