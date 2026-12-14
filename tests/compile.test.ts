import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { UNKNOWN_GOAL, mergeStates, pickTagged, runCapture, type Fresh } from "../src/core/compile.js";
import { readState } from "../src/core/store.js";
import type { Tagged } from "../src/core/schema.js";
import { makeState } from "./helpers/fixtures.js";
import { assistantText, toolResult, toolUse, userText, writeTranscript } from "./helpers/transcript.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";

const inferred = (v: string): Tagged<string> => ({ value: v, source: "transcript_inferred" });
const agent = (v: string): Tagged<string> => ({ value: v, source: "agent_recorded" });

function makeFresh(over: Partial<Fresh> & { session?: string | null; sha?: string | null } = {}): Fresh {
  const base = makeState();
  return {
    workspace: { ...base.workspace, baseCommitSha: over.sha === undefined ? base.workspace.baseCommitSha : over.sha },
    capture: { sourceAgent: "claude-code", sourceSessionId: over.session === undefined ? "sess-1" : over.session, triggerEvent: "Stop", capturedAt: "2026-12-14T11:00:00.000Z" },
    status: "in_progress",
    diffSnippets: [],
    nextStep: inferred("Continue toward the goal"),
    rejectedApproaches: [],
    ...over,
  };
}

/** A stored state in the same context (session sess-1, same sha) with the given agent-recorded fields. */
function stored(over: { goal?: Tagged<string>; next?: Tagged<string>; blocker?: Tagged<string> | null; rejected?: Tagged<string>[]; seq?: number } = {}) {
  const s = makeState({ seq: over.seq ?? 4 });
  s.summary.goal = over.goal ?? agent("Agent-recorded goal");
  s.summary.nextStep = over.next ?? agent("Agent-recorded next step");
  s.summary.activeBlocker = over.blocker === undefined ? agent("Agent-recorded blocker") : over.blocker;
  s.summary.rejectedApproaches = over.rejected ?? [agent("tried X")];
  return s;
}

describe("pickTagged", () => {
  test("no existing: incoming wins", () => assert.deepEqual(pickTagged(null, inferred("a"), true), inferred("a")));
  test("different context: incoming wins even over agent_recorded", () =>
    assert.deepEqual(pickTagged(agent("old"), inferred("new"), false), inferred("new")));
  test("same context: weaker incoming cannot replace agent_recorded", () =>
    assert.deepEqual(pickTagged(agent("old"), inferred("new"), true), agent("old")));
  test("same context: equal trust replaces", () => assert.deepEqual(pickTagged(agent("old"), agent("new"), true), agent("new")));
  test("same context: observed outranks agent_recorded", () => {
    const obs: Tagged<string> = { value: "o", source: "test_output_observed" };
    assert.deepEqual(pickTagged(agent("old"), obs, true), obs);
  });
  test("never promotes: inferred cannot replace observed", () => {
    const obs: Tagged<string> = { value: "o", source: "test_output_observed" };
    assert.deepEqual(pickTagged(obs, inferred("guess"), true), obs);
  });
  test("incoming null clears inferred but keeps agent_recorded", () => {
    assert.equal(pickTagged(inferred("b"), null, true), null);
    assert.deepEqual(pickTagged(agent("b"), null, true), agent("b"));
  });
  test("incoming null in a different context clears everything", () => assert.equal(pickTagged(agent("b"), null, false), null));
});

describe("mergeStates", () => {
  test("first capture: seq 1, defaults for unknown fields", () => {
    const m = mergeStates(null, makeFresh());
    assert.equal(m.capture.captureSeq, 1);
    assert.equal(m.summary.goal.value, UNKNOWN_GOAL);
    assert.equal(m.summary.activeBlocker, null);
    assert.deepEqual(m.summary.modifiedFiles, []);
    assert.equal(m.evidence.failingTest, null);
  });

  test("captureSeq increments from the stored value", () => {
    assert.equal(mergeStates(stored({ seq: 7 }), makeFresh()).capture.captureSeq, 8);
  });

  test("same session + same HEAD: agent_recorded goal, nextStep, blocker and rejected survive an inferred capture", () => {
    const m = mergeStates(stored(), makeFresh({ goal: inferred("first user prompt"), blocker: null }));
    assert.deepEqual(m.summary.goal, agent("Agent-recorded goal"));
    assert.deepEqual(m.summary.nextStep, agent("Agent-recorded next step"));
    assert.deepEqual(m.summary.activeBlocker, agent("Agent-recorded blocker"));
    assert.deepEqual(m.summary.rejectedApproaches, [agent("tried X")]);
  });

  test("a new agent_recorded value replaces the stored agent_recorded value", () => {
    const m = mergeStates(stored(), makeFresh({ goal: agent("Updated goal"), nextStep: agent("Updated next") }));
    assert.equal(m.summary.goal.value, "Updated goal");
    assert.equal(m.summary.nextStep.value, "Updated next");
  });

  test("different session: inferred values replace agent_recorded ones", () => {
    const m = mergeStates(stored(), makeFresh({ session: "sess-2", goal: inferred("new prompt"), blocker: null }));
    assert.equal(m.summary.goal.value, "new prompt");
    assert.equal(m.summary.nextStep.source, "transcript_inferred");
    assert.equal(m.summary.activeBlocker, null);
    assert.deepEqual(m.summary.rejectedApproaches, []);
  });

  test("HEAD changed: agent_recorded values are replaced", () => {
    const m = mergeStates(stored(), makeFresh({ sha: "b".repeat(40), goal: inferred("g2") }));
    assert.equal(m.summary.goal.value, "g2");
    assert.equal(m.summary.nextStep.source, "transcript_inferred");
  });

  test("an inferred blocker is cleared when the failing test is gone", () => {
    const m = mergeStates(stored({ blocker: inferred("Tests failing") }), makeFresh({ blocker: null }));
    assert.equal(m.summary.activeBlocker, null);
  });

  test("unknown (undefined) fields keep stored values even across sessions", () => {
    const old = stored();
    old.evidence.failingTest = { command: "npm test", output: "boom", source: "test_output_observed" };
    old.evidence.lastAssistantNote = inferred("last words");
    old.summary.modifiedFiles = [{ path: "kept.ts", change: "modified", staged: false, source: "transcript_inferred" }];
    const m = mergeStates(old, makeFresh({ session: null }));
    assert.deepEqual(m.summary.goal, agent("Agent-recorded goal"));
    assert.deepEqual(m.summary.activeBlocker, agent("Agent-recorded blocker"));
    assert.equal(m.evidence.failingTest?.output, "boom");
    assert.equal(m.evidence.lastAssistantNote?.value, "last words");
    assert.equal(m.summary.modifiedFiles[0]?.path, "kept.ts");
  });

  test("observed null clears stored failing test and note", () => {
    const old = stored();
    old.evidence.failingTest = { command: "npm test", output: "boom", source: "test_output_observed" };
    const m = mergeStates(old, makeFresh({ failingTest: null, lastNote: null }));
    assert.equal(m.evidence.failingTest, null);
    assert.equal(m.evidence.lastAssistantNote, null);
  });

  test("git-derived fields are always overwritten", () => {
    const old = stored();
    old.summary.modifiedFiles = [{ path: "old.ts", change: "modified", staged: false, source: "git_verified" }];
    old.evidence.diffSnippets = [{ path: "old.ts", staged: false, patch: "old", truncated: false, source: "git_verified" }];
    const files = [{ path: "new.ts", change: "added" as const, staged: true, source: "git_verified" as const }];
    const m = mergeStates(old, makeFresh({ modifiedFiles: files, diffSnippets: [] }));
    assert.deepEqual(m.summary.modifiedFiles, files);
    assert.deepEqual(m.evidence.diffSnippets, []);
    assert.equal(m.workspace.baseCommitSha, makeState().workspace.baseCommitSha);
  });

  test("rejectedApproaches: agent_recorded kept, new ones appended, no duplicates", () => {
    const m = mergeStates(stored({ rejected: [agent("tried X"), inferred("guess")] }), makeFresh({ rejectedApproaches: [agent("tried X"), agent("tried Y")] }));
    assert.deepEqual(m.summary.rejectedApproaches.map((r) => r.value), ["tried X", "tried Y"]);
  });
});

describe("runCapture", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
  const track = <T extends string>(d: T) => { dirs.push(d); return d; };
  const transcript = (lines: Parameters<typeof writeTranscript>[0]) => { const f = writeTranscript(lines); dirs.push(path.dirname(f)); return f; };

  test("git repo + transcript: git-verified files, inferred goal, failing test, redacted note", async () => {
    const d = track(makeRepo());
    write(d, "a.txt", "changed\n");
    const t = transcript([
      userText("Fix the parser"),
      toolUse("t1", "Bash", { command: "npm test" }),
      toolResult("t1", "Exit code 1\nnot ok 1 - parser breaks", true),
      assistantText("done, key is password=hunter2hunter2"),
    ]);
    const { state, written } = await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t });
    assert.equal(written, true);
    assert.equal(state.workspace.confidence, "verified");
    assert.deepEqual(state.summary.modifiedFiles.map((f) => [f.path, f.source]), [["a.txt", "git_verified"]]);
    assert.deepEqual(state.summary.goal, inferred("Fix the parser"));
    assert.equal(state.evidence.failingTest?.source, "test_output_observed");
    assert.match(state.summary.activeBlocker!.value, /Tests failing \(npm test\): not ok 1/);
    assert.match(state.summary.nextStep.value, /Fix failing tests/);
    assert.equal(state.evidence.diffSnippets.length, 1);
    assert.ok(!state.evidence.lastAssistantNote!.value.includes("hunter2"));
    assert.deepEqual(readState(d).state, state);
  });

  test("hook last_assistant_message wins over the transcript's last text", async () => {
    const d = track(makeRepo());
    const t = transcript([userText("g"), assistantText("older text")]);
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t, lastMessage: "fresh from hook" });
    assert.equal(state.evidence.lastAssistantNote?.value, "fresh from hook");
  });

  test("no transcript: git facts captured, goal unknown, nothing invented", async () => {
    const d = track(makeRepo());
    write(d, "a.txt", "x\n");
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "manual" });
    assert.equal(state.summary.goal.value, UNKNOWN_GOAL);
    assert.equal(state.summary.modifiedFiles.length, 1);
    assert.equal(state.evidence.failingTest, null);
  });

  test("a second capture keeps the stored goal when no transcript is given, and bumps seq", async () => {
    const d = track(makeRepo());
    const t = transcript([userText("Original goal")]);
    await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t });
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "manual" });
    assert.equal(state.summary.goal.value, "Original goal");
    assert.equal(state.capture.captureSeq, 2);
  });

  test("a passing test run after a failing one clears the blocker", async () => {
    const d = track(makeRepo());
    const fail = transcript([userText("g"), toolUse("t1", "Bash", { command: "npm test" }), toolResult("t1", "# fail 2", true)]);
    await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: fail, sessionId: "s" });
    const pass = transcript([userText("g"), toolUse("t1", "Bash", { command: "npm test" }), toolResult("t1", "# fail 0")]);
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: pass, sessionId: "s" });
    assert.equal(state.summary.activeBlocker, null);
    assert.equal(state.evidence.failingTest, null);
  });

  test("partial mode (no git): files from transcript edits, tagged transcript_inferred", async () => {
    const d = track(tmpDir());
    write(d, "src/a.ts", "a");
    const t = transcript([userText("Do it"), toolUse("1", "Write", { file_path: path.join(d, "src", "a.ts") })]);
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t });
    assert.equal(state.workspace.confidence, "partial");
    assert.equal(state.workspace.isGitRepo, false);
    assert.equal(state.workspace.baseCommitSha, null);
    assert.equal(state.workspace.branch, null);
    assert.deepEqual(state.summary.modifiedFiles.map((f) => [f.path, f.source]), [["src/a.ts", "transcript_inferred"]]);
    assert.deepEqual(state.evidence.diffSnippets, []);
  });

  test("partial mode without a transcript keeps the stored file list", async () => {
    const d = track(tmpDir());
    write(d, "a.ts", "a");
    const t = transcript([userText("g"), toolUse("1", "Edit", { file_path: path.join(d, "a.ts") })]);
    await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t });
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "manual" });
    assert.deepEqual(state.summary.modifiedFiles.map((f) => f.path), ["a.ts"]);
  });

  test("unreadable/missing transcript file degrades to git-only", async () => {
    const d = track(makeRepo());
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: path.join(d, "missing.jsonl") });
    assert.equal(state.summary.goal.value, UNKNOWN_GOAL);
  });

  test("dry run writes nothing", async () => {
    const d = track(makeRepo());
    const r = await runCapture({ cwd: d, agent: "claude-code", trigger: "manual" }, { dryRun: true });
    assert.equal(r.written, false);
    assert.equal(readState(d).state, null);
  });

  test("concurrent in-process captures never reuse a captureSeq", async () => {
    const d = track(makeRepo());
    const results = await Promise.all(Array.from({ length: 6 }, () => runCapture({ cwd: d, agent: "claude-code", trigger: "manual" })));
    assert.deepEqual(results.map((r) => r.state.capture.captureSeq).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  });

  test("detached HEAD and drifted repo still capture", async () => {
    const d = track(makeRepo());
    git(d, "checkout", "-q", "--detach");
    const { state } = await runCapture({ cwd: d, agent: "claude-code", trigger: "manual" });
    assert.equal(state.workspace.branch, null);
    assert.equal(state.workspace.confidence, "verified");
  });
});
