// Hook plumbing for `capture --from-hook` (SPEC section 4). Pure planning + a best-effort log.
// Verified against the Claude Code hooks reference and the installed v2.1.346 build:
//   Stop        : stop_hook_active, last_assistant_message (Claude's text), transcript_path
//   StopFailure : error (rate_limit | authentication_failed | server_error | ...),
//                 last_assistant_message is the API ERROR TEXT, not Claude's output
//   Interrupt   : source, reason, via (last_assistant_message / stop_hook_active not documented)
//   PreCompact  : trigger (manual | auto), custom_instructions
//   SessionStart: source (startup | resume | clear | compact | fork); stdout becomes context
// The transcript file is written asynchronously, so stdin fields are preferred over it.

import * as fs from "node:fs";
import { ctxPaths } from "./store.js";
import { TRIGGER_EVENTS, type CaptureInput } from "./compile.js";
import type { HandoffStatus, TriggerEvent } from "./schema.js";
import { redact } from "./redactor.js";
import { resolveStoreRoot } from "./workspace.js";

export const HOOK_DEADLINE_MS = 8000;
export const PRECOMPACT_MAX_BYTES = 8 * 1024 * 1024;
const LOG_MAX_BYTES = 256 * 1024;

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  error?: string;
  source?: string;
  trigger?: string;
}

const STRING_FIELDS = ["hook_event_name", "session_id", "transcript_path", "cwd", "last_assistant_message", "error", "source", "trigger"] as const;

/** Tolerant parse: strips a BOM, keeps only fields of the expected type, returns null for anything else. */
export function parseHookPayload(raw: string): HookPayload | null {
  const text = raw.replace(/^﻿/, "").trim();
  if (!text) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const out: HookPayload = {};
  for (const k of STRING_FIELDS) if (typeof rec[k] === "string") out[k] = rec[k] as string;
  if (typeof rec.stop_hook_active === "boolean") out.stop_hook_active = rec.stop_hook_active;
  return out;
}

export interface HookFlags {
  event?: string;
  agent: "claude-code" | "codex";
  cwd: string; // fallback when the payload has no cwd
  transcript?: string;
  sessionId?: string;
  lastMessage?: string;
}

export type HookPlan =
  | { kind: "skip"; reason: string; cwd: string; warnings: string[] }
  | { kind: "capture"; input: CaptureInput; warnings: string[] };

/** StopFailure with a rate-limit error is `rate_limited`; any other failure is `blocked`. */
export function statusForEvent(event: TriggerEvent, payload: HookPayload | null): HandoffStatus {
  if (event === "StopFailure") return payload?.error === "rate_limit" ? "rate_limited" : "blocked";
  return "in_progress"; // Stop, Interrupt, PreCompact, manual
}

/** Decide what a hook invocation should do. An explicit --event overrides the payload's hook_event_name. */
export function planHookCapture(payload: HookPayload | null, flags: HookFlags): HookPlan {
  const warnings: string[] = [];
  const cwd = payload?.cwd ?? flags.cwd;

  const named = flags.event ?? payload?.hook_event_name;
  let event: TriggerEvent;
  if (named !== undefined && (TRIGGER_EVENTS as readonly string[]).includes(named)) {
    event = named as TriggerEvent;
  } else {
    event = "manual";
    warnings.push(named ? `unknown event "${named}", falling back to manual` : "no --event and no hook_event_name on stdin, falling back to manual");
  }

  if (payload?.stop_hook_active === true) return { kind: "skip", reason: "stop_hook_active", cwd, warnings };
  // Capturing at session start would overwrite the very handoff `inject` is about to read.
  if (event === "SessionStart") return { kind: "skip", reason: "SessionStart is handled by inject", cwd, warnings };

  const input: CaptureInput = {
    cwd,
    agent: flags.agent,
    trigger: event,
    sessionId: flags.sessionId ?? payload?.session_id ?? null,
    transcriptPath: flags.transcript ?? payload?.transcript_path ?? null,
    // StopFailure's message is an API error string, never Claude's own words.
    lastMessage: flags.lastMessage ?? (event === "StopFailure" ? null : (payload?.last_assistant_message ?? null)),
    statusHint: statusForEvent(event, payload),
  };
  if (event === "StopFailure") {
    input.apiError = { kind: payload?.error ?? "unknown", message: payload?.last_assistant_message ?? null };
  }
  if (event === "PreCompact") input.transcriptMaxBytes = PRECOMPACT_MAX_BYTES;
  return { kind: "capture", input, warnings };
}

/** Append one line to `.ctx/capture.log` (redacted, size-capped). Never throws. */
export function appendCaptureLog(cwd: string, message: string): void {
  try {
    if (!fs.existsSync(cwd)) return; // never create directories for a cwd that is not there
    const p = ctxPaths(resolveStoreRoot(cwd)); // same .ctx the state lives in
    fs.mkdirSync(p.dir, { recursive: true });
    const log = `${p.dir}/capture.log`;
    try {
      if (fs.statSync(log).size > LOG_MAX_BYTES) fs.writeFileSync(log, ""); // crude cap: restart the file
    } catch { /* not there yet */ }
    fs.appendFileSync(log, `${new Date().toISOString()} ${redact(message.replace(/\s+/g, " ")).text}\n`);
  } catch { /* logging must never break a hook */ }
}

/** Resolve to `{ timedOut: true }` if `work` has not settled within `ms`. Never rejects. */
export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<{ timedOut: boolean; value?: T; error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: boolean }>((resolve) => {
    // Deliberately NOT unref'd: it must keep the loop alive so the deadline can fire (cleared in finally).
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  try {
    return await Promise.race([work.then((value) => ({ timedOut: false, value })), timeout]);
  } catch (error) {
    return { timedOut: false, error };
  } finally {
    clearTimeout(timer);
  }
}
