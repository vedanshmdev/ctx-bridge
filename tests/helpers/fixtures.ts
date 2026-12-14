import type { HandoffState } from "../../src/core/schema.js";

export function makeState(over: { seq?: number; goal?: string; files?: number } = {}): HandoffState {
  const files = Array.from({ length: over.files ?? 2 }, (_, i) => ({
    path: `src/file${i}.ts`,
    change: "modified" as const,
    staged: i % 2 === 0,
    source: "git_verified" as const,
  }));
  return {
    workspace: {
      canonicalRepoPath: "c:/proj/demo",
      isGitRepo: true,
      branch: "main",
      baseCommitSha: "3b36db8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      workspaceFingerprint: "f".repeat(64),
      dirtyFileHashes: {},
      confidence: "verified",
    },
    capture: {
      schemaVersion: "1",
      sourceAgent: "claude-code",
      sourceSessionId: "sess-1",
      triggerEvent: "Stop",
      capturedAt: "2026-12-14T10:30:00.000Z",
      captureSeq: over.seq ?? 1,
    },
    summary: {
      goal: { value: over.goal ?? "Implement the store", source: "transcript_inferred" },
      status: "in_progress",
      modifiedFiles: files,
      activeBlocker: { value: "tsc fails in store.ts", source: "test_output_observed" },
      rejectedApproaches: [{ value: "SQLite (violates zero-infra)", source: "agent_recorded" }],
      nextStep: { value: "Add tests for the lock", source: "agent_recorded" },
    },
    evidence: { diffSnippets: [], failingTest: null, lastAssistantNote: null },
  };
}
