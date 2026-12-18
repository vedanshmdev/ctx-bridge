// Layer 1 renderer: HandoffState -> compact markdown (HANDOFF.md). See SPEC 5.7.
// Pure functions. Output is guaranteed <= maxChars and is re-redacted as a final guard.

import type { HandoffState, Source, TaggedFileChange } from "./schema.js";
import { redact } from "./redactor.js";

export const LAYER1_MAX_CHARS = 1500;

const MARKER: Record<Source, string> = {
  git_verified: "[git]",
  test_output_observed: "[test]",
  agent_recorded: "[agent]",
  transcript_inferred: "[inferred]",
};

const CHANGE_CODE: Record<TaggedFileChange["change"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "?",
};

const FOOTER_RE = /<!-- ctx-handover state:([0-9a-f]{16}) -->\s*$/;

export function footerFor(stateHash: string): string {
  return `<!-- ctx-handover state:${stateHash.slice(0, 16)} -->`;
}

/** Hash recorded in a HANDOFF.md footer, or null if absent. */
export function parseFooterHash(markdown: string): string | null {
  return FOOTER_RE.exec(markdown)?.[1] ?? null;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, Math.max(0, max));
  return s.slice(0, max - 1) + "…";
}

interface Knobs {
  rejected: boolean;
  maxFiles: number;
  goalMax: number;
  blockerMax: number;
  nextMax: number;
}

interface Fields {
  header: string;
  goal: string;
  goalMarker: string;
  files: TaggedFileChange[];
  blocker: { text: string; marker: string } | null;
  rejected: string[];
  next: { text: string; marker: string };
}

function build(f: Fields, k: Knobs): string {
  const lines: string[] = [f.header];
  lines.push(`Goal ${f.goalMarker}: ${clip(f.goal, k.goalMax)}`);

  if (f.files.length > 0) {
    const shown = f.files.slice(0, k.maxFiles);
    const first = f.files[0]!.source;
    const uniform = f.files.every((x) => x.source === first);
    const items = shown.map((x) => {
      const code = CHANGE_CODE[x.change] + (x.staged ? "*" : "");
      return `${code} ${x.path}${uniform ? "" : ` ${MARKER[x.source]}`}`;
    });
    const more = f.files.length - shown.length;
    if (more > 0) items.push(`+${more} more`);
    lines.push(`Files ${uniform ? MARKER[first] + " " : ""}(${f.files.length}): ${items.join(", ")}`);
  } else {
    lines.push("Files: none");
  }

  if (f.blocker) lines.push(`Blocker ${f.blocker.marker}: ${clip(f.blocker.text, k.blockerMax)}`);
  if (k.rejected && f.rejected.length > 0) lines.push(`Rejected: ${f.rejected.join("; ")}`);
  lines.push(`Next ${f.next.marker}: ${clip(f.next.text, k.nextMax)}`);
  return lines.join("\n");
}

/**
 * Render Layer 1. Truncation order (SPEC 5.7): drop rejectedApproaches,
 * show only the first 8 files plus "+N more", then shorten goal.
 * Beyond that (outside the spec, needed to guarantee the cap) the file list
 * is dropped to a count and finally blocker/nextStep are clipped evenly.
 * Blocker and nextStep are never removed.
 */
export function renderLayer1(state: HandoffState, maxChars: number = LAYER1_MAX_CHARS): string {
  const { workspace: w, capture: c, summary: s } = state;
  const where = w.isGitRepo
    ? `${w.branch ?? "detached"}@${(w.baseCommitSha ?? "unborn").slice(0, 7)}`
    : "PARTIAL (no git)";
  const header = `# Handoff ${s.status} | ${where} | ${c.capturedAt.slice(0, 16)}Z`;

  const f: Fields = {
    header: oneLine(header),
    goal: oneLine(redact(s.goal.value).text),
    goalMarker: MARKER[s.goal.source],
    files: s.modifiedFiles.map((x) => ({ ...x, path: redact(x.path).text })),
    blocker: s.activeBlocker
      ? { text: oneLine(redact(s.activeBlocker.value).text), marker: MARKER[s.activeBlocker.source] }
      : null,
    rejected: s.rejectedApproaches.map((x) => oneLine(redact(x.value).text)),
    next: { text: oneLine(redact(s.nextStep.value).text), marker: MARKER[s.nextStep.source] },
  };

  const k: Knobs = {
    rejected: true,
    maxFiles: Number.MAX_SAFE_INTEGER,
    goalMax: Number.MAX_SAFE_INTEGER,
    blockerMax: Number.MAX_SAFE_INTEGER,
    nextMax: Number.MAX_SAFE_INTEGER,
  };
  const fits = () => build(f, k).length <= maxChars;

  const steps: Array<() => void> = [
    () => { k.rejected = false; },
    () => { k.maxFiles = 8; },
    () => {
      // Shorten goal progressively, down to a 40 char floor.
      k.goalMax = Math.min(f.goal.length, 400);
      while (!fits() && k.goalMax > 40) k.goalMax = Math.max(40, Math.floor(k.goalMax * 0.8));
    },
    () => { k.maxFiles = 3; },
    () => { k.maxFiles = 0; },
    () => {
      // Last resort: clip blocker and nextStep evenly (never removed).
      let cap = Math.max(f.next.text.length, f.blocker?.text.length ?? 0);
      while (!fits() && cap > 8) {
        cap = Math.max(8, Math.floor(cap * 0.8));
        k.blockerMax = cap;
        k.nextMax = cap;
      }
    },
  ];

  for (const step of steps) {
    if (fits()) break;
    step();
  }

  // Final guard: re-redact, and hard-cap so the budget can never be exceeded.
  const out = redact(build(f, k)).text;
  return out.length <= maxChars ? out : out.slice(0, maxChars);
}

/** HANDOFF.md content: Layer 1 plus a state-hash footer, total <= maxChars. */
export function renderHandoffFile(
  state: HandoffState,
  stateHash: string,
  maxChars: number = LAYER1_MAX_CHARS,
): string {
  const footer = footerFor(stateHash);
  const body = renderLayer1(state, maxChars - footer.length - 1);
  return `${body}\n${footer}\n`;
}
