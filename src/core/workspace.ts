// Workspace identity, fingerprint and staleness. See SPEC 5.2.

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { Freshness, TaggedFileChange, WorkspaceIdentity } from "./schema.js";
import { entriesToChanges, getBranch, getHeadSha, getRepoRoot, getStatus, type StatusEntry } from "./git.js";

export const LARGE_FILE_BYTES = 1024 * 1024;
// Beyond this many dirty files, hash size+mtime instead of contents so a hook stays fast.
export const MAX_CONTENT_HASHED_FILES = 500;
const CTX_PREFIX = ".ctx/";

export interface WorkspaceSnapshot {
  identity: WorkspaceIdentity;
  changes: TaggedFileChange[];
  repoRoot: string; // canonical
}

/** realpath (resolves symlinks and 8.3 names); win32: forward slashes + lowercase drive letter. */
export function canonicalizePath(p: string): string {
  let real: string;
  try {
    real = fs.realpathSync.native(p);
  } catch {
    real = path.resolve(p);
  }
  if (process.platform === "win32") {
    real = real.replace(/\\/g, "/");
    if (/^[A-Za-z]:/.test(real)) real = real[0]!.toLowerCase() + real.slice(1);
  }
  return real;
}

const normForCompare = (p: string): string => {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
};

/** Path equality that ignores slash style, trailing slash and (on win32) case. */
export function samePath(a: string, b: string): boolean {
  return normForCompare(a) === normForCompare(b);
}

/** True if `child` equals `parent` or lives inside it. */
export function isInsidePath(child: string, parent: string): boolean {
  const c = normForCompare(child);
  const p = normForCompare(parent);
  return c === p || c.startsWith(p + "/");
}

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** Content hash; large files hash size+mtime; missing files hash to a fixed marker. */
function hashFile(abs: string, byContents: boolean): string {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return sha256(`link:${fs.readlinkSync(abs)}`);
    if (!st.isFile()) return sha256("not-a-file");
    if (!byContents || st.size > LARGE_FILE_BYTES) return sha256(`stat:${st.size}:${Math.floor(st.mtimeMs)}`);
    return sha256(fs.readFileSync(abs));
  } catch {
    return sha256("missing");
  }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Dirty {
  code: string;
  path: string;
  hash: string;
}

function fingerprint(root: string, branch: string | null, head: string | null, dirty: Dirty[]): string {
  const sorted = [...dirty].sort((a, b) => cmp(a.path, b.path) || cmp(a.code, b.code));
  const parts = [root, branch ?? "", head ?? "", ...sorted.flatMap((d) => [d.code, d.path, d.hash])];
  return sha256(parts.join("\0"));
}

function toHashMap(dirty: Dirty[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const d of [...dirty].sort((a, b) => cmp(a.path, b.path))) m[d.path] = `${d.code}:${d.hash}`;
  return m;
}

function hashDirty(root: string, entries: StatusEntry[]): Dirty[] {
  return entries
    .filter((e) => !(e.x === "!" && e.y === "!"))
    .map((e, i) => ({
      code: e.x + e.y,
      path: e.path,
      hash: hashFile(path.join(root, e.path), i < MAX_CONTENT_HASHED_FILES),
    }));
}

export interface InspectOptions {
  /** Non-git only: files named in the transcript's Edit/Write history (absolute or relative to cwd). */
  transcriptPaths?: string[];
}

/** Build identity + change list for `cwd`. Never throws; any git failure yields confidence "partial". */
export function inspectWorkspace(cwd: string, opts: InspectOptions = {}): WorkspaceSnapshot {
  const gitRoot = getRepoRoot(cwd);
  if (gitRoot === null) return inspectNonGit(cwd, opts);

  const root = canonicalizePath(gitRoot);
  const branch = getBranch(gitRoot);
  const head = getHeadSha(gitRoot);
  const status = getStatus(gitRoot);

  if (status === null) {
    // Git answered rev-parse but status failed or timed out: report what we know as partial.
    return {
      repoRoot: root,
      changes: [],
      identity: {
        canonicalRepoPath: root,
        isGitRepo: true,
        branch,
        baseCommitSha: head,
        workspaceFingerprint: fingerprint(root, branch, head, []),
        dirtyFileHashes: {},
        confidence: "partial",
      },
    };
  }

  const entries = status.filter((e) => !e.path.startsWith(CTX_PREFIX));
  const dirty = hashDirty(gitRoot, entries);
  return {
    repoRoot: root,
    changes: entriesToChanges(entries),
    identity: {
      canonicalRepoPath: root,
      isGitRepo: true,
      branch,
      baseCommitSha: head,
      workspaceFingerprint: fingerprint(root, branch, head, dirty),
      dirtyFileHashes: toHashMap(dirty),
      confidence: "verified",
    },
  };
}

function inspectNonGit(cwd: string, opts: InspectOptions): WorkspaceSnapshot {
  const root = canonicalizePath(cwd);
  const rels = new Set<string>();
  for (const p of opts.transcriptPaths ?? []) {
    const rel = path.relative(cwd, path.resolve(cwd, p)).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.startsWith(CTX_PREFIX)) rels.add(rel);
  }
  const dirty: Dirty[] = [...rels].map((rel) => ({ code: "  ", path: rel, hash: hashFile(path.join(cwd, rel), true) }));
  const changes: TaggedFileChange[] = [...rels].sort(cmp).map((rel) => ({
    path: rel,
    change: "modified",
    staged: false,
    source: "transcript_inferred",
  }));
  return {
    repoRoot: root,
    changes,
    identity: {
      canonicalRepoPath: root,
      isGitRepo: false,
      branch: null,
      baseCommitSha: null,
      workspaceFingerprint: fingerprint(root, null, null, dirty),
      dirtyFileHashes: toHashMap(dirty),
      confidence: "partial",
    },
  };
}

/**
 * Compare a saved identity with the current one. Advisory only, never blocks resume.
 * Order: path, partial, branch, HEAD, then file-level drift.
 */
export function computeFreshness(saved: WorkspaceIdentity, current: WorkspaceIdentity): Freshness {
  if (!samePath(saved.canonicalRepoPath, current.canonicalRepoPath)) return { kind: "diverged", reason: "path" };
  if (saved.confidence === "partial" || current.confidence === "partial") return { kind: "unknown" };
  if (saved.branch !== current.branch) return { kind: "diverged", reason: "branch" };
  if (saved.baseCommitSha !== current.baseCommitSha) return { kind: "diverged", reason: "head" };
  if (saved.workspaceFingerprint === current.workspaceFingerprint) return { kind: "fresh" };

  const a = saved.dirtyFileHashes;
  const b = current.dirtyFileHashes;
  const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((p) => a[p] !== b[p]).sort(cmp);
  return { kind: "drifted", changedPaths: changed };
}

/** Re-inspect `cwd` and compare against a saved identity. Shared by status, inject and MCP. */
export function checkFreshness(cwd: string, saved: WorkspaceIdentity): Freshness {
  const current = inspectWorkspace(cwd, { transcriptPaths: Object.keys(saved.dirtyFileHashes) }).identity;
  return computeFreshness(saved, current);
}

/**
 * Directory that owns `.ctx/`: the git worktree root when `cwd` is inside a repo (so a hook fired from a
 * subdirectory still reads and writes the one state file), otherwise `cwd` itself.
 */
export function resolveStoreRoot(cwd: string): string {
  return getRepoRoot(cwd) ?? cwd;
}
