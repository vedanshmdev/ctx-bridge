import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { STALE_AFTER_MS, buildHandoffText, formatAge, freshnessWarnings } from "../src/core/inject.js";
import { runCapture } from "../src/core/compile.js";
import { ctxPaths, writeState } from "../src/core/store.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";
import { makeState } from "./helpers/fixtures.js";
import { toolResult, toolUse, userText, writeTranscript } from "./helpers/transcript.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
const repo = () => { const d = makeRepo(); dirs.push(d); return d; };
const cap = (cwd: string, extra: object = {}) => runCapture({ cwd, agent: "claude-code", trigger: "Stop", ...extra });

describe("buildHandoffText", () => {
  test("no state: empty output", () => assert.deepEqual(buildHandoffText(repo()), { text: "", freshness: null, state: null }));

  test("source=clear: empty output even when state exists", async () => {
    const d = repo(); await cap(d);
    assert.equal(buildHandoffText(d, { source: "clear" }).text, "");
  });

  test("startup, resume, compact and fork all inject", async () => {
    const d = repo(); await cap(d);
    for (const source of ["startup", "resume", "compact", "fork"]) assert.ok(buildHandoffText(d, { source }).text, source);
  });

  test("fresh state: heading + Layer 1, no warnings", async () => {
    const d = repo(); await cap(d);
    const { text, freshness } = buildHandoffText(d);
    assert.deepEqual(freshness, { kind: "fresh" });
    assert.match(text, /^ctx-handover: handoff from the previous session \(claude-code, Stop\):\n# Handoff in_progress \| main@/);
    assert.ok(!/DRIFTED|DIVERGED|STALE|PARTIAL/.test(text));
  });

  test("drifted: warning lists the changed paths and says goal/next step predate them", async () => {
    const d = repo(); await cap(d);
    write(d, "a.txt", "edited after checkpoint\n");
    const { text } = buildHandoffText(d);
    assert.match(text, /DRIFTED: 1 file\(s\) changed since the checkpoint \(a\.txt\)\. Goal and next step predate these edits\./);
  });

  test("diverged: head and branch", async () => {
    const d = repo(); await cap(d);
    write(d, "c.txt", "c"); git(d, "add", "."); git(d, "commit", "-q", "-m", "c");
    assert.match(buildHandoffText(d).text, /DIVERGED: HEAD has moved/);
    git(d, "checkout", "-q", "-b", "other");
    assert.match(buildHandoffText(d).text, /DIVERGED: the branch has changed/);
  });

  test("partial (no git): PARTIAL prefix", async () => {
    const d = tmpDir(); dirs.push(d);
    write(d, "a.ts", "a");
    const f = writeTranscript([userText("g"), toolUse("1", "Edit", { file_path: path.join(d, "a.ts") })]);
    dirs.push(path.dirname(f));
    await cap(d, { transcriptPath: f });
    assert.match(buildHandoffText(d).text, /PARTIAL \(no git\):/);
  });

  test("stale: older than 24h adds a STALE line", () => {
    const s = makeState();
    const now = Date.parse(s.capture.capturedAt) + STALE_AFTER_MS + 3 * 3600_000;
    const w = freshnessWarnings(s, { kind: "fresh" }, now);
    assert.deepEqual(w, ["STALE: checkpoint is 1d ago; verify it still applies."]);
    assert.deepEqual(freshnessWarnings(s, { kind: "fresh" }, Date.parse(s.capture.capturedAt) + 3600_000), []);
  });

  test("drift warning caps the path list at 5", () => {
    const w = freshnessWarnings(makeState(), { kind: "drifted", changedPaths: ["a", "b", "c", "d", "e", "f", "g"] }, Date.parse(makeState().capture.capturedAt));
    assert.match(w[0]!, /7 file\(s\).*\(a, b, c, d, e, \+2 more\)/);
  });

  test("never exceeds maxChars, with warnings and a huge state", async () => {
    const d = repo();
    for (let i = 0; i < 40; i++) write(d, `src/some/long/path/file-number-${i}.ts`, "x");
    const f = writeTranscript([userText("g".repeat(3000)), toolUse("t", "Bash", { command: "npm test" }), toolResult("t", "# fail 3\n" + "x".repeat(900), true)]);
    dirs.push(path.dirname(f));
    await cap(d, { transcriptPath: f });
    write(d, "src/some/long/path/file-number-1.ts", "changed");
    for (const max of [1500, 700, 300, 120]) {
      const { text } = buildHandoffText(d, { maxChars: max });
      assert.ok(text.length <= max, `${text.length} > ${max}`);
      assert.ok(text.length > 0);
    }
  });

  test("blocker and next step survive the default budget even with warnings", async () => {
    const d = repo();
    const f = writeTranscript([userText("g"), toolUse("t", "Bash", { command: "npm test" }), toolResult("t", "# fail 2", true)]);
    dirs.push(path.dirname(f));
    await cap(d, { transcriptPath: f });
    write(d, "a.txt", "drift");
    const { text } = buildHandoffText(d);
    assert.match(text, /Blocker/);
    assert.match(text, /Next \[inferred\]/);
  });

  test("markdown format has no intro heading", async () => {
    const d = repo(); await cap(d);
    const { text } = buildHandoffText(d, { format: "markdown" });
    assert.ok(text.startsWith("# Handoff"));
  });

  test("secrets in stored state are redacted in the output", () => {
    const d = repo();
    const s = makeState();
    s.summary.nextStep.value = "use token=hunter2hunter2 to deploy";
    writeState(d, s);
    assert.ok(!buildHandoffText(d).text.includes("hunter2"));
  });
});

describe("inject is read-only", () => {
  test("a corrupt state.json is left in place (not quarantined) and yields no output", () => {
    const d = repo();
    const p = ctxPaths(d);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.state, "{{corrupt");
    assert.equal(buildHandoffText(d).text, "");
    assert.equal(fs.readFileSync(p.state, "utf8"), "{{corrupt");
    assert.deepEqual(fs.readdirSync(p.dir), ["state.json"]);
  });

  test("a tampered HANDOFF.md is not regenerated; no files are created", async () => {
    const d = repo(); await cap(d);
    const p = ctxPaths(d);
    fs.writeFileSync(p.handoff, "tampered");
    const before = fs.readdirSync(p.dir).sort();
    const stateBefore = fs.readFileSync(p.state, "utf8");
    buildHandoffText(d);
    assert.equal(fs.readFileSync(p.handoff, "utf8"), "tampered");
    assert.equal(fs.readFileSync(p.state, "utf8"), stateBefore);
    assert.deepEqual(fs.readdirSync(p.dir).sort(), before);
  });
});

describe("formatAge", () => {
  test("units", () => {
    assert.deepEqual([5_000, 125_000, 3 * 3600_000, 2 * 86400_000].map(formatAge), ["5s ago", "2m ago", "3h ago", "2d ago"]);
  });
});
