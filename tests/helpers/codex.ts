// Builders for Codex rollout lines. The shapes follow third-party schema docs (not a live Codex),
// so the parser's tolerance for spelling variants is tested separately in codex.test.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpDir } from "./repo.js";

export type Line = string | object;

const ts = "2026-12-14T10:00:00.000Z";

export const sessionMeta = (cwd: string, id = "019a0000-0000-7000-8000-000000000001", extra: object = {}): object => ({
  timestamp: ts,
  type: "session_meta",
  payload: { id, timestamp: ts, cwd, originator: "codex_cli_rs", cli_version: "0.50.0", git: { commit_hash: "abc", branch: "main" }, ...extra },
});

export const turnContext = (cwd: string): object => ({ timestamp: ts, type: "turn_context", payload: { cwd, approval_policy: "on-request" } });

export const userEvent = (message: string): object => ({ timestamp: ts, type: "event_msg", payload: { type: "user_message", message, kind: "plain" } });
export const agentEvent = (message: string): object => ({ timestamp: ts, type: "event_msg", payload: { type: "agent_message", message } });

export const userItem = (text: string): object => ({
  timestamp: ts,
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});
export const assistantItem = (text: string): object => ({
  timestamp: ts,
  type: "response_item",
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});

/** function_call whose arguments are a JSON string, as in real rollouts. `argKey` selects the shell tool spelling. */
export const shellCall = (callId: string, command: string | string[], opts: { name?: string; argKey?: "command" | "cmd"; workdir?: string } = {}): object => ({
  timestamp: ts,
  type: "response_item",
  payload: {
    type: "function_call",
    name: opts.name ?? "shell_command",
    arguments: JSON.stringify({ [opts.argKey ?? "command"]: command, ...(opts.workdir ? { workdir: opts.workdir } : {}) }),
    call_id: callId,
  },
});

export const localShellCall = (callId: string, command: string[]): object => ({
  timestamp: ts,
  type: "response_item",
  payload: { type: "local_shell_call", call_id: callId, status: "completed", action: { type: "exec", command } },
});

export const callOutput = (callId: string, output: unknown, type: "function_call_output" | "custom_tool_call_output" = "function_call_output"): object => ({
  timestamp: ts,
  type: "response_item",
  payload: { type, call_id: callId, output },
});

export const patchBody = (...ops: Array<["Add" | "Update" | "Delete", string] | ["Move", string, string]>): string =>
  "*** Begin Patch\n" +
  ops
    .map((o) => (o[0] === "Move" ? `*** Update File: ${o[1]}\n*** Move to: ${o[2]}\n@@\n-old\n+new` : `*** ${o[0]} File: ${o[1]}\n` + (o[0] === "Delete" ? "" : "@@\n-old\n+new")))
    .join("\n") +
  "\n*** End Patch\n";

/** apply_patch as its own tool: a custom_tool_call whose `input` is the patch. */
export const patchCall = (callId: string, patch: string): object => ({
  timestamp: ts,
  type: "response_item",
  payload: { type: "custom_tool_call", status: "completed", call_id: callId, name: "apply_patch", input: patch },
});

export const execEnd = (callId: string | null, command: string[], exitCode: number, output: string): object => ({
  timestamp: ts,
  type: "event_msg",
  payload: { type: "exec_command_end", ...(callId ? { call_id: callId } : {}), command, exit_code: exitCode, aggregated_output: output, stdout: output, stderr: "" },
});

export const patchEnd = (callId: string, changes: Record<string, object>, success = true): object => ({
  timestamp: ts,
  type: "event_msg",
  payload: { type: "patch_apply_end", call_id: callId, success, changes },
});

/** Writes lines (objects JSON-encoded) to a temp rollout file. `trailing` is appended with no newline. */
export function writeRollout(lines: Line[], trailing = "", name = "rollout-2026-12-14T10-00-00-019a0000-0000-7000-8000-000000000001.jsonl"): string {
  const dir = tmpDir("ctxb-cx-");
  const file = path.join(dir, name);
  const body = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  fs.writeFileSync(file, body + (lines.length ? "\n" : "") + trailing);
  return file;
}
