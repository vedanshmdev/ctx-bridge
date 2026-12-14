// Codex CLI rollout (.jsonl) parser and session discovery, for `rescue --agent codex` and for
// captures made while Codex is the active agent.
//
// FORMAT CAVEAT (SPEC risk 12): this was written from third-party schema documentation and from
// knowledge of the Codex CLI, NOT verified against a live Codex install, and the format drifts
// between versions. The parser is therefore deliberately tolerant: it reads only fields it can
// identify, accepts several spellings for the same thing, and skips whatever it does not
// recognise. It never throws.
//
// Rollout shape: one JSON object per line, `{timestamp, type, payload}`.
//   session_meta   payload {id, cwd, git, ...}                         (first line)
//   turn_context   payload {cwd, ...}
//   response_item  payload.type = message | function_call | function_call_output |
//                  custom_tool_call | custom_tool_call_output | local_shell_call | reasoning
//   event_msg      payload.type = user_message | agent_message | exec_command_end |
//                  patch_apply_end | token_count | ...
// Injected context (<environment_context>, AGENTS.md text) arrives as ordinary user messages and
// must never be mistaken for the user's goal.
//
// Everything returned is already redacted and size-capped.

import * as fs from "node:fs";
import * as path from "node:path";
import { codexHome } from "../config/codex.js";
import { redactAndTruncate } from "./redactor.js";
import type { SessionInfo } from "./sessions.js";
import {
  ASSISTANT_NOTE_MAX_CHARS,
  DEFAULT_HEAD_BYTES,
  DEFAULT_MAX_BYTES,
  GOAL_MAX_CHARS,
  TEST_OUTPUT_MAX_CHARS,
  extractUserText,
  forEachLine,
  isFailingResult,
  looksLikeTestCommand,
  type ParseOptions,
  type ParsedTranscript,
  type TranscriptFailingTest,
} from "./transcript.js";
import { isInsidePath } from "./workspace.js";

const COMMAND_MAX_CHARS = 500;
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : null);
const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ---- small extraction helpers ------------------------------------------

/** Text of a message `content` (string, or blocks of input_text / output_text / text). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    const r = asRec(b);
    const t = r ? asStr(r.text) : null;
    if (t) parts.push(t);
  }
  return parts.join("\n");
}

const INJECTED_PREFIXES = ["<environment_context", "<user_instructions", "# AGENTS.md instructions", "<user_action", "<turn_aborted", "<ide_", "<permissions"];
const IDE_REQUEST_MARKER = /##\s*My request for Codex:\s*/i;

/** The human-typed part of a user message, or null for injected context. */
function userPromptText(raw: string): string | null {
  let text = raw;
  const m = IDE_REQUEST_MARKER.exec(text);
  if (m) text = text.slice(m.index + m[0].length); // IDE extension prepends "# Context from my IDE setup"
  const head = text.trimStart();
  if (INJECTED_PREFIXES.some((p) => head.startsWith(p))) return null;
  return extractUserText(text);
}

/** Printable command from a string or an argv array (unwraps `bash -lc "<script>"`). */
function commandText(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string")) return null;
  const argv = v as string[];
  const flag = argv[1];
  if (argv.length >= 3 && flag !== undefined && /^-(?:l?c|command)$/i.test(flag)) return (argv[argv.length - 1] ?? "").trim() || null;
  return argv.join(" ");
}

function parseArgs(v: unknown): Rec {
  const r = asRec(v);
  if (r) return r;
  if (typeof v === "string") {
    try {
      return asRec(JSON.parse(v)) ?? {};
    } catch {
      return { raw: v.replace(/\\n/g, "\n") }; // unparsable: keep the text so patch markers can still be found
    }
  }
  return {};
}

function stringLeaves(v: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length >= 50 || depth > 4) return out;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringLeaves(x, out, depth + 1);
  else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) stringLeaves(x, out, depth + 1);
  return out;
}

const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)[ \t\r]*$/gm;
const PATCH_MOVE = /^\*\*\* Move to:[ \t]*(.+?)[ \t\r]*$/gm;

/** File paths named by `*** Add/Update/Delete File:` and `*** Move to:` markers of an apply_patch body. */
export function extractPatchPaths(text: string): string[] {
  const out: string[] = [];
  for (const re of [PATCH_FILE, PATCH_MOVE]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) if (m[1]) out.push(m[1]);
  }
  return out;
}

function exitCodeFromText(t: string): number | null {
  const m = /^Exit code:\s*(-?\d+)/im.exec(t) ?? /Process exited with code\s+(-?\d+)/i.exec(t);
  return m?.[1] !== undefined ? Number(m[1]) : null;
}

/** Normalise a tool-call output (string, JSON-wrapped string, or object) into text + exit code. */
function unwrapOutput(raw: unknown): { text: string; exit: number | null } {
  let text = "";
  let exit: number | null = null;
  const apply = (r: Rec): void => {
    const body = asStr(r.output) ?? asStr(r.content) ?? asStr(r.text);
    if (body !== null) text = body;
    const meta = asRec(r.metadata);
    exit = asNum(meta?.exit_code) ?? asNum(r.exit_code) ?? exit;
    if (exit === null && r.success === false) exit = 1;
  };
  const rec = asRec(raw);
  if (rec) apply(rec);
  else if (typeof raw === "string") {
    text = raw;
    if (raw.trimStart().startsWith("{")) {
      try {
        const inner = asRec(JSON.parse(raw));
        if (inner) apply(inner);
      } catch { /* plain text that merely starts with a brace */ }
    }
  }
  return { text, exit: exit ?? exitCodeFromText(text) };
}

// ---- collector ----------------------------------------------------------

class CodexCollector {
  sessionId: string | null = null;
  cwd: string | null = null;
  goalEvent: string | null = null; // from event_msg.user_message (preferred)
  goalResponse: string | null = null; // fallback: first real response_item user message
  lastAssistant: string | null = null;
  lines = 0;
  malformed = 0;
  oversized = 0;
  private edits: Array<{ callId: string | null; path: string; failed: boolean }> = [];
  private pendingTests = new Map<string, string>();
  private knownCalls = new Set<string>();
  private failing: TranscriptFailingTest | null = null;

  constructor(private readonly mode: { goalOnly: boolean; wantGoal: boolean }) {}

  feed(raw: string, quietMalformed = false): void {
    let line = raw;
    if (this.lines === 0 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    if (!line.trim()) return;
    this.lines++;
    if (line.length > MAX_LINE_CHARS) { this.oversized++; return; }

    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      if (!quietMalformed) this.malformed++; // truncated tail / partial write
      return;
    }
    const e = asRec(obj);
    if (!e) return;

    const type = asStr(e.type);
    if (type === null) {
      // Oldest rollouts began with a bare `{id, timestamp, instructions}` header.
      if (typeof e.id === "string") this.sessionId ??= e.id;
      return;
    }
    const payload = asRec(e.payload);
    if (!payload) return;

    switch (type) {
      case "session_meta": {
        const meta = asRec(payload.meta) ?? payload;
        this.sessionId ??= asStr(meta.id);
        this.cwd ??= asStr(meta.cwd);
        break;
      }
      case "turn_context":
        this.cwd ??= asStr(payload.cwd);
        break;
      case "event_msg":
        this.onEvent(payload);
        break;
      case "response_item":
        this.onItem(payload);
        break;
      default:
        break;
    }
  }

  private offerGoal(slot: "goalEvent" | "goalResponse", raw: string | null): void {
    if (!this.mode.wantGoal || this[slot] !== null || raw === null) return;
    const text = userPromptText(raw);
    if (text) this[slot] = redactAndTruncate(text, GOAL_MAX_CHARS, "start").text;
  }

  private onEvent(p: Rec): void {
    switch (asStr(p.type)) {
      case "user_message":
        this.offerGoal("goalEvent", asStr(p.message));
        break;
      case "agent_message": {
        if (this.mode.goalOnly) break;
        const t = asStr(p.message)?.trim();
        if (t) this.lastAssistant = t;
        break;
      }
      case "exec_command_end": {
        if (this.mode.goalOnly) break;
        const callId = asStr(p.call_id);
        const cmd = commandText(p.command);
        const output = asStr(p.aggregated_output) ?? [asStr(p.stdout), asStr(p.stderr)].filter(Boolean).join("\n");
        const exit = asNum(p.exit_code);
        if (callId !== null && this.pendingTests.has(callId)) this.resolveTest(callId, exit, output);
        else if ((callId === null || !this.knownCalls.has(callId)) && cmd !== null && looksLikeTestCommand(cmd)) {
          // The matching function_call was not seen (e.g. a windowed tail): judge this result directly.
          this.recordTest(cmd, exit, output);
        }
        break;
      }
      case "patch_apply_end": {
        if (this.mode.goalOnly) break;
        const callId = asStr(p.call_id);
        if (p.success === false) {
          if (callId !== null) for (const ed of this.edits) if (ed.callId === callId) ed.failed = true;
          break;
        }
        const changes = asRec(p.changes);
        if (!changes) break;
        for (const [file, change] of Object.entries(changes)) {
          this.edits.push({ callId, path: file, failed: false });
          const moved = asStr(asRec(change)?.move_path);
          if (moved) this.edits.push({ callId, path: moved, failed: false });
        }
        break;
      }
      default:
        break;
    }
  }

  private onItem(p: Rec): void {
    switch (asStr(p.type)) {
      case "message": {
        const role = asStr(p.role);
        const text = contentText(p.content);
        if (role === "user") this.offerGoal("goalResponse", text);
        else if (role === "assistant" && !this.mode.goalOnly && text.trim()) this.lastAssistant = text.trim();
        break;
      }
      case "function_call":
        if (!this.mode.goalOnly) this.onToolCall(parseArgs(p.arguments), asStr(p.call_id) ?? asStr(p.id));
        break;
      case "custom_tool_call":
        if (!this.mode.goalOnly) this.onToolCall({ input: asStr(p.input) ?? "" }, asStr(p.call_id) ?? asStr(p.id));
        break;
      case "local_shell_call": {
        if (this.mode.goalOnly) break;
        const action = asRec(p.action);
        this.onToolCall({ command: action?.command }, asStr(p.call_id) ?? asStr(p.id));
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output":
        if (!this.mode.goalOnly) this.onToolOutput(asStr(p.call_id), p.output);
        break;
      default:
        break;
    }
  }

  private onToolCall(args: Rec, callId: string | null): void {
    if (callId) this.knownCalls.add(callId);
    // apply_patch arrives either as its own tool (body in `input`) or inside a shell command
    // (heredoc); in both cases the markers sit in a string leaf of the arguments.
    for (const s of stringLeaves(args)) {
      if (!s.includes("*** ")) continue;
      for (const file of extractPatchPaths(s)) this.edits.push({ callId, path: file, failed: false });
    }
    const cmd = commandText(args.command) ?? asStr(args.cmd);
    if (cmd && callId && looksLikeTestCommand(cmd)) this.pendingTests.set(callId, cmd);
  }

  private onToolOutput(callId: string | null, raw: unknown): void {
    if (!callId) return;
    const { text, exit } = unwrapOutput(raw);
    const patchRejected = (exit !== null && exit !== 0) || /^apply_patch verification failed/m.test(text);
    if (patchRejected) for (const ed of this.edits) if (ed.callId === callId) ed.failed = true; // a rejected edit changed nothing
    this.resolveTest(callId, exit, text);
  }

  private resolveTest(callId: string, exit: number | null, output: string): void {
    const cmd = this.pendingTests.get(callId);
    if (cmd === undefined) return;
    this.pendingTests.delete(callId);
    this.recordTest(cmd, exit, output);
  }

  private recordTest(cmd: string, exit: number | null, output: string): void {
    const clean = output.replace(ANSI, "");
    const failed = exit !== null && exit !== 0 ? true : isFailingResult(clean, false);
    this.failing = failed
      ? {
          command: redactAndTruncate(cmd, COMMAND_MAX_CHARS, "start").text,
          output: redactAndTruncate(clean, TEST_OUTPUT_MAX_CHARS, "end").text,
        }
      : null; // the latest run passed: nothing is failing any more
  }

  /** `cwdFallback`: the session cwd from the head slice, when this (tail) collector never saw session_meta. */
  result(windowed: boolean, error: string | null, cwdFallback: string | null = null): ParsedTranscript {
    const base = this.cwd ?? cwdFallback;
    const seen = new Set<string>();
    const editedPaths: string[] = [];
    for (const ed of this.edits) {
      if (ed.failed) continue;
      const p = path.isAbsolute(ed.path) || base === null ? ed.path : path.join(base, ed.path);
      if (seen.has(p)) continue;
      seen.add(p);
      editedPaths.push(p);
    }
    return {
      sessionId: this.sessionId,
      cwd: this.cwd,
      goal: this.goalEvent ?? this.goalResponse,
      editedPaths,
      failingTest: this.failing,
      lastAssistantText:
        this.lastAssistant === null ? null : redactAndTruncate(this.lastAssistant, ASSISTANT_NOTE_MAX_CHARS, "end").text,
      stats: { lines: this.lines, malformed: this.malformed, oversized: this.oversized, windowed, error },
    };
  }
}

export const COMPRESSED_ROLLOUT_ERROR = "zstd-compressed Codex rollouts (.jsonl.zst) are not supported";

/**
 * Parse a Codex rollout into the same shape as a Claude transcript. Malformed lines are skipped
 * and counted; huge files are windowed (head for the goal, tail for everything else). Never throws.
 */
export async function parseCodexRollout(file: string, opts: ParseOptions = {}): Promise<ParsedTranscript> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const headBytes = Math.min(opts.headBytes ?? DEFAULT_HEAD_BYTES, maxBytes);
  try {
    if (file.toLowerCase().endsWith(".zst")) {
      return new CodexCollector({ goalOnly: false, wantGoal: true }).result(false, COMPRESSED_ROLLOUT_ERROR);
    }
    const size = fs.statSync(file).size;
    if (size <= maxBytes) {
      const c = new CodexCollector({ goalOnly: false, wantGoal: true });
      await forEachLine(file, {}, false, (l) => c.feed(l));
      return c.result(false, null);
    }

    const head = new CodexCollector({ goalOnly: true, wantGoal: true });
    await forEachLine(file, { start: 0, end: headBytes - 1 }, false, (l) => head.feed(l, true));

    const tail = new CodexCollector({ goalOnly: false, wantGoal: false });
    await forEachLine(file, { start: size - (maxBytes - headBytes) }, true, (l) => tail.feed(l));

    const r = tail.result(true, null, head.cwd);
    return { ...r, goal: head.goalEvent ?? head.goalResponse, sessionId: head.sessionId ?? r.sessionId, cwd: head.cwd ?? r.cwd };
  } catch (e) {
    return new CodexCollector({ goalOnly: false, wantGoal: true }).result(false, e instanceof Error ? e.message : String(e));
  }
}

// ---- session discovery --------------------------------------------------

/** `$CODEX_HOME/sessions` or `~/.codex/sessions`. */
export function codexSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexHome(env), "sessions");
}

const ROLLOUT_NAME = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/i;
const PEEK_BYTES = 256 * 1024; // session_meta carries the full base instructions, so the first line can be large

/** Session `cwd` from the head of a rollout (tolerates a first line that exceeds the peek window). */
export function peekCodexCwd(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(PEEK_BYTES);
    const n = fs.readSync(fd, buf, 0, PEEK_BYTES, 0);
    const head = buf.toString("utf8", 0, n);
    for (const line of head.split("\n")) {
      try {
        const e = asRec(JSON.parse(line));
        const payload = asRec(e?.payload);
        const meta = asRec(payload?.meta) ?? payload;
        const cwd = asStr(meta?.cwd) ?? asStr(e?.cwd);
        if (cwd) return cwd;
      } catch { /* partial line or non-JSON */ }
    }
    const m = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head); // first line was cut off: pull the field out directly
    if (m?.[1]) {
      try { return asStr(JSON.parse(m[1])); } catch { /* ignore */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

interface RolloutFile { file: string; mtimeMs: number; size: number }

function walkRollouts(dir: string, includeCompressed: boolean, depth = 0, out: RolloutFile[] = []): RolloutFile[] {
  if (depth > 5) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of entries) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      walkRollouts(full, includeCompressed, depth + 1, out);
    } else if (d.isFile() && d.name.startsWith("rollout-")) {
      const compressed = d.name.toLowerCase().endsWith(".zst");
      if (!(d.name.endsWith(".jsonl") || (includeCompressed && compressed))) continue;
      try {
        const st = fs.statSync(full);
        out.push({ file: full, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* vanished */ }
    }
  }
  return out;
}

function rolloutId(file: string): string {
  const name = path.basename(file);
  return ROLLOUT_NAME.exec(name)?.[1] ?? name.replace(/\.jsonl(\.zst)?$/i, "");
}

export interface CodexListOptions {
  sessionsDir?: string;
  limit?: number; // max sessions returned (default 10)
  scanLimit?: number; // max files inspected, newest first (default 300)
}

/** Codex sessions whose recorded cwd is `repoPath` or inside it, newest first. Compressed rollouts are skipped. */
export function listCodexSessions(repoPath: string, opts: CodexListOptions = {}): SessionInfo[] {
  const files = walkRollouts(opts.sessionsDir ?? codexSessionsDir(), false)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, opts.scanLimit ?? 300);
  const out: SessionInfo[] = [];
  for (const f of files) {
    const cwd = peekCodexCwd(f.file);
    if (cwd === null || !isInsidePath(cwd, repoPath)) continue;
    out.push({ id: rolloutId(f.file), cwd, ...f });
    if (out.length >= (opts.limit ?? 10)) break;
  }
  return out;
}

/** Locate a rollout by its UUID (or its full file name without extension) under the sessions dir. */
export function findCodexSessionById(id: string, sessionsDir: string = codexSessionsDir()): SessionInfo | null {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null; // no path separators
  const hit = walkRollouts(sessionsDir, true)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .find((f) => rolloutId(f.file) === id || path.basename(f.file).replace(/\.jsonl(\.zst)?$/i, "") === id);
  return hit ? { id: rolloutId(hit.file), cwd: peekCodexCwd(hit.file), ...hit } : null;
}
