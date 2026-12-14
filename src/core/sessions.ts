// Discover on-disk Claude Code sessions for `rescue` (SPEC 5.6).
// Sessions are matched to a repo by the `cwd` recorded INSIDE each file, never by directory
// name (the encoded folder name is lossy), so another project's session is never picked up.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isInsidePath } from "./workspace.js";
import { parseCodexRollout } from "./codex.js";
import { parseTranscript } from "./transcript.js";

export interface SessionInfo {
  id: string; // file basename without .jsonl
  file: string;
  mtimeMs: number;
  size: number;
  cwd: string | null;
}

export interface SessionSummary extends SessionInfo {
  goal: string | null;
}

/** `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. */
export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
}

const PEEK_BYTES = 64 * 1024;

/** First `cwd` recorded in the head of a transcript, or null. */
export function peekCwd(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(PEEK_BYTES);
    const n = fs.readSync(fd, buf, 0, PEEK_BYTES, 0);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      try {
        const o = JSON.parse(line) as { cwd?: unknown };
        if (typeof o.cwd === "string") return o.cwd;
      } catch { /* partial or non-JSON line */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function allSessionFiles(projectsDir: string): Array<{ file: string; mtimeMs: number; size: number }> {
  const out: Array<{ file: string; mtimeMs: number; size: number }> = [];
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(projectsDir, d.name);
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue; // top level only: subagent files live deeper
      const file = path.join(dir, name);
      try {
        const st = fs.statSync(file);
        if (st.isFile()) out.push({ file, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* vanished */ }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export interface ListOptions {
  projectsDir?: string;
  limit?: number; // max sessions returned (default 10)
  scanLimit?: number; // max files inspected, newest first (default 300)
}

/** Sessions whose recorded cwd is `repoPath` or inside it, newest first. */
export function listClaudeSessions(repoPath: string, opts: ListOptions = {}): SessionInfo[] {
  const files = allSessionFiles(opts.projectsDir ?? claudeProjectsDir()).slice(0, opts.scanLimit ?? 300);
  const out: SessionInfo[] = [];
  for (const f of files) {
    const cwd = peekCwd(f.file);
    if (cwd === null || !isInsidePath(cwd, repoPath)) continue;
    out.push({ id: path.basename(f.file, ".jsonl"), cwd, ...f });
    if (out.length >= (opts.limit ?? 10)) break;
  }
  return out;
}

/** Locate `<id>.jsonl` anywhere under the projects dir (an explicit id skips the cwd filter). */
export function findSessionById(id: string, projectsDir: string = claudeProjectsDir()): SessionInfo | null {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null; // no path separators
  const f = allSessionFiles(projectsDir).find((x) => path.basename(x.file, ".jsonl") === id);
  return f ? { id, cwd: peekCwd(f.file), ...f } : null;
}

/** Attach a short goal preview to each session (parses at most a 1 MB window per file). */
export async function summarizeSessions(
  list: SessionInfo[],
  agent: "claude-code" | "codex" = "claude-code",
): Promise<SessionSummary[]> {
  const parse = agent === "codex" ? parseCodexRollout : parseTranscript;
  const out: SessionSummary[] = [];
  for (const s of list) {
    const p = await parse(s.file, { maxBytes: 1024 * 1024, headBytes: 256 * 1024 });
    out.push({ ...s, goal: p.goal });
  }
  return out;
}
