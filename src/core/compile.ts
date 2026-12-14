// Compiler: git + transcript + hook data -> HandoffState, plus the merge rules (SPEC 5.4, 1).
// compileFresh() gathers evidence (async, no locks). mergeStates() is pure and reusable by the
// MCP checkpoint_state tool. runCapture() does gather -> merge -> atomic write under one lock.

import * as fs from "node:fs";
import type {
  DiffSnippet,
  HandoffState,
  HandoffStatus,
  Source,
  Tagged,
  TaggedFileChange,
  TestFailure,
  TriggerEvent,
  WorkspaceIdentity,
} from "./schema.js";
import { SCHEMA_VERSION } from "./schema.js";
import { getDiffSnippets } from "./git.js";
import { redactAndTruncate } from "./redactor.js";
import { parseTranscript, type ParsedTranscript } from "./transcript.js";
import { inspectWorkspace, resolveStoreRoot } from "./workspace.js";
import { updateState, type StoreOptions } from "./store.js";

export const TRIGGER_EVENTS: readonly TriggerEvent[] = [
  "Stop", "StopFailure", "Interrupt", "PreCompact", "SessionStart", "manual", "rescue", "mcp_checkpoint",
];

export const NOTE_MAX_CHARS = 2 * 1024;
export const UNKNOWN_GOAL = "(goal unknown: no transcript available)";

export interface CaptureInput {
  cwd: string;
  agent: "claude-code" | "codex";
  trigger: TriggerEvent;
  sessionId?: string | null;
  transcriptPath?: string | null;
  /** Hook `last_assistant_message`: preferred over the transcript, which may not be flushed yet. */
  lastMessage?: string | null;
  statusHint?: HandoffStatus;
  /** StopFailure: the API error reported by the hook. Becomes the active blocker. */
  apiError?: { kind: string; message: string | null };
  /** Cap on transcript bytes parsed (PreCompact: the file is mid-rewrite). */
  transcriptMaxBytes?: number;
  now?: Date;
}

/**
 * Everything one capture observed. An `undefined` field means "no information":
 * the merge keeps whatever is already stored. `null` means "observed: nothing".
 */
export interface Fresh {
  workspace: WorkspaceIdentity;
  capture: { sourceAgent: "claude-code" | "codex"; sourceSessionId: string | null; triggerEvent: TriggerEvent; capturedAt: string };
  status: HandoffStatus;
  modifiedFiles?: TaggedFileChange[];
  diffSnippets: DiffSnippet[];
  goal?: Tagged<string>;
  blocker?: Tagged<string> | null;
  nextStep: Tagged<string>;
  rejectedApproaches: Tagged<string>[];
  failingTest?: TestFailure | null;
  lastNote?: Tagged<string> | null;
}

// ---- gather -------------------------------------------------------------

function firstFailureLine(output: string): string | null {
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (/^(not ok\b|FAIL\b|✖|# fail\s+[1-9]|.*\b(AssertionError|Error:)|.*\b[1-9]\d*\s+(failed|failing)\b)/.test(line)) {
      return line.slice(0, 120);
    }
  }
  return null;
}

function inferNextStep(failing: TestFailure | null | undefined, hasChanges: boolean): string {
  if (failing) return `Fix failing tests (${failing.command ?? "last test run"})`;
  return hasChanges ? "Review uncommitted changes and continue toward the goal" : "Continue toward the goal";
}

export async function compileFresh(input: CaptureInput): Promise<Fresh> {
  let parsed: ParsedTranscript | null = null;
  if (input.transcriptPath && fs.existsSync(input.transcriptPath)) {
    const p = await parseTranscript(input.transcriptPath, input.transcriptMaxBytes ? { maxBytes: input.transcriptMaxBytes } : {});
    if (p.stats.error === null) parsed = p;
  }

  const snap = inspectWorkspace(input.cwd, { transcriptPaths: parsed?.editedPaths ?? [] });
  const { identity } = snap;
  const trackedByGit = identity.isGitRepo && identity.confidence === "verified";

  const failingTest: TestFailure | null | undefined = parsed
    ? parsed.failingTest
      ? { command: parsed.failingTest.command, output: parsed.failingTest.output, source: "test_output_observed" }
      : null
    : undefined;

  let blocker: Tagged<string> | null | undefined;
  if (failingTest) {
    const why = firstFailureLine(failingTest.output);
    blocker = {
      value: `Tests failing (${failingTest.command ?? "test run"})${why ? `: ${why}` : ""}`.slice(0, 220),
      source: "transcript_inferred",
    };
  } else if (failingTest === null) {
    blocker = null;
  }

  if (input.apiError) {
    const msg = input.apiError.message ? `: ${input.apiError.message.replace(/\s+/g, " ").trim()}` : "";
    blocker = { value: redactAndTruncate(`API error (${input.apiError.kind})${msg}`, 220, "start").text, source: "transcript_inferred" };
  }

  const rawNote = input.lastMessage ?? parsed?.lastAssistantText ?? null;
  let lastNote: Tagged<string> | null | undefined;
  if (rawNote !== null) {
    lastNote = { value: redactAndTruncate(rawNote, NOTE_MAX_CHARS, "end").text, source: "transcript_inferred" };
  } else if (parsed) {
    lastNote = null;
  }

  // Git is authoritative when it works. Without git the list comes only from the transcript;
  // if that is missing (or git merely failed), the file list is unknown and the stored one is kept.
  const filesKnown = trackedByGit || (!identity.isGitRepo && parsed !== null);

  return {
    workspace: identity,
    capture: {
      sourceAgent: input.agent,
      sourceSessionId: input.sessionId ?? parsed?.sessionId ?? null,
      triggerEvent: input.trigger,
      capturedAt: (input.now ?? new Date()).toISOString(),
    },
    status: input.statusHint ?? "in_progress",
    modifiedFiles: filesKnown ? snap.changes : undefined,
    diffSnippets: trackedByGit ? getDiffSnippets(snap.repoRoot, snap.changes) : [],
    goal: parsed?.goal ? { value: parsed.goal, source: "transcript_inferred" } : undefined,
    blocker,
    nextStep: { value: inferNextStep(failingTest, snap.changes.length > 0), source: "transcript_inferred" },
    rejectedApproaches: [],
    failingTest,
    lastNote,
  };
}

// ---- merge --------------------------------------------------------------

/** Higher wins. Observed facts and git are authoritative for their own fields; never promote a source. */
export const TRUST: Record<Source, number> = {
  git_verified: 3,
  test_output_observed: 3,
  agent_recorded: 2,
  transcript_inferred: 1,
};

/**
 * Same session and same HEAD: keep stronger stored values. Otherwise the incoming value wins.
 * `incoming === null` means "observed none": it clears everything except an agent-recorded value.
 */
export function pickTagged(
  existing: Tagged<string> | null,
  incoming: Tagged<string> | null,
  sameContext: boolean,
): Tagged<string> | null {
  if (existing === null || !sameContext) return incoming;
  if (incoming === null) return existing.source === "agent_recorded" ? existing : null;
  return TRUST[incoming.source] >= TRUST[existing.source] ? incoming : existing;
}

function mergeRejected(
  existing: Tagged<string>[],
  incoming: Tagged<string>[],
  sameContext: boolean,
): Tagged<string>[] {
  if (!sameContext) return incoming;
  const out = [...existing.filter((r) => r.source === "agent_recorded")];
  for (const r of incoming) if (!out.some((o) => o.value === r.value)) out.push(r);
  return out;
}

/** Merge one capture into the stored state. Pure. captureSeq is existing + 1. */
export function mergeStates(existing: HandoffState | null, fresh: Fresh): HandoffState {
  const sameContext =
    existing !== null &&
    existing.capture.sourceSessionId === fresh.capture.sourceSessionId &&
    existing.workspace.baseCommitSha === fresh.workspace.baseCommitSha;
  const old = existing?.summary;

  const goal: Tagged<string> = fresh.goal
    ? (pickTagged(old?.goal ?? null, fresh.goal, sameContext) ?? fresh.goal)
    : (old?.goal ?? { value: UNKNOWN_GOAL, source: "transcript_inferred" });

  const blocker =
    fresh.blocker === undefined ? (old?.activeBlocker ?? null) : pickTagged(old?.activeBlocker ?? null, fresh.blocker, sameContext);
  const nextStep = pickTagged(old?.nextStep ?? null, fresh.nextStep, sameContext) ?? fresh.nextStep;

  return {
    workspace: fresh.workspace,
    capture: {
      schemaVersion: SCHEMA_VERSION,
      ...fresh.capture,
      captureSeq: (existing?.capture.captureSeq ?? 0) + 1,
    },
    summary: {
      goal,
      status: fresh.status,
      modifiedFiles: fresh.modifiedFiles ?? old?.modifiedFiles ?? [],
      activeBlocker: blocker,
      rejectedApproaches: mergeRejected(old?.rejectedApproaches ?? [], fresh.rejectedApproaches, sameContext),
      nextStep,
    },
    evidence: {
      diffSnippets: fresh.diffSnippets,
      failingTest: fresh.failingTest === undefined ? (existing?.evidence.failingTest ?? null) : fresh.failingTest,
      lastAssistantNote:
        fresh.lastNote === undefined ? (existing?.evidence.lastAssistantNote ?? null) : fresh.lastNote,
    },
  };
}

// ---- capture ------------------------------------------------------------

export interface CaptureResult {
  state: HandoffState;
  written: boolean;
}

/** Gather evidence, then merge and write atomically under a single lock hold. */
export async function runCapture(
  input: CaptureInput,
  opts: { dryRun?: boolean; store?: StoreOptions; existing?: HandoffState | null } = {},
): Promise<CaptureResult> {
  // The store creates .ctx/ with mkdir -p; never let a bogus cwd (e.g. from a hook payload) create a directory tree.
  if (!fs.existsSync(input.cwd)) throw new Error(`cwd does not exist: ${input.cwd}`);
  const fresh = await compileFresh(input);
  if (opts.dryRun) return { state: mergeStates(opts.existing ?? null, fresh), written: false };
  const state = updateState(resolveStoreRoot(input.cwd), (existing) => mergeStates(existing, fresh), opts.store);
  return { state, written: true };
}
