import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { renderLayer1, renderHandoffFile, parseFooterHash, footerFor, LAYER1_MAX_CHARS } from "../src/core/render.js";
import { makeState } from "./helpers/fixtures.js";

describe("renderLayer1", () => {
  test("small state renders everything with provenance markers", () => {
    const out = renderLayer1(makeState());
    assert.match(out, /^# Handoff in_progress \| main@3b36db8 \| 2026-12-14T10:30Z/);
    assert.match(out, /Goal \[inferred\]: Implement the store/);
    assert.match(out, /Files \[git\] \(2\): M\* src\/file0\.ts, M src\/file1\.ts/);
    assert.match(out, /Blocker \[test\]: tsc fails/);
    assert.match(out, /Rejected: SQLite/);
    assert.match(out, /Next \[agent\]: Add tests/);
    assert.ok(out.length <= LAYER1_MAX_CHARS);
  });

  test("partial (non-git) is labelled", () => {
    const s = makeState();
    s.workspace.isGitRepo = false;
    s.workspace.branch = null;
    s.workspace.baseCommitSha = null;
    s.workspace.confidence = "partial";
    assert.match(renderLayer1(s), /PARTIAL \(no git\)/);
  });

  test("no blocker and no files", () => {
    const s = makeState({ files: 0 });
    s.summary.activeBlocker = null;
    const out = renderLayer1(s);
    assert.match(out, /Files: none/);
    assert.ok(!out.includes("Blocker"));
  });

  test("mixed file sources get per-file markers", () => {
    const s = makeState();
    s.summary.modifiedFiles[1]!.source = "transcript_inferred";
    assert.match(renderLayer1(s), /M src\/file1\.ts \[inferred\]/);
  });

  test("budget step 1: rejectedApproaches dropped first", () => {
    const s = makeState();
    s.summary.rejectedApproaches = [{ value: "r".repeat(1400), source: "agent_recorded" }];
    const out = renderLayer1(s);
    assert.ok(out.length <= LAYER1_MAX_CHARS);
    assert.ok(!out.includes("Rejected"));
    assert.match(out, /Files \[git\] \(2\)/); // files untouched
    assert.match(out, /Goal \[inferred\]: Implement the store$/m); // goal untouched
  });

  test("budget step 2: files capped to 8 plus +N more", () => {
    const s = makeState({ files: 200 });
    s.summary.rejectedApproaches = [];
    const out = renderLayer1(s);
    assert.ok(out.length <= LAYER1_MAX_CHARS);
    assert.match(out, /\(200\):/);
    assert.match(out, /\+192 more/);
    assert.ok(out.includes("src/file7.ts") && !out.includes("src/file8.ts"));
    assert.match(out, /Goal \[inferred\]: Implement the store$/m);
  });

  test("budget step 3: goal shortened after files are capped", () => {
    const s = makeState({ files: 8, goal: "g".repeat(3000) });
    s.summary.rejectedApproaches = [];
    const out = renderLayer1(s);
    assert.ok(out.length <= LAYER1_MAX_CHARS);
    const goal = /Goal \[inferred\]: (.*)/.exec(out)![1]!;
    assert.ok(goal.endsWith("…") && goal.length < 3000);
    assert.match(out, /Files \[git\] \(8\): .*src\/file7\.ts/); // 8 files still shown
  });

  test("blocker and nextStep are never dropped, even when huge", () => {
    const s = makeState({ files: 30, goal: "g".repeat(2000) });
    s.summary.activeBlocker = { value: "b".repeat(3000), source: "test_output_observed" };
    s.summary.nextStep = { value: "n".repeat(3000), source: "agent_recorded" };
    const out = renderLayer1(s);
    assert.ok(out.length <= LAYER1_MAX_CHARS, String(out.length));
    assert.match(out, /Blocker \[test\]: b+/);
    assert.match(out, /Next \[agent\]: n+/);
  });

  test("respects a custom maxChars", () => {
    const out = renderLayer1(makeState({ files: 40 }), 300);
    assert.ok(out.length <= 300);
    assert.match(out, /Next \[agent\]/);
  });

  test("multi-line values collapse to one line", () => {
    const s = makeState();
    s.summary.nextStep = { value: "line1\n\nline2\r\n  line3", source: "agent_recorded" };
    assert.match(renderLayer1(s), /Next \[agent\]: line1 line2 line3/);
  });

  test("secrets in any field are redacted in the render", () => {
    const s = makeState();
    s.summary.goal.value = "use token=hunter2secret to call api";
    s.summary.nextStep.value = "export key sk-" + "abcdefghijklmnopqrstuvwxyz123456";
    const out = renderLayer1(s);
    assert.ok(!out.includes("hunter2secret"));
    assert.ok(!out.includes("abcdefghijklmnopqrstuvwxyz"));
    assert.ok(out.includes("[REDACTED]"));
  });
});

describe("renderHandoffFile", () => {
  test("includes footer and total length stays within budget", () => {
    const s = makeState({ files: 80, goal: "g".repeat(4000) });
    const md = renderHandoffFile(s, "ab".repeat(32));
    assert.ok(md.length <= LAYER1_MAX_CHARS, String(md.length));
    assert.equal(parseFooterHash(md), "abababababababab");
    assert.ok(md.trimEnd().endsWith(footerFor("ab".repeat(32))));
  });

  test("parseFooterHash returns null without a footer", () => {
    assert.equal(parseFooterHash("# nothing here"), null);
  });
});
