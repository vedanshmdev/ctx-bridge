// Builders for Claude Code transcript lines, mirroring the shape of real session files.
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpDir } from "./repo.js";

let n = 0;
const base = (extra: object) => ({
  parentUuid: null,
  isSidechain: false,
  uuid: `u-${++n}`,
  timestamp: "2026-12-14T10:00:00.000Z",
  cwd: "c:\\proj",
  sessionId: "sess-1",
  version: "2.1.0",
  ...extra,
});

export type Line = string | object;

export const user = (content: string | object[], extra: object = {}): object =>
  base({ type: "user", message: { role: "user", content }, ...extra });

export const userText = (text: string, extra: object = {}): object => user([{ type: "text", text }], extra);

export const assistantText = (text: string, extra: object = {}): object =>
  base({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, ...extra });

export const toolUse = (id: string, name: string, input: object, extra: object = {}): object =>
  base({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] }, ...extra });

export const toolResult = (id: string, content: string | object[], isError = false, extra: object = {}): object =>
  base({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
    ...extra,
  });

/** Writes lines (objects are JSON-encoded) to a temp .jsonl. `trailing` is appended with no newline. */
export function writeTranscript(lines: Line[], trailing = ""): string {
  const dir = tmpDir("ctxb-tr-");
  const file = path.join(dir, "session.jsonl");
  const body = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  fs.writeFileSync(file, body + (lines.length ? "\n" : "") + trailing);
  return file;
}
