// Spawns the BUILT CLI (dist/cli/index.js) with fixture hook payloads on stdin, exactly as Claude Code would.
import { test, describe, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { ctxPaths, readState } from "../src/core/store.js";
import { git, makeRepo, rm, write } from "./helpers/repo.js";
import { assistantText, toolResult, toolUse, userText, writeTranscript } from "./helpers/transcript.js";

const root = path.resolve(import.meta.dirname, "..");
const cli = path.join(root, "dist", "cli", "index.js");

before(() => {
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  const r = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, `build failed:\n${r.stdout}${r.stderr}`);
});

interface Run { status: number | null; stdout: string; stderr: string }
function run(args: string[], stdin: string | object | undefined, cwd: string): Run {
  const input = stdin === undefined ? "" : typeof stdin === "string" ? stdin : JSON.stringify(stdin);
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: "utf8", timeout: 30_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
const repo = () => { const d = makeRepo(); dirs.push(d); return d; };
const transcript = (lines: Parameters<typeof writeTranscript>[0]) => { const f = writeTranscript(lines); dirs.push(path.dirname(f)); return f; };

/** Asserts the hook contract: exit 0, nothing on stdout or stderr. */
function assertSilent(r: Run) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
}

const payload = (d: string, over: object = {}) => ({ hook_event_name: "Stop", session_id: "sess-1", cwd: d, ...over });

describe("capture --from-hook", () => {
  test("Stop: writes state, silent, exit 0; event and session come from stdin", () => {
    const d = repo();
    write(d, "a.txt", "changed\n");
    const t = transcript([userText("Implement hooks"), assistantText("older text from the transcript")]);
    const r = run(["capture", "--from-hook"], payload(d, { transcript_path: t, last_assistant_message: "Finished the hooks." }), d);
    assertSilent(r);
    const s = readState(d).state!;
    assert.equal(s.capture.triggerEvent, "Stop");
    assert.equal(s.capture.sourceSessionId, "sess-1");
    assert.equal(s.summary.goal.value, "Implement hooks");
    assert.equal(s.summary.status, "in_progress");
    assert.equal(s.evidence.lastAssistantNote?.value, "Finished the hooks."); // stdin beats the transcript
    assert.deepEqual(s.summary.modifiedFiles.map((f) => f.path), ["a.txt"]);
    assert.ok(fs.existsSync(ctxPaths(d).handoff));
  });

  test("Stop works when the transcript is missing or not yet flushed (stdin message still used)", () => {
    const d = repo();
    const r = run(["capture", "--from-hook"], payload(d, { transcript_path: path.join(d, "not-flushed.jsonl"), last_assistant_message: "Only on stdin." }), d);
    assertSilent(r);
    assert.equal(readState(d).state?.evidence.lastAssistantNote?.value, "Only on stdin.");
  });

  test("stop_hook_active=true: skips the work entirely", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook"], payload(d, { stop_hook_active: true }), d));
    assert.equal(readState(d).state, null);
    assert.ok(!fs.existsSync(ctxPaths(d).dir));
  });

  test("StopFailure rate_limit: status rate_limited, API error becomes the blocker, not the note", () => {
    const d = repo();
    const t = transcript([userText("g"), assistantText("real last words")]);
    assertSilent(run(["capture", "--from-hook"], payload(d, { hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message: "API Error: Rate limit reached", transcript_path: t }), d));
    const s = readState(d).state!;
    assert.equal(s.summary.status, "rate_limited");
    assert.equal(s.summary.activeBlocker?.value, "API error (rate_limit): API Error: Rate limit reached");
    assert.equal(s.evidence.lastAssistantNote?.value, "real last words");
  });

  test("StopFailure server_error: status blocked", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook"], payload(d, { hook_event_name: "StopFailure", error: "server_error" }), d));
    assert.equal(readState(d).state?.summary.status, "blocked");
  });

  test("Interrupt and PreCompact are captured as in_progress", () => {
    for (const hook_event_name of ["Interrupt", "PreCompact"]) {
      const d = repo();
      assertSilent(run(["capture", "--from-hook"], payload(d, { hook_event_name, trigger: "auto" }), d));
      const s = readState(d).state!;
      assert.equal(s.capture.triggerEvent, hook_event_name);
      assert.equal(s.summary.status, "in_progress");
    }
  });

  test("a failing test in the transcript becomes the blocker", () => {
    const d = repo();
    const t = transcript([userText("g"), toolUse("t1", "Bash", { command: "npm test" }), toolResult("t1", "Exit code 1\nnot ok 1 - x", true)]);
    assertSilent(run(["capture", "--from-hook"], payload(d, { transcript_path: t }), d));
    assert.match(readState(d).state!.summary.activeBlocker!.value, /Tests failing \(npm test\)/);
  });

  test("explicit --event overrides hook_event_name", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook", "--event", "Interrupt"], payload(d), d));
    assert.equal(readState(d).state?.capture.triggerEvent, "Interrupt");
  });

  test("unknown event: falls back to manual and logs a warning to .ctx/capture.log", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook"], payload(d, { hook_event_name: "Bogus" }), d));
    assert.equal(readState(d).state?.capture.triggerEvent, "manual");
    assert.match(fs.readFileSync(path.join(ctxPaths(d).dir, "capture.log"), "utf8"), /warning: unknown event "Bogus", falling back to manual/);
  });

  test("SessionStart payloads are never captured (that would overwrite the handoff being injected)", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook"], payload(d, { hook_event_name: "SessionStart", source: "startup" }), d));
    assert.equal(readState(d).state, null);
  });

  test("a payload cwd inside a subdirectory still resolves to the repo", () => {
    const d = repo();
    write(d, "sub/x.txt", "x");
    assertSilent(run(["capture", "--from-hook"], payload(path.join(d, "sub")), d));
    assert.equal(readState(d).state?.workspace.confidence, "verified");
    assert.ok(!fs.existsSync(path.join(d, "sub", ".ctx")), "state must not be written into the subdirectory");
  });

  test("secrets in the stdin message never reach disk", () => {
    const d = repo();
    const secret = "sk-" + "abcdefghijklmnopqrstuvwxyz0123456789";
    assertSilent(run(["capture", "--from-hook"], payload(d, { last_assistant_message: `my key is ${secret} and password=hunter2hunter2` }), d));
    for (const f of [ctxPaths(d).state, ctxPaths(d).handoff]) {
      const text = fs.readFileSync(f, "utf8");
      assert.ok(!text.includes("abcdefghijklmnopqrstuvwxyz"), f);
      assert.ok(!text.includes("hunter2"), f);
    }
  });

  test("a second Stop bumps captureSeq", () => {
    const d = repo();
    run(["capture", "--from-hook"], payload(d), d);
    run(["capture", "--from-hook"], payload(d), d);
    assert.equal(readState(d).state?.capture.captureSeq, 2);
  });
});

describe("capture --from-hook never fails", () => {
  test("garbage, empty and non-object stdin: exit 0, silent", () => {
    const d = repo();
    for (const stdin of ["{{not json", "", "   ", "[1,2]", "null", "\u0000\u0001binary"]) assertSilent(run(["capture", "--from-hook"], stdin, d));
  });

  test("bad flags and unknown subcommand args do not leak usage errors", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook", "--no-such-flag"], payload(d), d));
    assertSilent(run(["capture", "--from-hook", "--agent", "nonsense"], payload(d), d));
  });

  test("an unwritable .ctx (a regular file) is swallowed: exit 0, silent", () => {
    const d = repo();
    fs.writeFileSync(path.join(d, ".ctx"), "not a directory");
    assertSilent(run(["capture", "--from-hook"], payload(d), d));
  });

  test("a non-git, non-existent cwd in the payload is swallowed", () => {
    const d = repo();
    assertSilent(run(["capture", "--from-hook"], payload(path.join(d, "does", "not", "exist")), d));
    assert.ok(!fs.existsSync(path.join(d, "does")), "must not create the missing directory");
  });

  test("returns quickly (well inside the hook timeout)", () => {
    const d = repo();
    const t0 = Date.now();
    assertSilent(run(["capture", "--from-hook"], payload(d), d));
    assert.ok(Date.now() - t0 < 10_000);
  });
});

describe("inject", () => {
  const start = (d: string, source = "startup") => ({ hook_event_name: "SessionStart", source, cwd: d, session_id: "new-sess" });

  test("SessionStart fired from a subdirectory still finds the repo-root state", () => {
    const d = repo();
    write(d, "sub/x.txt", "x");
    run(["capture", "--from-hook"], payload(d), d);
    assert.match(run(["inject"], start(path.join(d, "sub")), d).stdout, /Goal/);
  });

  test("no state: prints nothing, exit 0", () => {
    const d = repo();
    const r = run(["inject"], start(d), d);
    assert.deepEqual([r.status, r.stdout], [0, ""]);
  });

  test("fresh state prints the handoff on stdout", () => {
    const d = repo();
    const t = transcript([userText("Ship the hooks"), toolUse("t1", "Bash", { command: "npm test" }), toolResult("t1", "# fail 1", true)]);
    run(["capture", "--from-hook"], payload(d, { transcript_path: t }), d);
    const r = run(["inject"], start(d), d);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^ctx-bridge: handoff from the previous session/);
    assert.match(r.stdout, /Goal \[inferred\]: Ship the hooks/);
    assert.match(r.stdout, /Blocker/);
    assert.ok(r.stdout.length <= 1501);
    assert.ok(!/DRIFTED|DIVERGED/.test(r.stdout));
  });

  test("editing a file after the checkpoint produces DRIFTED", () => {
    const d = repo();
    run(["capture", "--from-hook"], payload(d), d);
    write(d, "a.txt", "edited after checkpoint\n");
    assert.match(run(["inject"], start(d, "resume"), d).stdout, /DRIFTED: 1 file\(s\) changed since the checkpoint \(a\.txt\)/);
  });

  test("a new commit produces DIVERGED", () => {
    const d = repo();
    run(["capture", "--from-hook"], payload(d), d);
    write(d, "c.txt", "c"); git(d, "add", "."); git(d, "commit", "-q", "-m", "c");
    assert.match(run(["inject"], start(d), d).stdout, /DIVERGED: HEAD has moved/);
  });

  test("source=clear prints nothing", () => {
    const d = repo();
    run(["capture", "--from-hook"], payload(d), d);
    const r = run(["inject"], start(d, "clear"), d);
    assert.deepEqual([r.status, r.stdout], [0, ""]);
  });

  test("inject never mutates .ctx/", () => {
    const d = repo();
    run(["capture", "--from-hook"], payload(d), d);
    const p = ctxPaths(d);
    fs.writeFileSync(p.handoff, "tampered");
    write(d, "a.txt", "drift");
    const before = fs.readdirSync(p.dir).sort().map((n) => [n, fs.readFileSync(path.join(p.dir, n), "utf8")]);
    run(["inject"], start(d), d);
    run(["inject", "--format", "markdown"], start(d), d);
    const after = fs.readdirSync(p.dir).sort().map((n) => [n, fs.readFileSync(path.join(p.dir, n), "utf8")]);
    assert.deepEqual(after, before);
  });

  test("works from a terminal run too: --cwd, no stdin; --format markdown and --max-chars", () => {
    const d = repo();
    run(["capture", "--from-hook"], payload(d), d);
    const r = run(["--cwd", d, "inject", "--format", "markdown", "--max-chars", "400"], undefined, process.cwd());
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith("# Handoff"));
    assert.ok(r.stdout.length <= 401);
  });

  test("invalid --max-chars is a normal usage error (inject is not a hook-mode command)", () => {
    const d = repo();
    assert.equal(run(["--cwd", d, "inject", "--max-chars", "zero"], undefined, d).status, 1);
  });
});
