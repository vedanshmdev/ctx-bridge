// Claude Code session transcript (.jsonl) parser. Stream-based, never throws.
//
// Format notes (checked against a real session file, SPEC risk 12):
//  - One JSON object per line. Many `type`s exist (user, assistant, system, attachment,
//    queue-operation, api-request-blob, ...). Only exact `user` / `assistant` are read:
//    `api-request-blob` entries duplicate message content and must be ignored.
//  - One assistant message may be split across several lines (one content block each).
//  - Tool results arrive as `tool_result` blocks inside `user` entries (`is_error` flag).
//  - User prompts can carry injected wrappers: <ide_*>, <system-reminder>, <command-name>,
//    <local-command-*>, and `isMeta` entries.
//
// Everything returned is already redacted and size-capped.

import * as fs from "node:fs";
import * as readline from "node:readline";
import { redactAndTruncate } from "./redactor.js";

export const GOAL_MAX_CHARS = 500;
export const TEST_OUTPUT_MAX_CHARS = 6 * 1024;
export const ASSISTANT_NOTE_MAX_CHARS = 2 * 1024;
const COMMAND_MAX_CHARS = 500;
const MAX_LINE_CHARS = 16 * 1024 * 1024;

export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_HEAD_BYTES = 512 * 1024;

export interface ParseOptions {
  /** Files larger than this are windowed: a head slice (for the goal) plus a tail slice. */
  maxBytes?: number;
  headBytes?: number;
}

export interface TranscriptFailingTest {
  command: string | null;
  output: string; // redacted, last 6 KB
}

export interface ParsedTranscript {
  sessionId: string | null;
  cwd: string | null;
  goal: string | null; // first real user prompt, redacted, <= 500 chars
  editedPaths: string[]; // Edit/Write/MultiEdit/NotebookEdit targets, first-seen order, as written in the transcript
  failingTest: TranscriptFailingTest | null; // outcome of the LAST test run, null if it passed or none ran
  lastAssistantText: string | null; // redacted, last 2 KB
  stats: { lines: number; malformed: number; oversized: number; windowed: boolean; error: string | null };
}

// ---- helpers ------------------------------------------------------------

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : null);
const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);

const EDIT_TOOLS: Record<string, string> = {
  Edit: "file_path",
  Write: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

const TEST_COMMAND =
  /(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|t)\b|\b(?:vitest|jest|mocha|pytest|phpunit|rspec|tox|nosetests)\b|\bgo\s+test\b|\bcargo\s+(?:test|nextest)\b|\bnode\s+(?:\S+\s+)*--test\b|\bdotnet\s+test\b|\b(?:mvn|gradle|gradlew)\s+\S*test\b|\bmake\s+test\b|run-tests/i;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const STRONG_FAILURE = [
  /\b[1-9]\d*\s+(?:failed|failing|failures?)\b/i, // "3 failed", "2 failing"
  /^#\s*fail\s+[1-9]/im, // node:test summary
  /^not ok\b/m, // TAP
  /^\s*FAIL\b/m, // jest/vitest
  /\bAssertionError\b/,
  /^Tests?:.*\b[1-9]\d*\s+failed/im,
];

export function looksLikeTestCommand(command: string): boolean {
  return TEST_COMMAND.test(command);
}

/** Did this test-command result fail? Explicit signals first, text patterns as a fallback. */
export function isFailingResult(output: string, isError: boolean): boolean {
  if (isError) return true;
  if (/^Exit code (?!0\b)\d+/.test(output)) return true;
  return STRONG_FAILURE.some((re) => re.test(output));
}

/** Text of a tool_result `content` (string, or array of text blocks). */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => asStr(asRec(b)?.text) ?? "")
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

const WRAPPER_BLOCKS = /<(ide_[a-z_]+|system-reminder|local-command-[a-z]+|command-(?:name|message|args))\b[^>]*>[\s\S]*?<\/\1>/gi;
const PASTED_TAG = /<\/?pasted_content\b[^>]*>/gi;

/**
 * Human-typed text of a user message, with injected wrappers removed.
 * Returns null for tool-result-only messages and for slash-command / caveat noise.
 */
export function extractUserText(content: unknown): string | null {
  const blocks: string[] = [];
  if (typeof content === "string") blocks.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      const r = asRec(b);
      if (r?.type === "text" && typeof r.text === "string") blocks.push(r.text);
    }
  }
  const text = blocks
    .map((t) => t.replace(WRAPPER_BLOCKS, "").replace(PASTED_TAG, "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) return null;
  if (/^(?:Caveat:|\[Request interrupted)/.test(text)) return null;
  return text;
}

// ---- line streaming -----------------------------------------------------

export async function forEachLine(
  file: string,
  range: { start?: number; end?: number },
  skipFirst: boolean,
  onLine: (line: string) => void,
): Promise<void> {
  const stream = fs.createReadStream(file, { encoding: "utf8", ...range });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let first = true;
  try {
    for await (const line of rl) {
      if (first) {
        first = false;
        if (skipFirst) continue; // window started mid-line
      }
      onLine(line);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

// ---- parser -------------------------------------------------------------

class Collector {
  sessionId: string | null = null;
  cwd: string | null = null;
  goal: string | null = null;
  lastAssistant: string | null = null;
  lines = 0;
  malformed = 0;
  oversized = 0;
  private edits: Array<{ id: string; path: string; failed: boolean }> = [];
  private pendingTests = new Map<string, string>();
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

    this.sessionId ??= asStr(e.sessionId);
    this.cwd ??= asStr(e.cwd);
    if (e.type !== "user" && e.type !== "assistant") return;

    const sidechain = e.isSidechain === true;
    const msg = asRec(e.message);
    if (!msg) return;

    if (e.type === "user") this.onUser(e, msg, sidechain);
    else if (!this.mode.goalOnly) this.onAssistant(msg, sidechain);
  }

  private onUser(e: Rec, msg: Rec, sidechain: boolean): void {
    if (sidechain) return; // subagent traffic is not the user's goal or the main test status
    const content = msg.content;

    if (!this.mode.goalOnly && Array.isArray(content)) {
      for (const b of content) {
        const r = asRec(b);
        if (r?.type !== "tool_result") continue;
        this.onToolResult(asStr(r.tool_use_id), resultText(r.content), r.is_error === true);
      }
    }

    if (this.mode.wantGoal && this.goal === null && e.isMeta !== true) {
      const text = extractUserText(content);
      if (text) this.goal = redactAndTruncate(text, GOAL_MAX_CHARS, "start").text;
    }
  }

  private onAssistant(msg: Rec, sidechain: boolean): void {
    if (!Array.isArray(msg.content)) return;
    const texts: string[] = [];
    for (const b of msg.content) {
      const r = asRec(b);
      if (!r) continue;
      if (r.type === "text" && typeof r.text === "string") texts.push(r.text);
      if (r.type !== "tool_use") continue;

      const name = asStr(r.name) ?? "";
      const id = asStr(r.id) ?? "";
      const input = asRec(r.input) ?? {};

      const pathKey = EDIT_TOOLS[name];
      if (pathKey) {
        // Subagent edits still changed the workspace, so sidechain edits count.
        const p = asStr(input[pathKey]);
        if (p) this.edits.push({ id, path: p, failed: false });
      } else if (name === "Bash" && !sidechain) {
        const cmd = asStr(input.command);
        if (cmd && id && looksLikeTestCommand(cmd)) this.pendingTests.set(id, cmd);
      }
    }
    if (!sidechain) {
      const t = texts.join("\n").trim();
      if (t) this.lastAssistant = t;
    }
  }

  private onToolResult(id: string | null, output: string, isError: boolean): void {
    if (!id) return;
    if (isError) {
      for (const ed of this.edits) if (ed.id === id) ed.failed = true; // a rejected edit changed nothing
    }
    const cmd = this.pendingTests.get(id);
    if (cmd === undefined) return;
    this.pendingTests.delete(id);

    const clean = output.replace(ANSI, "");
    if (isFailingResult(clean, isError)) {
      this.failing = {
        command: redactAndTruncate(cmd, COMMAND_MAX_CHARS, "start").text,
        output: redactAndTruncate(clean, TEST_OUTPUT_MAX_CHARS, "end").text,
      };
    } else {
      this.failing = null; // the latest run passed: nothing is failing any more
    }
  }

  result(windowed: boolean, error: string | null): ParsedTranscript {
    const seen = new Set<string>();
    const editedPaths: string[] = [];
    for (const ed of this.edits) {
      if (ed.failed || seen.has(ed.path)) continue;
      seen.add(ed.path);
      editedPaths.push(ed.path);
    }
    return {
      sessionId: this.sessionId,
      cwd: this.cwd,
      goal: this.goal,
      editedPaths,
      failingTest: this.failing,
      lastAssistantText:
        this.lastAssistant === null ? null : redactAndTruncate(this.lastAssistant, ASSISTANT_NOTE_MAX_CHARS, "end").text,
      stats: { lines: this.lines, malformed: this.malformed, oversized: this.oversized, windowed, error },
    };
  }
}

/**
 * Parse a transcript. Malformed lines (typically a half-flushed final line) are skipped and counted.
 * Huge files are windowed: the head supplies the goal, the tail supplies edits, tests and the last note.
 * Never throws; an unreadable file yields an empty result with `stats.error` set.
 */
export async function parseTranscript(file: string, opts: ParseOptions = {}): Promise<ParsedTranscript> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const headBytes = Math.min(opts.headBytes ?? DEFAULT_HEAD_BYTES, maxBytes);
  try {
    const size = fs.statSync(file).size;
    if (size <= maxBytes) {
      const c = new Collector({ goalOnly: false, wantGoal: true });
      await forEachLine(file, {}, false, (l) => c.feed(l));
      return c.result(false, null);
    }

    // Windowed: head for the goal (and session metadata), tail for everything else.
    const head = new Collector({ goalOnly: true, wantGoal: true });
    await forEachLine(file, { start: 0, end: headBytes - 1 }, false, (l) => head.feed(l, true));

    const tail = new Collector({ goalOnly: false, wantGoal: false });
    await forEachLine(file, { start: size - (maxBytes - headBytes) }, true, (l) => tail.feed(l));

    const r = tail.result(true, null);
    return { ...r, goal: head.goal, sessionId: head.sessionId ?? r.sessionId, cwd: head.cwd ?? r.cwd };
  } catch (e) {
    const empty = new Collector({ goalOnly: false, wantGoal: true });
    return empty.result(false, e instanceof Error ? e.message : String(e));
  }
}
