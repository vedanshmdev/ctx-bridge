import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  COMPRESSED_ROLLOUT_ERROR,
  codexSessionsDir,
  extractPatchPaths,
  findCodexSessionById,
  listCodexSessions,
  parseCodexRollout,
  peekCodexCwd,
} from "../src/core/codex.js";
import { runCapture } from "../src/core/compile.js";
import { summarizeSessions } from "../src/core/sessions.js";
import { makeRepo, rm, tmpDir, write } from "./helpers/repo.js";
import {
  agentEvent,
  assistantItem,
  callOutput,
  execEnd,
  localShellCall,
  patchBody,
  patchCall,
  patchEnd,
  sessionMeta,
  shellCall,
  turnContext,
  userEvent,
  userItem,
  writeRollout,
  type Line,
} from "./helpers/codex.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
const rollout = (lines: Line[], trailing = "", name?: string) => {
  const f = writeRollout(lines, trailing, name);
  dirs.push(path.dirname(f));
  return f;
};

const CWD = process.platform === "win32" ? "C:\\proj" : "/proj";
const abs = (rel: string) => path.join(CWD, rel);

describe("extractPatchPaths", () => {
  test("reads Add / Update / Delete / Move markers, tolerating CRLF and padding", () => {
    const p = patchBody(["Add", "a.ts"], ["Update", "src/b.ts"], ["Delete", "c.ts"], ["Move", "d.ts", "e.ts"]).replace(/\n/g, "\r\n");
    assert.deepEqual(extractPatchPaths(p).sort(), ["a.ts", "c.ts", "d.ts", "e.ts", "src/b.ts"]);
  });
  test("ignores text that merely mentions a patch", () => {
    assert.deepEqual(extractPatchPaths("see *** Update File: x in the docs"), []);
  });
});

describe("parseCodexRollout: session, goal and last note", () => {
  test("reads id and cwd from session_meta, goal from the user_message event, last note from agent_message", async () => {
    const f = rollout([sessionMeta(CWD), userEvent("Add retry logic to the uploader"), agentEvent("first"), agentEvent("All done: retries added.")]);
    const r = await parseCodexRollout(f);
    assert.equal(r.sessionId, "019a0000-0000-7000-8000-000000000001");
    assert.equal(r.cwd, CWD);
    assert.equal(r.goal, "Add retry logic to the uploader");
    assert.equal(r.lastAssistantText, "All done: retries added.");
    assert.equal(r.stats.malformed, 0);
    assert.equal(r.stats.error, null);
  });

  test("injected <environment_context> and AGENTS.md messages are never the goal", async () => {
    const f = rollout([
      sessionMeta(CWD),
      userItem("<environment_context>\n  <cwd>/proj</cwd>\n</environment_context>"),
      userItem("# AGENTS.md instructions for /proj\n\n<INSTRUCTIONS>be nice</INSTRUCTIONS>"),
      userItem("<user_instructions>do things</user_instructions>"),
      userItem("Refactor the parser"),
    ]);
    assert.equal((await parseCodexRollout(f)).goal, "Refactor the parser");
  });

  test("falls back to response_item user messages, and prefers the event when both exist", async () => {
    assert.equal((await parseCodexRollout(rollout([sessionMeta(CWD), userItem("From the item")]))).goal, "From the item");
    assert.equal(
      (await parseCodexRollout(rollout([sessionMeta(CWD), userItem("From the item"), userEvent("From the event")]))).goal,
      "From the event",
    );
  });

  test("the IDE extension's context preamble is stripped down to the actual request", async () => {
    const f = rollout([sessionMeta(CWD), userEvent("# Context from my IDE setup:\n\n## Active file: src/a.ts\n\n## My request for Codex:\nFix the flaky test")]);
    assert.equal((await parseCodexRollout(f)).goal, "Fix the flaky test");
  });

  test("assistant response_item messages count as the last note too", async () => {
    const f = rollout([sessionMeta(CWD), userEvent("goal"), assistantItem("Patched it.")]);
    assert.equal((await parseCodexRollout(f)).lastAssistantText, "Patched it.");
  });

  test("turn_context supplies the cwd when session_meta lacks one; the legacy bare header supplies an id", async () => {
    const f = rollout([{ id: "legacy-id", timestamp: "t", instructions: "x" }, turnContext(CWD), userEvent("goal")]);
    const r = await parseCodexRollout(f);
    assert.equal(r.sessionId, "legacy-id");
    assert.equal(r.cwd, CWD);
  });

  test("secrets are redacted in the goal and the last note", async () => {
    const f = rollout([sessionMeta(CWD), userEvent("use token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 to deploy"), agentEvent("password=hunter2hunter2 was set")]);
    const r = await parseCodexRollout(f);
    assert.ok(!r.goal!.includes("ghp_abcdefgh"));
    assert.ok(!r.lastAssistantText!.includes("hunter2"));
  });

  test("unknown record types and payload-less lines are skipped without error", async () => {
    const f = rollout([sessionMeta(CWD), { type: "mystery", payload: { x: 1 } }, { type: "event_msg" }, 42 as unknown as object, userEvent("goal")]);
    const r = await parseCodexRollout(f);
    assert.equal(r.goal, "goal");
    assert.equal(r.stats.error, null);
  });
});

describe("parseCodexRollout: edits", () => {
  test("apply_patch as its own tool: Add/Update/Delete/Move targets, resolved against the session cwd", async () => {
    const f = rollout([
      sessionMeta(CWD),
      patchCall("c1", patchBody(["Add", "src/new.ts"], ["Update", "src/old.ts"], ["Delete", "gone.ts"], ["Move", "from.ts", "to.ts"])),
      callOutput("c1", "Success. Updated the following files:\nA src/new.ts", "custom_tool_call_output"),
    ]);
    const r = await parseCodexRollout(f);
    assert.deepEqual(r.editedPaths.sort(), ["src/new.ts", "src/old.ts", "gone.ts", "from.ts", "to.ts"].map(abs).sort());
  });

  test("absolute patch paths are kept as written", async () => {
    const a = path.join(CWD, "x", "y.ts");
    const f = rollout([sessionMeta(CWD), patchCall("c1", patchBody(["Update", a]))]);
    assert.deepEqual((await parseCodexRollout(f)).editedPaths, [a]);
  });

  test("apply_patch inside a shell command (heredoc) is recognised", async () => {
    const script = `apply_patch <<'EOF'\n${patchBody(["Update", "lib/z.ts"])}EOF`;
    const f = rollout([sessionMeta(CWD), shellCall("c1", ["bash", "-lc", script]), callOutput("c1", "Exit code: 0\nWall time: 0.1 seconds\nOutput:\nDone!")]);
    assert.deepEqual((await parseCodexRollout(f)).editedPaths, [abs("lib/z.ts")]);
  });

  test("patch_apply_end changes are recorded and de-duplicated against the tool call", async () => {
    const f = rollout([
      sessionMeta(CWD),
      patchCall("c1", patchBody(["Update", "a.ts"])),
      patchEnd("c1", { [abs("a.ts")]: { type: "update" }, [abs("b.ts")]: { type: "add" } }),
    ]);
    assert.deepEqual((await parseCodexRollout(f)).editedPaths.sort(), [abs("a.ts"), abs("b.ts")].sort());
  });

  test("a failed patch changed nothing: success=false, a non-zero exit, or a verification failure", async () => {
    const f = rollout([
      sessionMeta(CWD),
      patchCall("ok", patchBody(["Update", "kept.ts"])),
      callOutput("ok", "Success.", "custom_tool_call_output"),
      patchCall("f1", patchBody(["Update", "failed-event.ts"])),
      patchEnd("f1", {}, false),
      patchCall("f2", patchBody(["Update", "failed-exit.ts"])),
      callOutput("f2", { output: "boom", metadata: { exit_code: 1 } }, "custom_tool_call_output"),
      patchCall("f3", patchBody(["Update", "failed-verify.ts"])),
      callOutput("f3", "apply_patch verification failed: Failed to find expected lines", "custom_tool_call_output"),
    ]);
    assert.deepEqual((await parseCodexRollout(f)).editedPaths, [abs("kept.ts")]);
  });

  test("an edit whose result has not been flushed yet is kept", async () => {
    const f = rollout([sessionMeta(CWD), patchCall("c1", patchBody(["Update", "pending.ts"]))]);
    assert.deepEqual((await parseCodexRollout(f)).editedPaths, [abs("pending.ts")]);
  });
});

describe("parseCodexRollout: failing tests", () => {
  const FAIL_OUT = "Exit code: 1\nWall time: 1.2 seconds\nOutput:\n# tests 3\n# pass 2\n# fail 1\nnot ok 3 - parses\n  AssertionError: expected 1 to equal 2";

  test("shell_command with `command` (string): a failing run is captured with its output", async () => {
    const f = rollout([sessionMeta(CWD), shellCall("t1", "npm test"), callOutput("t1", FAIL_OUT)]);
    const r = await parseCodexRollout(f);
    assert.equal(r.failingTest?.command, "npm test");
    assert.match(r.failingTest!.output, /not ok 3 - parses/);
  });

  test("exec_command with `cmd`, and an argv array unwrapped from bash -lc", async () => {
    const a = await parseCodexRollout(rollout([sessionMeta(CWD), shellCall("t1", "pytest -x", { name: "exec_command", argKey: "cmd" }), callOutput("t1", "Exit code: 1\nOutput:\n1 failed")]));
    assert.equal(a.failingTest?.command, "pytest -x");
    const b = await parseCodexRollout(rollout([sessionMeta(CWD), shellCall("t1", ["bash", "-lc", "cargo test"]), callOutput("t1", "Exit code: 101\nOutput:\ntest result: FAILED")]));
    assert.equal(b.failingTest?.command, "cargo test");
  });

  test("a JSON-wrapped output reports its exit code in metadata", async () => {
    const out = JSON.stringify({ output: "boom, nothing recognisable here", metadata: { exit_code: 2, duration_seconds: 0.4 } });
    const r = await parseCodexRollout(rollout([sessionMeta(CWD), shellCall("t1", "npm test"), callOutput("t1", out)]));
    assert.match(r.failingTest!.output, /boom/);
  });

  test("the latest run wins: a later pass clears an earlier failure", async () => {
    const f = rollout([
      sessionMeta(CWD),
      shellCall("t1", "npm test"), callOutput("t1", FAIL_OUT),
      shellCall("t2", "npm test"), callOutput("t2", "Exit code: 0\nWall time: 1 seconds\nOutput:\n# tests 3\n# pass 3\n# fail 0"),
    ]);
    assert.equal((await parseCodexRollout(f)).failingTest, null);
  });

  test("exit 0 with unmistakable failure text (a piped runner) still counts as failing", async () => {
    const f = rollout([sessionMeta(CWD), shellCall("t1", "npm test | tee log"), callOutput("t1", "Exit code: 0\nOutput:\n# fail 2\nnot ok 1 - x")]);
    assert.ok((await parseCodexRollout(f)).failingTest);
  });

  test("non-test commands are never recorded as test runs", async () => {
    const f = rollout([sessionMeta(CWD), shellCall("c1", "ls -la"), callOutput("c1", "Exit code: 1\nOutput:\nls: no such file")]);
    assert.equal((await parseCodexRollout(f)).failingTest, null);
  });

  test("local_shell_call is understood", async () => {
    const f = rollout([sessionMeta(CWD), localShellCall("t1", ["bash", "-lc", "go test ./..."]), callOutput("t1", "Exit code: 1\nOutput:\nFAIL\tpkg")]);
    assert.equal((await parseCodexRollout(f)).failingTest?.command, "go test ./...");
  });

  test("exec_command_end resolves a pending call by call_id, using its own exit code", async () => {
    const f = rollout([sessionMeta(CWD), shellCall("t1", "npm test"), execEnd("t1", ["bash", "-lc", "npm test"], 1, "# fail 1\nnot ok 1 - a")]);
    const r = await parseCodexRollout(f);
    assert.equal(r.failingTest?.command, "npm test");
  });

  test("the call output and exec_command_end for the same call are not double counted", async () => {
    const f = rollout([
      sessionMeta(CWD),
      shellCall("t1", "npm test"), callOutput("t1", "Exit code: 0\nOutput:\nall good"),
      execEnd("t1", ["bash", "-lc", "npm test"], 1, "# fail 1"), // late, already resolved: must not flip the result
    ]);
    assert.equal((await parseCodexRollout(f)).failingTest, null);
  });

  test("exec_command_end for a test whose call was never seen (windowed tail) is judged directly", async () => {
    const f = rollout([sessionMeta(CWD), execEnd("orphan", ["npm", "test"], 1, "# fail 1\nnot ok 1 - a")]);
    assert.match((await parseCodexRollout(f)).failingTest!.output, /not ok 1/);
  });

  test("secrets in the failing output are redacted", async () => {
    const f = rollout([sessionMeta(CWD), shellCall("t1", "npm test"), callOutput("t1", "Exit code: 1\nOutput:\n1 failed\napi_key=sk-abcdefghijklmnopqrstuvwxyz0123456789")]);
    const r = await parseCodexRollout(f);
    assert.ok(!r.failingTest!.output.includes("sk-abcdefgh"));
  });
});

describe("parseCodexRollout: robustness", () => {
  test("a half-written final line is skipped and counted", async () => {
    const f = rollout([sessionMeta(CWD), userEvent("goal")], '{"type":"event_msg","payload":{"type":"agent_mess');
    const r = await parseCodexRollout(f);
    assert.equal(r.goal, "goal");
    assert.equal(r.stats.malformed, 1);
  });

  test("handles a UTF-8 BOM and CRLF line endings", async () => {
    const f = rollout([]);
    fs.writeFileSync(f, "\ufeff" + [sessionMeta(CWD), userEvent("goal")].map((l) => JSON.stringify(l)).join("\r\n") + "\r\n");
    const r = await parseCodexRollout(f);
    assert.equal(r.goal, "goal");
    assert.equal(r.cwd, CWD);
  });

  test("a missing file yields an empty result with the error recorded, never a throw", async () => {
    const r = await parseCodexRollout(path.join(tmpDir(), "nope.jsonl"));
    assert.ok(r.stats.error);
    assert.equal(r.goal, null);
  });

  test("a .jsonl.zst rollout is reported as unsupported, not parsed as garbage", async () => {
    const f = rollout([], "", "rollout-2026-12-14T10-00-00-019a0000-0000-7000-8000-000000000009.jsonl.zst");
    fs.writeFileSync(f, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
    const r = await parseCodexRollout(f);
    assert.equal(r.stats.error, COMPRESSED_ROLLOUT_ERROR);
  });

  test("huge files are windowed: the head supplies the goal, the tail supplies edits and tests", async () => {
    const filler = Array.from({ length: 300 }, (_, i) => agentEvent(`filler message number ${i} `.repeat(4)));
    const f = rollout([
      sessionMeta(CWD), userEvent("The original goal"),
      patchCall("early", patchBody(["Update", "early-only-in-middle.ts"])),
      ...filler,
      patchCall("late", patchBody(["Update", "late.ts"])),
      shellCall("t1", "npm test"), callOutput("t1", "Exit code: 1\nOutput:\n1 failed"),
    ]);
    const r = await parseCodexRollout(f, { maxBytes: 8 * 1024, headBytes: 1024 });
    assert.equal(r.stats.windowed, true);
    assert.equal(r.goal, "The original goal");
    assert.equal(r.cwd, CWD);
    assert.ok(r.editedPaths.includes(abs("late.ts")));
    assert.ok(!r.editedPaths.includes(abs("early-only-in-middle.ts")));
    assert.ok(r.failingTest);
  });
});

describe("codex session discovery", () => {
  const UUID = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;

  /** Fake ~/.codex/sessions/YYYY/MM/DD tree: [day, uuid, cwd, ageSeconds, prompt, extension]. */
  function fakeSessions(items: Array<[string, number, string | null, number, string, string?]>): string {
    const root = tmpDir("ctxb-cxs-");
    dirs.push(root);
    const now = Date.now();
    for (const [day, n, cwd, age, prompt, ext = ".jsonl"] of items) {
      const dir = path.join(root, ...day.split("-"));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `rollout-${day}T10-00-00-${UUID(n)}${ext}`);
      const lines = cwd === null ? [{ type: "event_msg", payload: { type: "token_count" } }] : [sessionMeta(cwd, UUID(n)), userEvent(prompt)];
      fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      const t = new Date(now - age * 1000);
      fs.utimesSync(file, t, t);
    }
    return root;
  }

  test("codexSessionsDir honours CODEX_HOME", () => {
    assert.equal(codexSessionsDir({ CODEX_HOME: "/x/cx" } as NodeJS.ProcessEnv), path.join("/x/cx", "sessions"));
    assert.match(codexSessionsDir({} as NodeJS.ProcessEnv), /\.codex[\\/]sessions$/);
  });

  test("lists only sessions recorded inside the repo, newest first, with the uuid as id", () => {
    const root = fakeSessions([
      ["2026-12-12", 1, CWD, 300, "older"],
      ["2026-12-14", 2, path.join(CWD, "sub"), 10, "newer, in a subfolder"],
      ["2026-12-13", 3, path.join(path.dirname(CWD), "other"), 5, "another project"],
      ["2026-12-13", 4, null, 1, "no cwd recorded"],
    ]);
    const list = listCodexSessions(CWD, { sessionsDir: root });
    assert.deepEqual(list.map((s) => s.id), [UUID(2), UUID(1)]);
    assert.equal(list[0]!.cwd, path.join(CWD, "sub"));
  });

  test("respects the limit, skips compressed rollouts and unrelated files", () => {
    const root = fakeSessions([
      ["2026-12-14", 1, CWD, 30, "a"],
      ["2026-12-14", 2, CWD, 20, "b"],
      ["2026-12-14", 3, CWD, 10, "c", ".jsonl.zst"],
    ]);
    fs.writeFileSync(path.join(root, "2026", "12", "14", "notes.txt"), "x");
    assert.deepEqual(listCodexSessions(CWD, { sessionsDir: root, limit: 1 }).map((s) => s.id), [UUID(2)]);
    assert.deepEqual(listCodexSessions(CWD, { sessionsDir: root }).map((s) => s.id), [UUID(2), UUID(1)]);
  });

  test("an absent sessions directory is an empty list", () => {
    assert.deepEqual(listCodexSessions(CWD, { sessionsDir: path.join(tmpDir(), "missing") }), []);
  });

  test("findCodexSessionById matches the uuid or the file name, ignores the cwd, and rejects path-like ids", () => {
    const root = fakeSessions([["2026-12-14", 7, "C:\\elsewhere", 10, "x"], ["2026-12-14", 8, CWD, 10, "y", ".jsonl.zst"]]);
    assert.equal(findCodexSessionById(UUID(7), root)?.cwd, "C:\\elsewhere");
    assert.equal(findCodexSessionById(`rollout-2026-12-14T10-00-00-${UUID(7)}`, root)?.id, UUID(7));
    assert.ok(findCodexSessionById(UUID(8), root)!.file.endsWith(".zst")); // found, so the CLI can explain why it cannot be read
    assert.equal(findCodexSessionById("../etc/passwd", root), null);
    assert.equal(findCodexSessionById(UUID(99), root), null);
  });

  test("peekCodexCwd finds the cwd even when the first line is far larger than the peek window", () => {
    const f = rollout([]);
    const big = JSON.stringify({ type: "session_meta", payload: { id: "i", cwd: CWD, base_instructions: "x".repeat(400 * 1024) } });
    fs.writeFileSync(f, big + "\n" + JSON.stringify(userEvent("g")) + "\n");
    assert.equal(peekCodexCwd(f), CWD);
  });

  test("peekCodexCwd returns null for a rollout without one", () => {
    assert.equal(peekCodexCwd(rollout([{ type: "event_msg", payload: { type: "token_count" } }])), null);
  });

  test("summarizeSessions(…, 'codex') previews each session's goal", async () => {
    const root = fakeSessions([["2026-12-14", 1, CWD, 10, "Build the importer"]]);
    const rows = await summarizeSessions(listCodexSessions(CWD, { sessionsDir: root }), "codex");
    assert.equal(rows[0]!.goal, "Build the importer");
  });
});

describe("capture from a Codex rollout", () => {
  test("runCapture with agent=codex parses the rollout and tags the facts correctly", async () => {
    const repo = makeRepo();
    dirs.push(repo);
    write(repo, "a.txt", "changed\n");
    const f = rollout([
      sessionMeta(repo),
      userEvent("Make a.txt louder"),
      patchCall("p1", patchBody(["Update", "a.txt"])),
      shellCall("t1", "npm test"),
      callOutput("t1", "Exit code: 1\nOutput:\n# fail 1\nnot ok 1 - loud"),
      agentEvent("Tests still failing."),
    ]);
    const { state } = await runCapture({ cwd: repo, agent: "codex", trigger: "rescue", sessionId: "s1", transcriptPath: f }, { dryRun: true });
    assert.equal(state.capture.sourceAgent, "codex");
    assert.equal(state.summary.goal.value, "Make a.txt louder");
    assert.equal(state.summary.goal.source, "transcript_inferred");
    assert.equal(state.evidence.failingTest?.source, "test_output_observed");
    assert.match(state.evidence.failingTest!.output, /not ok 1 - loud/);
    assert.equal(state.evidence.lastAssistantNote?.value, "Tests still failing.");
    assert.deepEqual(state.summary.modifiedFiles.map((x) => x.path), ["a.txt"]);
    assert.equal(state.summary.modifiedFiles[0]!.source, "git_verified");
  });

  test("an unreadable (compressed) rollout degrades to a git-only capture instead of failing", async () => {
    const repo = makeRepo();
    dirs.push(repo);
    write(repo, "a.txt", "changed\n");
    const f = rollout([], "", "rollout-2026-12-14T10-00-00-019a0000-0000-7000-8000-000000000009.jsonl.zst");
    fs.writeFileSync(f, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
    const { state } = await runCapture({ cwd: repo, agent: "codex", trigger: "rescue", sessionId: null, transcriptPath: f }, { dryRun: true });
    assert.deepEqual(state.summary.modifiedFiles.map((x) => x.path), ["a.txt"]);
    assert.equal(state.evidence.failingTest, null);
  });
});
