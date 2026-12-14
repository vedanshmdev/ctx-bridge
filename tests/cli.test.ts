import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runCli, formatAge, describeFreshness, type Io } from "../src/cli/index.js";
import { ctxPaths, readState } from "../src/core/store.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";
import { assistantText, toolResult, toolUse, userText, writeTranscript } from "./helpers/transcript.js";

interface Captured { code: number; out: string; err: string }

async function cli(args: string[], o: { tty?: boolean; confirm?: boolean } = {}): Promise<Captured> {
  const c = { out: "", err: "" };
  const io: Io = {
    out: (t) => { c.out += t; },
    err: (t) => { c.err += t; },
    isTTY: o.tty ?? false,
    confirm: async () => o.confirm ?? false,
    readStdin: async () => "",
  };
  return { code: await runCli(args, io), ...c };
}

const dirs: string[] = [];
let savedConfigDir: string | undefined;
let configDir: string;
beforeEach(() => {
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  configDir = tmpDir("ctxb-cfg-");
  dirs.push(configDir);
  process.env.CLAUDE_CONFIG_DIR = configDir;
});
afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  while (dirs.length) rm(dirs.pop()!);
});

const repo = () => { const d = makeRepo(); dirs.push(d); return d; };
const transcript = (lines: Parameters<typeof writeTranscript>[0]) => { const f = writeTranscript(lines); dirs.push(path.dirname(f)); return f; };

/** Put a session for `cwd` into the fake ~/.claude/projects. */
function addSession(cwd: string, id: string, prompt: string, ageSeconds = 5): string {
  const dir = path.join(configDir, "projects", "folder-" + id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, [
    { ...userText(prompt), cwd, sessionId: id },
    { ...toolUse("1", "Edit", { file_path: path.join(cwd, "a.txt") }), cwd, sessionId: id },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const t = new Date(Date.now() - ageSeconds * 1000);
  fs.utimesSync(file, t, t);
  return file;
}

describe("helpers", () => {
  test("formatAge", () => {
    assert.equal(formatAge(5_000), "5s ago");
    assert.equal(formatAge(125_000), "2m ago");
    assert.equal(formatAge(3 * 3600_000), "3h ago");
    assert.equal(formatAge(2 * 86400_000), "2d ago");
  });
  test("describeFreshness", () => {
    assert.equal(describeFreshness({ kind: "fresh" }), "fresh");
    assert.match(describeFreshness({ kind: "drifted", changedPaths: ["a", "b"] }), /drifted \(2 files: a, b\)/);
    assert.equal(describeFreshness({ kind: "diverged", reason: "head" }), "diverged (head)");
  });
});

describe("capture", () => {
  test("writes state.json and HANDOFF.md, exit 0", async () => {
    const d = repo();
    write(d, "a.txt", "changed\n");
    const t = transcript([userText("Ship phase 5"), assistantText("ok")]);
    const r = await cli(["--cwd", d, "capture", "--transcript", t, "--event", "Stop"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Captured #1 \(Stop\) on main@[0-9a-f]{7} \[verified\]: 1 changed file/);
    const p = ctxPaths(d);
    assert.ok(fs.existsSync(p.state) && fs.existsSync(p.handoff));
    assert.equal(readState(d).state?.summary.goal.value, "Ship phase 5");
    assert.ok(fs.readFileSync(p.handoff, "utf8").length <= 1500);
  });

  test("global flags are accepted after the subcommand", async () => {
    const d = repo();
    const r = await cli(["capture", "--cwd", d, "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).captureSeq, 1);
  });

  test("invoked from a subdirectory: state lives at the repo root, never in the subdirectory", async () => {
    const d = repo();
    write(d, "sub/x.txt", "x");
    const sub = path.join(d, "sub");
    assert.equal((await cli(["--cwd", sub, "capture"])).code, 0);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    assert.ok(!fs.existsSync(path.join(sub, ".ctx")));
    assert.match((await cli(["--cwd", sub, "status"])).out, /freshness:/);
    assert.match((await cli(["--cwd", sub, "inspect"])).out, /^# Handoff/);
    assert.equal((await cli(["--cwd", sub, "clear", "--yes"])).code, 0);
    assert.ok(!fs.existsSync(ctxPaths(d).state));
  });

  test("--quiet suppresses output; second capture bumps seq", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    const r = await cli(["--cwd", d, "--quiet", "capture"]);
    assert.equal(r.out, "");
    assert.equal(readState(d).state?.capture.captureSeq, 2);
  });

  test("event defaults to manual; unknown event and missing transcript are errors", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    assert.equal(readState(d).state?.capture.triggerEvent, "manual");
    const bad = await cli(["--cwd", d, "capture", "--event", "Nope"]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /unknown --event/);
    const miss = await cli(["--cwd", d, "capture", "--transcript", path.join(d, "x.jsonl")]);
    assert.equal(miss.code, 1);
    assert.match(miss.err, /transcript not found/);
  });

  test("partial mode: non-git folder is flagged partial and status says unknown", async () => {
    const d = tmpDir(); dirs.push(d);
    write(d, "a.ts", "a");
    const t = transcript([userText("g"), toolUse("1", "Edit", { file_path: path.join(d, "a.ts") })]);
    const cap = await cli(["--cwd", d, "capture", "--transcript", t]);
    assert.match(cap.out, /\[partial\]/);
    assert.match(cap.out, /no git/);
    const s = readState(d).state!;
    assert.equal(s.workspace.confidence, "partial");
    assert.equal(s.summary.modifiedFiles[0]?.source, "transcript_inferred");
    const st = await cli(["--cwd", d, "status", "--check"]);
    assert.equal(st.code, 2);
    assert.match(st.out, /unknown \(partial confidence\)/);
    assert.match((await cli(["--cwd", d, "inspect"])).out, /PARTIAL \(no git\)/);
  });
});

describe("status", () => {
  test("no state: message, exit 0 without --check, 2 with it", async () => {
    const d = repo();
    const a = await cli(["--cwd", d, "status"]);
    assert.equal(a.code, 0);
    assert.match(a.out, /No handoff state/);
    assert.equal((await cli(["--cwd", d, "status", "--check"])).code, 2);
  });

  test("fresh -> 0; edit a file -> drifted, exit 2 with --check and the path listed", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    const fresh = await cli(["--cwd", d, "status", "--check"]);
    assert.equal(fresh.code, 0);
    assert.match(fresh.out, /freshness:\s+fresh/);
    assert.match(fresh.out, /confidence: verified/);

    write(d, "a.txt", "edited after checkpoint\n");
    const drift = await cli(["--cwd", d, "status", "--check"]);
    assert.equal(drift.code, 2);
    assert.match(drift.out, /drifted \(1 file: a\.txt\)/);
    assert.equal((await cli(["--cwd", d, "status"])).code, 0); // advisory without --check
  });

  test("new commit -> diverged (head); other branch -> diverged (branch)", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    write(d, "c.txt", "c"); git(d, "add", "."); git(d, "commit", "-q", "-m", "c");
    assert.match((await cli(["--cwd", d, "status"])).out, /diverged \(head\)/);
    git(d, "checkout", "-q", "-b", "other");
    assert.match((await cli(["--cwd", d, "status"])).out, /diverged \(branch\)/);
  });

  test("--json output", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    const j = JSON.parse((await cli(["--cwd", d, "status", "--json"])).out);
    assert.deepEqual(j.freshness, { kind: "fresh" });
    assert.equal(j.confidence, "verified");
    assert.equal(j.branch, "main");
  });

  test("regenerates a tampered HANDOFF.md and says so", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    fs.writeFileSync(ctxPaths(d).handoff, "tampered");
    const r = await cli(["--cwd", d, "status"]);
    assert.match(r.out, /regenerated/);
    assert.match(fs.readFileSync(ctxPaths(d).handoff, "utf8"), /^# Handoff/);
  });
});

describe("inspect", () => {
  async function capturedRepo() {
    const d = repo();
    write(d, "a.txt", "alpha\nnew line\n");
    write(d, "b.txt", "bravo\nother line\n");
    const t = transcript([userText("Goal here"), toolUse("t1", "Bash", { command: "npm test" }), toolResult("t1", "not ok 1 - broken", true), assistantText("final words")]);
    await cli(["--cwd", d, "capture", "--transcript", t]);
    return d;
  }

  test("layer 1 is the default and stays compact", async () => {
    const d = await capturedRepo();
    const r = await cli(["--cwd", d, "inspect"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /Goal \[inferred\]: Goal here/);
    assert.match(r.out, /Files \[git\] \(2\)/);
    assert.ok(r.out.length <= 1502);
    assert.ok(!r.out.includes("+other line")); // diffs are Layer 2 only
  });

  test("layer 2 shows failing test, diffs and the last note; --file restricts diffs", async () => {
    const d = await capturedRepo();
    const all = (await cli(["--cwd", d, "inspect", "--layer", "2"])).out;
    assert.match(all, /== failing test \[test\] ==/);
    assert.match(all, /not ok 1 - broken/);
    assert.match(all, /--- a\.txt/);
    assert.match(all, /--- b\.txt/);
    assert.match(all, /final words/);
    const one = (await cli(["--cwd", d, "inspect", "--layer", "2", "--file", "b.txt"])).out;
    assert.match(one, /--- b\.txt/);
    assert.ok(!one.includes("--- a.txt"));
  });

  test("--raw prints state.json verbatim; --json layer 2 is valid JSON", async () => {
    const d = await capturedRepo();
    const raw = (await cli(["--cwd", d, "inspect", "--raw"])).out;
    assert.equal(raw, fs.readFileSync(ctxPaths(d).state, "utf8"));
    const j = JSON.parse((await cli(["--cwd", d, "inspect", "--layer", "2", "--json"])).out);
    assert.equal(j.failingTest.source, "test_output_observed");
  });

  test("invalid layer is a usage error; no state is exit 1", async () => {
    const d = repo();
    assert.equal((await cli(["--cwd", d, "inspect", "--layer", "3"])).code, 1);
    const r = await cli(["--cwd", d, "inspect"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /no handoff state/);
  });
});

describe("clear", () => {
  test("--yes removes both files; nothing to clear is fine", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    assert.match((await cli(["--cwd", d, "clear", "--yes"])).out, /Cleared/);
    assert.ok(!fs.existsSync(ctxPaths(d).state) && !fs.existsSync(ctxPaths(d).handoff));
    assert.match((await cli(["--cwd", d, "clear", "--yes"])).out, /Nothing to clear/);
  });

  test("non-interactive without --yes refuses and keeps the state", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    const r = await cli(["--cwd", d, "clear"]);
    assert.equal(r.code, 1);
    assert.ok(fs.existsSync(ctxPaths(d).state));
  });

  test("interactive prompt: decline keeps, accept deletes", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    assert.equal((await cli(["--cwd", d, "clear"], { tty: true, confirm: false })).code, 1);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    assert.equal((await cli(["--cwd", d, "clear"], { tty: true, confirm: true })).code, 0);
    assert.ok(!fs.existsSync(ctxPaths(d).state));
  });
});

describe("rescue", () => {
  test("--list shows only this repo's sessions with a goal preview", async () => {
    const d = repo();
    const other = repo();
    addSession(d, "mine-1", "Mine one", 30);
    addSession(d, "mine-2", "Mine two", 10);
    addSession(other, "theirs", "Other project", 5);
    const r = await cli(["--cwd", d, "rescue", "--list"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /mine-2[\s\S]*mine-1/); // newest first
    assert.match(r.out, /Mine two/);
    assert.ok(!r.out.includes("theirs"));
    const j = JSON.parse((await cli(["--cwd", d, "rescue", "--list", "--json"])).out);
    assert.deepEqual(j.map((x: { id: string }) => x.id), ["mine-2", "mine-1"]);
  });

  test("--list with no sessions", async () => {
    assert.match((await cli(["--cwd", repo(), "rescue", "--list"])).out, /No Claude Code sessions found/);
  });

  test("--session captures with event rescue and that session id", async () => {
    const d = repo();
    write(d, "a.txt", "wip\n");
    addSession(d, "sess-abc", "Rescue me");
    const r = await cli(["--cwd", d, "rescue", "--session", "sess-abc"]);
    assert.equal(r.code, 0, r.err);
    const s = readState(d).state!;
    assert.equal(s.capture.triggerEvent, "rescue");
    assert.equal(s.capture.sourceSessionId, "sess-abc");
    assert.equal(s.summary.goal.value, "Rescue me");
  });

  test("--session with an unknown id fails; with another project's session it warns but proceeds", async () => {
    const d = repo();
    const other = repo();
    assert.equal((await cli(["--cwd", d, "rescue", "--session", "ghost"])).code, 1);
    addSession(other, "foreign", "Not mine");
    const r = await cli(["--cwd", d, "rescue", "--session", "foreign"]);
    assert.equal(r.code, 0);
    assert.match(r.err, /warning: session was recorded in/);
  });

  test("--latest non-interactively prints candidates and refuses", async () => {
    const d = repo();
    addSession(d, "s1", "Latest prompt");
    const r = await cli(["--cwd", d, "rescue", "--latest"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Candidate sessions/);
    assert.match(r.err, /Latest prompt/);
    assert.match(r.err, /Re-run with --session/);
    assert.equal(readState(d).state, null);
  });

  test("--latest interactive: confirm captures the newest, decline does not", async () => {
    const d = repo();
    addSession(d, "older", "Older", 100);
    addSession(d, "newest", "Newest", 1);
    assert.equal((await cli(["--cwd", d, "rescue", "--latest"], { tty: true, confirm: false })).code, 1);
    assert.equal(readState(d).state, null);
    assert.equal((await cli(["--cwd", d, "rescue", "--latest"], { tty: true, confirm: true })).code, 0);
    assert.equal(readState(d).state?.capture.sourceSessionId, "newest");
  });

  test("--latest with no sessions for this repo fails (another project's session is not used)", async () => {
    const d = repo();
    addSession(repo(), "foreign", "Not mine");
    const r = await cli(["--cwd", d, "rescue", "--latest"], { tty: true, confirm: true });
    assert.equal(r.code, 1);
    assert.match(r.err, /no Claude Code sessions recorded/);
  });

  test("--transcript captures directly; --dry-run writes nothing", async () => {
    const d = repo();
    const t = transcript([userText("Direct goal")]);
    const dry = await cli(["--cwd", d, "rescue", "--transcript", t, "--dry-run"]);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /Goal \[inferred\]: Direct goal/);
    assert.match(dry.out, /dry run: nothing written/);
    assert.equal(readState(d).state, null);
    assert.equal((await cli(["--cwd", d, "rescue", "--transcript", t])).code, 0);
    assert.equal(readState(d).state?.capture.triggerEvent, "rescue");
  });

  test("usage errors: no mode, codex agent, missing transcript", async () => {
    const d = repo();
    assert.equal((await cli(["--cwd", d, "rescue"])).code, 1);
    const cx = await cli(["--cwd", d, "rescue", "--agent", "codex", "--list"]);
    assert.equal(cx.code, 1);
    assert.match(cx.err, /Phase 8/);
    assert.equal((await cli(["--cwd", d, "rescue", "--transcript", path.join(d, "x.jsonl")])).code, 1);
  });
});

describe("cli plumbing", () => {
  test("unknown command is a usage error (exit 1); --help exits 0", async () => {
    assert.equal((await cli(["bogus"])).code, 1);
    const h = await cli(["--help"]);
    assert.equal(h.code, 0);
    assert.match(h.out, /capture[\s\S]*status[\s\S]*inspect[\s\S]*clear[\s\S]*rescue/);
  });
});
