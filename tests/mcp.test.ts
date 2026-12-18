import { test, describe, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { agentFromClientName, createServer, normalizeRelPath, selectDetails } from "../src/mcp/server.js";
import { runCapture } from "../src/core/compile.js";
import { clearState, ctxPaths, handoffInSync, readState, writeState } from "../src/core/store.js";
import type { Layer2Evidence } from "../src/core/schema.js";
import { ensureBuilt } from "./helpers/build.js";
import { makeState } from "./helpers/fixtures.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";
import { assistantText, toolResult, toolUse, userText, writeTranscript } from "./helpers/transcript.js";

// ---- harness ------------------------------------------------------------

interface ToolResult { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> }

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (dirs.length) rm(dirs.pop()!);
});
const repo = () => { const d = makeRepo(); dirs.push(d); return d; };
const transcript = (lines: Parameters<typeof writeTranscript>[0]) => { const f = writeTranscript(lines); dirs.push(path.dirname(f)); return f; };

async function connect(o: { defaultCwd?: string; clientName?: string } = {}) {
  const server = createServer({ defaultCwd: o.defaultCwd });
  const client = new Client({ name: o.clientName ?? "claude-code", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  closers.push(async () => { await client.close(); await server.close(); });
  return {
    client,
    call: async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as unknown as ToolResult,
    /** Calls that the SDK may reject at the protocol level (invalid params) as well as via isError. */
    attempt: async (name: string, args: Record<string, unknown>): Promise<{ rejected: boolean; result?: ToolResult }> => {
      try { return { rejected: false, result: (await client.callTool({ name, arguments: args })) as unknown as ToolResult }; }
      catch { return { rejected: true }; }
    },
  };
}

const text = (r: ToolResult) => r.content.map((c) => c.text ?? "").join("");
const sc = (r: ToolResult) => r.structuredContent as Record<string, any>;

/** A repo with a captured state: an inferred goal, a failing test, two modified files with diffs, and a note. */
async function capturedRepo() {
  const d = repo();
  write(d, "a.txt", "alpha\nunique-diff-line-xyz\n");
  write(d, "b.txt", "bravo\nsecond file change\n");
  const t = transcript([
    userText("Ship the MCP server"),
    toolUse("t1", "Bash", { command: "npm test" }),
    toolResult("t1", "Exit code 1\nnot ok 1 - mcp broke\n  deep-detail-line-qrs", true),
    assistantText("last words from the agent"),
  ]);
  await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", sessionId: "sess-1", transcriptPath: t });
  return d;
}

const evidence = (over: Partial<Layer2Evidence> = {}): Layer2Evidence => ({ diffSnippets: [], failingTest: null, lastAssistantNote: null, ...over });
const snippet = (p: string, patch: string, truncated = false) => ({ path: p, staged: false, patch, truncated, source: "git_verified" as const });

// ---- pure helpers -------------------------------------------------------

describe("selectDetails (pure)", () => {
  const ev = evidence({
    failingTest: { command: "npm test", output: "F".repeat(100), source: "test_output_observed" },
    diffSnippets: [snippet("a.ts", "A".repeat(100)), snippet("b.ts", "B".repeat(100))],
    lastAssistantNote: { value: "N".repeat(100), source: "transcript_inferred" },
  });

  test("sections return only what was asked for", () => {
    assert.deepEqual(Object.keys(selectDetails(ev, { section: "diffs" })).sort(), ["diffSnippets", "truncated"]);
    assert.deepEqual(Object.keys(selectDetails(ev, { section: "failing_test" })).sort(), ["failingTest", "truncated"]);
    assert.deepEqual(Object.keys(selectDetails(ev, { section: "last_note" })).sort(), ["lastAssistantNote", "truncated"]);
    assert.deepEqual(Object.keys(selectDetails(ev, { section: "all" })).sort(), ["diffSnippets", "failingTest", "lastAssistantNote", "truncated"]);
  });

  test("everything fits: nothing is cut", () => {
    const r = selectDetails(ev, { section: "all", maxChars: 1000 });
    assert.equal(r.truncated, false);
    assert.equal(r.failingTest?.output.length, 100);
  });

  test("budget is spent in order: failing test, then diffs, then note; failing test keeps its END, diffs their START", () => {
    const e = evidence({
      failingTest: { command: null, output: "0123456789", source: "test_output_observed" },
      diffSnippets: [snippet("a.ts", "abcdefghij")],
      lastAssistantNote: { value: "NOTE", source: "agent_recorded" },
    });
    const r = selectDetails(e, { section: "all", maxChars: 15 });
    assert.equal(r.failingTest?.output, "0123456789");
    assert.equal(r.diffSnippets?.[0]?.patch, "abcde");
    assert.equal(r.diffSnippets?.[0]?.truncated, true);
    assert.equal(r.lastAssistantNote?.value, "");
    assert.equal(r.truncated, true);
    const cut = selectDetails(e, { section: "failing_test", maxChars: 4 });
    assert.equal(cut.failingTest?.output, "6789");
  });

  test("snippets beyond the budget are omitted and flagged", () => {
    const r = selectDetails(evidence({ diffSnippets: [snippet("a", "x".repeat(10)), snippet("b", "y".repeat(10)), snippet("c", "z".repeat(10))] }), { section: "diffs", maxChars: 10 });
    assert.deepEqual(r.diffSnippets?.map((d) => d.path), ["a"]);
    assert.equal(r.truncated, true);
  });

  test("an already-truncated snippet stays flagged even when the budget is ample", () => {
    const r = selectDetails(evidence({ diffSnippets: [snippet("a", "x", true)] }), { section: "diffs" });
    assert.equal(r.diffSnippets?.[0]?.truncated, true);
    assert.equal(r.truncated, false); // the response itself was not cut
  });

  test("maxChars: default 8000, hard cap 24000, never negative", () => {
    const big = evidence({ diffSnippets: Array.from({ length: 10 }, (_, i) => snippet(`f${i}`, "x".repeat(4096))) });
    const len = (r: ReturnType<typeof selectDetails>) => (r.diffSnippets ?? []).reduce((n, d) => n + d.patch.length, 0);
    assert.equal(len(selectDetails(big, { section: "diffs" })), 8000);
    assert.equal(len(selectDetails(big, { section: "diffs", maxChars: 1_000_000 })), 24000);
    assert.equal(len(selectDetails(big, { section: "diffs", maxChars: 24000 })), 24000);
    assert.equal(len(selectDetails(big, { section: "diffs", maxChars: -5 })), 0);
  });

  test("file filter: repo-relative, backslashes, ./ prefix and absolute paths under root", () => {
    const e = evidence({ diffSnippets: [snippet("src/a.ts", "A"), snippet("src/b.ts", "B")] });
    const paths = (file: string) => selectDetails(e, { section: "diffs", file, root: "/work/repo" }).diffSnippets?.map((d) => d.path);
    assert.deepEqual(paths("src/a.ts"), ["src/a.ts"]);
    assert.deepEqual(paths("src\\b.ts"), ["src/b.ts"]);
    assert.deepEqual(paths("./src/a.ts"), ["src/a.ts"]);
    assert.deepEqual(paths("/work/repo/src/a.ts"), ["src/a.ts"]);
    assert.deepEqual(paths("src/missing.ts"), []);
    assert.equal(selectDetails(e, { section: "diffs", file: "nope" }).truncated, false);
  });

  test("absent failing test and note come back as null", () => {
    const r = selectDetails(evidence(), { section: "all" });
    assert.deepEqual([r.failingTest, r.lastAssistantNote, r.diffSnippets], [null, null, []]);
  });

  test("normalizeRelPath and agentFromClientName", () => {
    assert.equal(normalizeRelPath("C:\\work\\repo\\x.ts", "c:/work/repo"), process.platform === "win32" ? "x.ts" : "C:/work/repo/x.ts");
    assert.equal(agentFromClientName("codex-mcp-client"), "codex");
    assert.equal(agentFromClientName("Codex"), "codex");
    assert.equal(agentFromClientName("claude-code"), "claude-code");
    assert.equal(agentFromClientName(undefined), "claude-code");
  });
});

// ---- protocol -----------------------------------------------------------

describe("server surface", () => {
  test("exposes exactly the four tools, with output schemas and honest annotations", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["checkpoint_state", "clear_handoff", "get_handoff", "get_handoff_details"]);
    for (const t of tools) assert.ok(t.outputSchema, t.name);
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    assert.equal(by.get_handoff?.readOnlyHint, true);
    assert.equal(by.get_handoff_details?.readOnlyHint, true);
    assert.equal(by.clear_handoff?.destructiveHint, true);
    assert.equal(by.checkpoint_state?.readOnlyHint, false);
  });

  test("ships usage instructions for the agent", async () => {
    const { client } = await connect();
    assert.match(client.getInstructions() ?? "", /get_handoff at the start of a session/);
  });
});

describe("get_handoff", () => {
  test("returns Layer 1 markdown, freshness, capturedAt and confidence (text and structured agree)", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    const r = await call("get_handoff");
    assert.notEqual(r.isError, true);
    const s = sc(r);
    assert.match(s.markdown, /Goal \[inferred\]: Ship the MCP server/);
    assert.match(s.markdown, /Blocker/);
    assert.deepEqual(s.freshness, { kind: "fresh" });
    assert.equal(s.confidence, "verified");
    assert.equal(s.capturedAt, readState(d).state!.capture.capturedAt);
    assert.deepEqual(JSON.parse(text(r)), s);
  });

  test("stays within 1500 chars even for a huge state with warnings", async () => {
    const d = repo();
    for (let i = 0; i < 80; i++) write(d, `src/deeply/nested/folder/file-number-${i}.ts`, "x");
    const t = transcript([userText("g".repeat(4000)), toolUse("t", "Bash", { command: "npm test" }), toolResult("t", "# fail 3\n" + "x".repeat(2000), true)]);
    await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t });
    write(d, "src/deeply/nested/folder/file-number-3.ts", "changed after");
    const { call } = await connect({ defaultCwd: d });
    const md = sc(await call("get_handoff")).markdown as string;
    assert.ok(md.length <= 1500, String(md.length));
    assert.match(md, /^DRIFTED:/);
    assert.match(md, /Blocker/);
    assert.match(md, /Next/);
  });

  test("Layer 2 content never appears in get_handoff", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    const all = text(await call("get_handoff"));
    assert.ok(!all.includes("unique-diff-line-xyz"));
    assert.ok(!all.includes("deep-detail-line-qrs")); // only the one-line blocker summary is Layer 1
    assert.ok(!all.includes("last words from the agent"));
  });

  test("a warning is prepended and freshness reflects drift", async () => {
    const d = await capturedRepo();
    write(d, "a.txt", "edited after checkpoint\n");
    const { call } = await connect({ defaultCwd: d });
    const s = sc(await call("get_handoff"));
    assert.deepEqual(s.freshness, { kind: "drifted", changedPaths: ["a.txt"] });
    assert.match(s.markdown, /^DRIFTED: 1 file\(s\) changed since the checkpoint \(a\.txt\)/);
  });

  test("diverged after a new commit", async () => {
    const d = await capturedRepo();
    write(d, "c.txt", "c"); git(d, "add", "."); git(d, "commit", "-q", "-m", "c");
    const { call } = await connect({ defaultCwd: d });
    const s = sc(await call("get_handoff"));
    assert.deepEqual(s.freshness, { kind: "diverged", reason: "head" });
    assert.match(s.markdown, /^DIVERGED: HEAD has moved/);
  });

  test("no state: isError with a plain-text reason", async () => {
    const { call } = await connect({ defaultCwd: repo() });
    const r = await call("get_handoff");
    assert.equal(r.isError, true);
    assert.match(text(r), /No handoff state found/);
  });

  test("cwd argument beats the server default; a subdirectory resolves to the repo root", async () => {
    const d = await capturedRepo();
    write(d, "sub/x.txt", "x");
    const { call } = await connect({ defaultCwd: tmpDir() });
    assert.match(sc(await call("get_handoff", { cwd: d })).markdown, /Ship the MCP server/);
    assert.match(sc(await call("get_handoff", { cwd: path.join(d, "sub") })).markdown, /Ship the MCP server/);
  });

  test("a nonexistent cwd is an error and creates nothing", async () => {
    const base = tmpDir(); dirs.push(base);
    const ghost = path.join(base, "ghost");
    const { call } = await connect();
    for (const tool of ["get_handoff", "get_handoff_details", "checkpoint_state", "clear_handoff"]) {
      const r = await call(tool, { cwd: ghost, section: "all", confirm: true });
      assert.equal(r.isError, true, tool);
      assert.match(text(r), /cwd does not exist/);
    }
    assert.ok(!fs.existsSync(ghost));
  });

  test("is read-only: a tampered HANDOFF.md and a corrupt-free state are left untouched", async () => {
    const d = await capturedRepo();
    const p = ctxPaths(d);
    fs.writeFileSync(p.handoff, "tampered");
    const before = fs.readFileSync(p.state, "utf8");
    const { call } = await connect({ defaultCwd: d });
    await call("get_handoff");
    assert.equal(fs.readFileSync(p.handoff, "utf8"), "tampered");
    assert.equal(fs.readFileSync(p.state, "utf8"), before);
  });
});

describe("get_handoff_details", () => {
  test("section=all returns diffs, failing test and last note with provenance", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    const s = sc(await call("get_handoff_details", { section: "all" }));
    assert.deepEqual(s.diffSnippets.map((x: { path: string }) => x.path), ["a.txt", "b.txt"]);
    assert.match(s.diffSnippets[0].patch, /\+unique-diff-line-xyz/);
    assert.equal(s.diffSnippets[0].source, "git_verified");
    assert.equal(s.failingTest.source, "test_output_observed");
    assert.match(s.failingTest.output, /not ok 1 - mcp broke/);
    assert.equal(s.lastAssistantNote.value, "last words from the agent");
    assert.equal(s.truncated, false);
  });

  test("each section returns only its own field", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    assert.deepEqual(Object.keys(sc(await call("get_handoff_details", { section: "diffs" }))).sort(), ["diffSnippets", "truncated"]);
    assert.deepEqual(Object.keys(sc(await call("get_handoff_details", { section: "failing_test" }))).sort(), ["failingTest", "truncated"]);
    assert.deepEqual(Object.keys(sc(await call("get_handoff_details", { section: "last_note" }))).sort(), ["lastAssistantNote", "truncated"]);
  });

  test("file restricts diffs (relative or absolute)", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    const one = sc(await call("get_handoff_details", { section: "diffs", file: "b.txt" }));
    assert.deepEqual(one.diffSnippets.map((x: { path: string }) => x.path), ["b.txt"]);
    const abs = sc(await call("get_handoff_details", { section: "diffs", file: path.join(d, "a.txt") }));
    assert.deepEqual(abs.diffSnippets.map((x: { path: string }) => x.path), ["a.txt"]);
    assert.deepEqual(sc(await call("get_handoff_details", { section: "diffs", file: "zzz.txt" })).diffSnippets, []);
  });

  test("a small maxChars truncates and says so", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    const s = sc(await call("get_handoff_details", { section: "all", maxChars: 40 }));
    assert.equal(s.truncated, true);
    const total = (s.failingTest?.output.length ?? 0) + s.diffSnippets.reduce((n: number, x: { patch: string }) => n + x.patch.length, 0) + (s.lastAssistantNote?.value.length ?? 0);
    assert.ok(total <= 40, String(total));
  });

  test("default budget is 8000 and the hard cap is 24000", async () => {
    const d = repo();
    const s = makeState();
    s.evidence.diffSnippets = Array.from({ length: 10 }, (_, i) => snippet(`f${i}.ts`, "x".repeat(4096)));
    writeState(d, s);
    const { call } = await connect({ defaultCwd: d });
    const patches = (r: ToolResult) => (sc(r).diffSnippets as Array<{ patch: string }>).reduce((n, x) => n + x.patch.length, 0);
    const def = await call("get_handoff_details", { section: "diffs" });
    assert.equal(patches(def), 8000);
    assert.equal(sc(def).truncated, true);
    const capped = await call("get_handoff_details", { section: "diffs", maxChars: 999_999 });
    assert.equal(patches(capped), 24000);
    assert.equal(sc(capped).truncated, true);
  });

  test("absent evidence is null, not an error; invalid section is rejected", async () => {
    const d = repo();
    writeState(d, makeState());
    const { call, attempt } = await connect({ defaultCwd: d });
    assert.equal(sc(await call("get_handoff_details", { section: "failing_test" })).failingTest, null);
    assert.equal(sc(await call("get_handoff_details", { section: "last_note" })).lastAssistantNote, null);
    const bad = await attempt("get_handoff_details", { section: "everything" });
    assert.ok(bad.rejected || bad.result?.isError);
  });

  test("no state: isError", async () => {
    const { call } = await connect({ defaultCwd: repo() });
    assert.equal((await call("get_handoff_details", { section: "all" })).isError, true);
  });
});

describe("checkpoint_state", () => {
  const full = { goal: "Land phase 7", status: "blocked", nextStep: "Write the stdio test", blocker: "waiting on SDK answer", rejectedApproaches: ["polling", "websockets"], note: "handing over" };

  test("creates state when none exists; fields are agent_recorded; returns seq and freshness", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    const r = await call("checkpoint_state", full);
    assert.notEqual(r.isError, true, text(r));
    assert.deepEqual(sc(r), { ok: true, captureSeq: 1, freshness: { kind: "fresh" } });
    const s = readState(d).state!;
    assert.deepEqual(s.summary.goal, { value: "Land phase 7", source: "agent_recorded" });
    assert.deepEqual(s.summary.nextStep, { value: "Write the stdio test", source: "agent_recorded" });
    assert.deepEqual(s.summary.activeBlocker, { value: "waiting on SDK answer", source: "agent_recorded" });
    assert.deepEqual(s.summary.rejectedApproaches.map((x) => [x.value, x.source]), [["polling", "agent_recorded"], ["websockets", "agent_recorded"]]);
    assert.deepEqual(s.evidence.lastAssistantNote, { value: "handing over", source: "agent_recorded" });
    assert.equal(s.summary.status, "blocked");
    assert.equal(s.capture.triggerEvent, "mcp_checkpoint");
    assert.equal(s.capture.sourceAgent, "claude-code");
    assert.ok(handoffInSync(d));
    assert.ok(fs.readFileSync(ctxPaths(d).handoff, "utf8").length <= 1500);
  });

  test("the source agent is taken from the MCP client name", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d, clientName: "codex-mcp-client" });
    await call("checkpoint_state", { goal: "from codex" });
    assert.equal(readState(d).state?.capture.sourceAgent, "codex");
  });

  test("only supplied fields change; the rest are kept and captureSeq increments", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    await call("checkpoint_state", full);
    const r = await call("checkpoint_state", { nextStep: "Ship it" });
    assert.equal(sc(r).captureSeq, 2);
    const s = readState(d).state!;
    assert.equal(s.summary.nextStep.value, "Ship it");
    assert.equal(s.summary.goal.value, "Land phase 7");
    assert.equal(s.summary.activeBlocker?.value, "waiting on SDK answer");
    assert.equal(s.summary.status, "blocked");
    assert.equal(s.evidence.lastAssistantNote?.value, "handing over");
    assert.equal(s.summary.rejectedApproaches.length, 2);
  });

  test("blocker: null clears it; omitting it keeps it", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    await call("checkpoint_state", { blocker: "stuck" });
    await call("checkpoint_state", { goal: "g" });
    assert.equal(readState(d).state?.summary.activeBlocker?.value, "stuck");
    await call("checkpoint_state", { blocker: null });
    assert.equal(readState(d).state?.summary.activeBlocker, null);
  });

  test("rejectedApproaches append without duplicates, newest 20 kept", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    await call("checkpoint_state", { rejectedApproaches: ["a", "b"] });
    await call("checkpoint_state", { rejectedApproaches: ["b", "c"] });
    assert.deepEqual(readState(d).state?.summary.rejectedApproaches.map((x) => x.value), ["a", "b", "c"]);
    await call("checkpoint_state", { rejectedApproaches: Array.from({ length: 30 }, (_, i) => `r${i}`) });
    const kept = readState(d).state!.summary.rejectedApproaches.map((x) => x.value);
    assert.equal(kept.length, 20);
    assert.equal(kept.at(-1), "r29");
  });

  test("git facts are re-read: a modified file appears as git_verified", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    write(d, "a.txt", "changed\n");
    await call("checkpoint_state", { goal: "g" });
    const s = readState(d).state!;
    assert.deepEqual(s.summary.modifiedFiles.map((f) => [f.path, f.source]), [["a.txt", "git_verified"]]);
    assert.equal(s.workspace.confidence, "verified");
    assert.equal(s.evidence.diffSnippets.length, 1);
  });

  test("secrets are redacted before anything touches disk; long text is capped", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    const secret = "sk-" + "abcdefghijklmnopqrstuvwxyz0123456789";
    await call("checkpoint_state", { goal: `use ${secret} and ${"g".repeat(900)}`, nextStep: "set password=hunter2hunter2", note: `token=abc123def456 ${secret}`, blocker: `key ${secret}`, rejectedApproaches: [`tried ${secret}`] });
    for (const f of [ctxPaths(d).state, ctxPaths(d).handoff]) {
      const body = fs.readFileSync(f, "utf8");
      assert.ok(!body.includes("abcdefghijklmnopqrstuvwxyz"), f);
      assert.ok(!body.includes("hunter2"), f);
      assert.ok(!body.includes("abc123def456"), f);
    }
    assert.ok(readState(d).state!.summary.goal.value.length <= 500);
  });

  test("agent_recorded fields survive a later automatic Stop capture (SPEC risk 3)", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    await call("checkpoint_state", { goal: "Agent goal", nextStep: "Agent next step", blocker: "Agent blocker", rejectedApproaches: ["Agent rejected"] });

    const t = transcript([userText("some later prompt"), toolUse("t", "Bash", { command: "npm test" }), toolResult("t", "# fail 2", true)]);
    write(d, "a.txt", "work after the checkpoint\n");
    await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", sessionId: "sess-77", transcriptPath: t });

    const s = readState(d).state!;
    assert.deepEqual(s.summary.goal, { value: "Agent goal", source: "agent_recorded" });
    assert.deepEqual(s.summary.nextStep, { value: "Agent next step", source: "agent_recorded" });
    assert.deepEqual(s.summary.activeBlocker, { value: "Agent blocker", source: "agent_recorded" });
    assert.deepEqual(s.summary.rejectedApproaches.map((x) => x.value), ["Agent rejected"]);
    assert.equal(s.capture.sourceSessionId, "sess-77"); // adopted from the hook
    assert.equal(s.evidence.failingTest?.source, "test_output_observed"); // observed facts still update
    assert.deepEqual(s.summary.modifiedFiles.map((f) => f.path), ["a.txt"]);
  });

  test("...but a new commit makes them stale, so automatic capture may replace them", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    await call("checkpoint_state", { goal: "Old agent goal", nextStep: "Old next" });
    write(d, "c.txt", "c"); git(d, "add", "."); git(d, "commit", "-q", "-m", "c");
    const t = transcript([userText("new prompt")]);
    await runCapture({ cwd: d, agent: "claude-code", trigger: "Stop", transcriptPath: t });
    assert.deepEqual(readState(d).state?.summary.goal, { value: "new prompt", source: "transcript_inferred" });
  });

  test("a second agent's checkpoint replaces the first's agent_recorded value", async () => {
    const d = repo();
    const a = await connect({ defaultCwd: d, clientName: "claude-code" });
    await a.call("checkpoint_state", { goal: "from claude" });
    const b = await connect({ defaultCwd: d, clientName: "codex-mcp-client" });
    await b.call("checkpoint_state", { goal: "from codex" });
    const s = readState(d).state!;
    assert.equal(s.summary.goal.value, "from codex");
    assert.equal(s.capture.sourceAgent, "codex");
  });

  test("no-op call (only git refresh) succeeds", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    const r = await call("checkpoint_state", {});
    assert.equal(sc(r).ok, true);
  });

  test("freshness in the response reflects drift relative to the new checkpoint (fresh right after)", async () => {
    const d = repo();
    write(d, "a.txt", "dirty\n");
    const { call } = await connect({ defaultCwd: d });
    assert.deepEqual(sc(await call("checkpoint_state", { goal: "g" })).freshness, { kind: "fresh" });
  });

  test("invalid input is rejected and writes nothing", async () => {
    const d = repo();
    const { attempt } = await connect({ defaultCwd: d });
    for (const args of [{ status: "sleeping" }, { goal: "" }, { nextStep: 5 }, { rejectedApproaches: "x" }, { blocker: "" }]) {
      const r = await attempt("checkpoint_state", args);
      assert.ok(r.rejected || r.result?.isError, JSON.stringify(args));
    }
    assert.equal(readState(d).state, null);
  });

  test("parallel checkpoints never reuse a captureSeq or tear the files", async () => {
    const d = repo();
    const { call } = await connect({ defaultCwd: d });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => call("checkpoint_state", { nextStep: `step ${i}` })));
    assert.deepEqual(results.map((r) => sc(r).captureSeq as number).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6]);
    assert.ok(handoffInSync(d));
  });
});

describe("clear_handoff", () => {
  test("confirm:true deletes both files; clearing again reports false", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    assert.deepEqual(sc(await call("clear_handoff", { confirm: true })), { cleared: true });
    assert.ok(!fs.existsSync(ctxPaths(d).state) && !fs.existsSync(ctxPaths(d).handoff));
    assert.deepEqual(sc(await call("clear_handoff", { confirm: true })), { cleared: false });
  });

  test("without a literal true confirm the call is rejected and nothing is deleted", async () => {
    const d = await capturedRepo();
    const { attempt } = await connect({ defaultCwd: d });
    for (const args of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: null }]) {
      const r = await attempt("clear_handoff", args);
      assert.ok(r.rejected || r.result?.isError, JSON.stringify(args));
      assert.ok(fs.existsSync(ctxPaths(d).state), JSON.stringify(args));
    }
  });

  test("get_handoff reports no state after a clear", async () => {
    const d = await capturedRepo();
    const { call } = await connect({ defaultCwd: d });
    await call("clear_handoff", { confirm: true });
    assert.equal((await call("get_handoff")).isError, true);
    clearState(d); // idempotent
  });
});

// ---- real stdio ---------------------------------------------------------

describe("stdio transport (built CLI)", () => {
  let cli = "";
  before(() => { cli = ensureBuilt(); });
  const env = () => Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string"));

  test("the SDK client can list tools and call get_handoff against `ctx-handover mcp`", async () => {
    const d = await capturedRepo();
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: d, env: env(), stderr: "pipe" });
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 4);
      const r = (await client.callTool({ name: "get_handoff", arguments: {} })) as unknown as ToolResult;
      assert.match(sc(r).markdown, /Ship the MCP server/); // default cwd = the server's working directory
      const cp = (await client.callTool({ name: "checkpoint_state", arguments: { nextStep: "via stdio" } })) as unknown as ToolResult;
      assert.equal(sc(cp).ok, true);
      assert.equal(readState(d).state?.summary.nextStep.value, "via stdio");
    } finally {
      await client.close();
    }
  });

  test("stdout carries ONLY JSON-RPC lines, stderr stays empty, and the server exits when stdin closes", async () => {
    const d = await capturedRepo();
    const child = spawn(process.execPath, [cli, "mcp"], { cwd: d, env: env(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { err += c.toString("utf8"); });
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const send = (m: object) => child.stdin.write(JSON.stringify(m) + "\n");

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_handoff", arguments: {} } });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_handoff_details", arguments: { section: "all" } } });

    const deadline = Date.now() + 20_000;
    const responses = () => out.split("\n").filter((l) => l.trim()).length;
    while (responses() < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    child.stdin.end();
    const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r("hung"), 10_000))]);
    if (code === "hung") child.kill();

    assert.equal(code, 0, `server did not exit cleanly\n${err}`);
    const lines = out.split("\n").filter((l) => l.trim());
    assert.equal(lines.length, 4);
    for (const line of lines) {
      const msg = JSON.parse(line); // throws if any non-JSON ever hits stdout
      assert.equal(msg.jsonrpc, "2.0");
      assert.ok(msg.result !== undefined || msg.error !== undefined);
    }
    const byId = Object.fromEntries(lines.map((l) => [JSON.parse(l).id, JSON.parse(l)]));
    assert.equal(byId[2].result.tools.length, 4);
    assert.match(byId[3].result.structuredContent.markdown, /Goal/);
    assert.equal(byId[4].result.structuredContent.failingTest.source, "test_output_observed");
    assert.equal(err, "");
  });

  test("`mcp` leaves non-JSON-RPC text off stdout even when started with garbage input", async () => {
    const d = repo();
    const child = spawn(process.execPath, [cli, "mcp"], { cwd: d, env: env(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
    child.stdin.write("this is not json\n{\"also\":\"not a request\"}\n");
    await new Promise((r) => setTimeout(r, 500));
    child.stdin.end();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    child.kill();
    for (const line of out.split("\n").filter((l) => l.trim())) assert.doesNotThrow(() => JSON.parse(line), line);
  });
});

