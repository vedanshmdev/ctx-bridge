// Builds the text injected at SessionStart (and later returned by MCP get_handoff).
// Read-only: it never writes or repairs anything under .ctx/.

import type { Freshness, HandoffState } from "./schema.js";
import { readState } from "./store.js";
import { renderLayer1, LAYER1_MAX_CHARS } from "./render.js";
import { checkFreshness, resolveStoreRoot } from "./workspace.js";
import { redact } from "./redactor.js";

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const MIN_BODY_CHARS = 200;

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Advisory warnings for a state, strongest first. Never blocks resume. */
export function freshnessWarnings(state: HandoffState, freshness: Freshness, now: number = Date.now()): string[] {
  const out: string[] = [];
  const age = now - Date.parse(state.capture.capturedAt);
  if (Number.isFinite(age) && age > STALE_AFTER_MS) out.push(`STALE: checkpoint is ${formatAge(age)}; verify it still applies.`);

  switch (freshness.kind) {
    case "drifted": {
      const shown = freshness.changedPaths.slice(0, 5).join(", ");
      const more = freshness.changedPaths.length > 5 ? `, +${freshness.changedPaths.length - 5} more` : "";
      out.push(`DRIFTED: ${freshness.changedPaths.length} file(s) changed since the checkpoint (${shown}${more}). Goal and next step predate these edits.`);
      break;
    }
    case "diverged": {
      const what = { head: "HEAD has moved", branch: "the branch has changed", path: "this is a different repo path" }[freshness.reason];
      out.push(`DIVERGED: ${what} since the checkpoint. Goal and next step may no longer apply.`);
      break;
    }
    case "unknown":
      out.push("PARTIAL (no git): the file list comes from the transcript and is not verified by git.");
      break;
    case "fresh":
      break;
  }
  return out;
}

export interface HandoffTextOptions {
  format?: "hook" | "markdown";
  maxChars?: number;
  /** SessionStart `source`. "clear" yields no output. */
  source?: string | null;
  now?: number;
}

/** Warnings + Layer 1, total length <= maxChars. Empty string when there is nothing to inject. */
export function buildHandoffText(
  cwd: string,
  opts: HandoffTextOptions = {},
): { text: string; freshness: Freshness | null; state: HandoffState | null } {
  const max = opts.maxChars ?? LAYER1_MAX_CHARS;
  if (opts.source === "clear") return { text: "", freshness: null, state: null };

  const { state } = readState(resolveStoreRoot(cwd), { quarantine: false });
  if (!state) return { text: "", freshness: null, state: null };

  const freshness = checkFreshness(cwd, state.workspace);
  const lines: string[] = [];
  if (opts.format !== "markdown") lines.push(`ctx-handover: handoff from the previous session (${state.capture.sourceAgent}, ${state.capture.triggerEvent}):`);
  lines.push(...freshnessWarnings(state, freshness, opts.now));

  const used = () => lines.reduce((n, l) => n + l.length + 1, 0);
  // Under a tight budget, drop the intro line before shrinking the summary.
  if (max - used() < MIN_BODY_CHARS && opts.format !== "markdown") lines.shift();

  const body = renderLayer1(state, Math.max(0, max - used()));
  const text = redact([...lines, body].join("\n")).text;
  return { text: text.length <= max ? text : text.slice(0, max), freshness, state };
}
