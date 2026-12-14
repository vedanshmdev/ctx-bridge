// Persistence for .ctx/state.json and .ctx/HANDOFF.md. See SPEC 5.4.
// Zero infrastructure: lock file + tmp file + rename. Never writes state.json directly.

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { HandoffState } from "./schema.js";
import { renderHandoffFile, parseFooterHash } from "./render.js";

export const CTX_DIR = ".ctx";
const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_BACKOFF_MS = [20, 40, 60, 80, 100]; // 5 retries after the first attempt

export type RenameFn = (from: string, to: string) => void;

export interface StoreOptions {
  lockTimeoutMs?: number; // how long to wait for a held lock (default 5000)
  staleLockMs?: number; // a lock older than this is broken (default 10000)
  rename?: RenameFn; // injectable for tests
}

export interface CtxPaths {
  dir: string;
  state: string;
  handoff: string;
  lock: string;
}

export function ctxPaths(cwd: string): CtxPaths {
  const dir = path.join(cwd, CTX_DIR);
  return {
    dir,
    state: path.join(dir, "state.json"),
    handoff: path.join(dir, "HANDOFF.md"),
    lock: path.join(dir, ".lock"),
  };
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/** renameSync with retry on EPERM/EBUSY/EACCES (antivirus/indexers on win32). */
export function renameWithRetry(from: string, to: string, rename: RenameFn = fs.renameSync): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      const code = errCode(e);
      if (!code || !RETRYABLE.has(code) || attempt >= RENAME_BACKOFF_MS.length) throw e;
      sleepSync(RENAME_BACKOFF_MS[attempt]!);
    }
  }
}

/** Write `<file>.tmp`, fsync, rename over `file`. On failure the target is untouched. */
export function atomicWriteFile(file: string, content: string, opts: StoreOptions = {}): void {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    renameWithRetry(tmp, file, opts.rename);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
}

function lockAgeMs(lockPath: string): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { ts?: unknown };
    if (typeof parsed.ts === "number") return Date.now() - parsed.ts;
  } catch { /* fall through to mtime */ }
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return 0;
  }
}

function breakStaleLock(lockPath: string): void {
  // Rename first: only one contender wins the rename, the rest get ENOENT.
  const aside = `${lockPath}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.renameSync(lockPath, aside);
    fs.unlinkSync(aside);
  } catch { /* someone else broke it or released it */ }
}

/** Run fn while holding .ctx/.lock (created with O_EXCL). Stale after 10 s. */
export function withLock<T>(cwd: string, fn: () => T, opts: StoreOptions = {}): T {
  const { dir, lock } = ctxPaths(cwd);
  const timeout = opts.lockTimeoutMs ?? 5000;
  const stale = opts.staleLockMs ?? 10_000;
  fs.mkdirSync(dir, { recursive: true });

  const started = Date.now();
  let fd: number;
  for (;;) {
    let busy: string;
    try {
      fd = fs.openSync(lock, "wx");
      break;
    } catch (e) {
      const code = errCode(e);
      // win32: while another process's unlink is still pending (or its handle open), creating the
      // lock fails with EPERM/EACCES/EBUSY instead of EEXIST. That is "busy", not a real error.
      if (code !== "EEXIST" && !(code && RETRYABLE.has(code))) throw e;
      busy = code;
      if (code === "EEXIST" && lockAgeMs(lock) > stale) {
        breakStaleLock(lock);
        continue;
      }
    }
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${lock} (${busy})`);
    sleepSync(10 + Math.floor(Math.random() * 20));
  }

  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    fs.closeSync(fd);
    return fn();
  } finally {
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
  }
}

function isHandoffState(v: unknown): v is HandoffState {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.workspace === "object" && o.workspace !== null &&
    typeof o.capture === "object" && o.capture !== null &&
    typeof o.summary === "object" && o.summary !== null &&
    typeof o.evidence === "object" && o.evidence !== null
  );
}

export interface ReadResult {
  state: HandoffState | null;
  corruptPath: string | null; // set when an unreadable state.json was moved aside
}

/** Read state.json. Unless `quarantine: false`, corrupt files are renamed to state.json.corrupt-<ts>; never throws on bad data. */
export function readState(cwd: string, opts: { quarantine?: boolean } = {}): ReadResult {
  const { state: file } = ctxPaths(cwd);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (errCode(e) === "ENOENT") return { state: null, corruptPath: null };
    throw e;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isHandoffState(parsed)) return { state: parsed, corruptPath: null };
  } catch { /* corrupt, handled below */ }

  if (opts.quarantine === false) return { state: null, corruptPath: null }; // read-only caller: leave it alone

  const corrupt = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    fs.renameSync(file, corrupt);
    return { state: null, corruptPath: corrupt };
  } catch {
    return { state: null, corruptPath: null };
  }
}

function writeFiles(cwd: string, state: HandoffState, opts: StoreOptions): { stateHash: string } {
  const p = ctxPaths(cwd);
  const json = JSON.stringify(state, null, 2) + "\n";
  const stateHash = hashContent(json);
  atomicWriteFile(p.state, json, opts);
  atomicWriteFile(p.handoff, renderHandoffFile(state, stateHash), opts);
  return { stateHash };
}

/** Write state.json then HANDOFF.md (hash footer), both atomically, under the lock. */
export function writeState(cwd: string, state: HandoffState, opts: StoreOptions = {}): { stateHash: string } {
  return withLock(cwd, () => writeFiles(cwd, state, opts), opts);
}

/**
 * Read-modify-write under ONE lock hold, so concurrent captures cannot both derive
 * the same captureSeq from the same prior state. `fn` must be synchronous and fast.
 */
export function updateState(
  cwd: string,
  fn: (existing: HandoffState | null) => HandoffState,
  opts: StoreOptions = {},
): HandoffState {
  return withLock(cwd, () => {
    const next = fn(readState(cwd).state);
    writeFiles(cwd, next, opts);
    return next;
  }, opts);
}

/** True if HANDOFF.md exists and its footer matches the current state.json. */
export function handoffInSync(cwd: string): boolean {
  const p = ctxPaths(cwd);
  try {
    const hash = hashContent(fs.readFileSync(p.state, "utf8"));
    return parseFooterHash(fs.readFileSync(p.handoff, "utf8")) === hash.slice(0, 16);
  } catch {
    return false;
  }
}

/** Rebuild HANDOFF.md from state.json if it is missing or mismatched. Returns true if rewritten. */
export function regenerateHandoffIfStale(cwd: string, opts: StoreOptions = {}): boolean {
  if (handoffInSync(cwd)) return false;
  const { state } = readState(cwd);
  if (!state) return false;
  const p = ctxPaths(cwd);
  withLock(cwd, () => {
    const json = fs.readFileSync(p.state, "utf8");
    atomicWriteFile(p.handoff, renderHandoffFile(state, hashContent(json)), opts);
  }, opts);
  return true;
}

/** Delete state.json and HANDOFF.md. Returns true if anything was removed. */
export function clearState(cwd: string, opts: StoreOptions = {}): boolean {
  const p = ctxPaths(cwd);
  if (!fs.existsSync(p.dir)) return false;
  return withLock(cwd, () => {
    let removed = false;
    for (const f of [p.state, p.handoff]) {
      try { fs.unlinkSync(f); removed = true; } catch (e) { if (errCode(e) !== "ENOENT") throw e; }
    }
    return removed;
  }, opts);
}
