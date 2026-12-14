// Schema for the two-layer handoff snapshot. Mirrors SPEC.md section 1.

export const SCHEMA_VERSION = "1" as const;

export type Source =
  | "git_verified"
  | "test_output_observed"
  | "agent_recorded"
  | "transcript_inferred";

export interface Tagged<T> {
  value: T;
  source: Source;
}

// ---- Workspace Identity ----
export interface WorkspaceIdentity {
  canonicalRepoPath: string; // realpath; win32: lowercase drive letter, forward slashes
  isGitRepo: boolean;
  branch: string | null; // null if detached or non-git
  baseCommitSha: string | null; // HEAD SHA; null if non-git or unborn branch
  workspaceFingerprint: string; // sha256 hex, see SPEC 5.2
  // path -> "<status code>:<content hash>" for every dirty file (excludes .ctx/).
  // Same data the fingerprint is built from; lets Freshness report WHICH paths drifted.
  dirtyFileHashes: Record<string, string>;
  confidence: "verified" | "partial"; // partial iff !isGitRepo or git failed
}

// ---- Capture Metadata ----
export type TriggerEvent =
  | "Stop"
  | "StopFailure"
  | "Interrupt"
  | "PreCompact"
  | "SessionStart"
  | "manual"
  | "rescue"
  | "mcp_checkpoint";

export interface CaptureMetadata {
  schemaVersion: typeof SCHEMA_VERSION;
  sourceAgent: "claude-code" | "codex";
  sourceSessionId: string | null;
  triggerEvent: TriggerEvent;
  capturedAt: string; // ISO-8601 UTC
  captureSeq: number; // monotonic; merge ordering (see SPEC 5.4)
}

// ---- Layer 1: quick summary (rendered to HANDOFF.md, <= 1500 chars) ----
export type HandoffStatus = "in_progress" | "blocked" | "rate_limited";

export interface TaggedFileChange {
  path: string; // repo-relative, forward slashes
  change: "added" | "modified" | "deleted" | "renamed" | "untracked";
  staged: boolean;
  source: Source; // git_verified in git repos; transcript_inferred otherwise
}

export interface Layer1Summary {
  goal: Tagged<string>;
  status: HandoffStatus;
  modifiedFiles: TaggedFileChange[]; // render caps the list; full list stays here
  activeBlocker: Tagged<string> | null;
  rejectedApproaches: Tagged<string>[];
  nextStep: Tagged<string>;
}

// ---- Layer 2: on-demand evidence (only via get_handoff_details) ----
export interface DiffSnippet {
  path: string;
  staged: boolean;
  patch: string; // redacted, truncated to 4 KB per file
  truncated: boolean;
  source: "git_verified";
}

export interface TestFailure {
  command: string | null;
  output: string; // redacted, last 6 KB
  source: "test_output_observed";
}

export interface Layer2Evidence {
  diffSnippets: DiffSnippet[]; // max 10 files, 24 KB total
  failingTest: TestFailure | null;
  lastAssistantNote: Tagged<string> | null; // redacted, 2 KB; from hook last_assistant_message
}

export interface HandoffState {
  workspace: WorkspaceIdentity;
  capture: CaptureMetadata;
  summary: Layer1Summary;
  evidence: Layer2Evidence;
}

export type Freshness =
  | { kind: "fresh" }
  | { kind: "drifted"; changedPaths: string[] } // same HEAD and branch, files changed
  | { kind: "diverged"; reason: "head" | "branch" | "path" } // HEAD, branch or repo path differs
  | { kind: "unknown" }; // partial confidence
