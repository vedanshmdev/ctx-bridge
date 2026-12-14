import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  PRECOMPACT_MAX_BYTES,
  appendCaptureLog,
  parseHookPayload,
  planHookCapture,
  statusForEvent,
  withDeadline,
  type HookFlags,
  type HookPayload,
} from "../src/core/hook.js";
import { makeRepo, rm, tmpDir, write } from "./helpers/repo.js";

const flags = (over: Partial<HookFlags> = {}): HookFlags => ({ agent: "claude-code", cwd: "/fallback", ...over });
const stop: HookPayload = {
  hook_event_name: "Stop",
  session_id: "sess-9",
  transcript_path: "/t/s.jsonl",
  cwd: "/proj",
  last_assistant_message: "All done.",
};

function capture(p: ReturnType<typeof planHookCapture>) {
  assert.equal(p.kind, "capture");
  return p.kind === "capture" ? p.input : (undefined as never);
}

describe("parseHookPayload", () => {
  test("keeps known fields of the right type", () => {
    const p = parseHookPayload(JSON.stringify({ ...stop, stop_hook_active: true, extra: 1 }));
    assert.deepEqual(p, { ...stop, stop_hook_active: true });
  });
  test("wrong-typed fields are dropped, not coerced", () => {
    assert.deepEqual(parseHookPayload('{"cwd": 5, "stop_hook_active": "yes", "session_id": "ok"}'), { session_id: "ok" });
  });
  test("BOM and surrounding whitespace are tolerated", () => {
    assert.equal(parseHookPayload('﻿  {"cwd":"/x"}\n')?.cwd, "/x");
  });
  test("empty, garbage, arrays and scalars give null", () => {
    for (const raw of ["", "   ", "{{nope", "[1,2]", "42", "null", '"str"']) assert.equal(parseHookPayload(raw), null, raw);
  });
});

describe("planHookCapture: event selection", () => {
  test("event comes from hook_event_name when --event is absent", () => {
    assert.equal(capture(planHookCapture(stop, flags())).trigger, "Stop");
  });
  test("an explicit --event overrides stdin", () => {
    assert.equal(capture(planHookCapture(stop, flags({ event: "Interrupt" }))).trigger, "Interrupt");
  });
  test("unknown event falls back to manual with a warning", () => {
    const p = planHookCapture({ ...stop, hook_event_name: "Bogus" }, flags());
    assert.equal(capture(p).trigger, "manual");
    assert.match(p.warnings[0]!, /unknown event "Bogus"/);
  });
  test("no event anywhere falls back to manual with a warning", () => {
    const p = planHookCapture(null, flags());
    assert.equal(capture(p).trigger, "manual");
    assert.match(p.warnings[0]!, /falling back to manual/);
  });
  test("a valid event produces no warnings", () => assert.deepEqual(planHookCapture(stop, flags()).warnings, []));
});

describe("planHookCapture: skipping", () => {
  test("stop_hook_active skips the work", () => {
    const p = planHookCapture({ ...stop, stop_hook_active: true }, flags());
    assert.equal(p.kind, "skip");
    assert.equal(p.kind === "skip" && p.reason, "stop_hook_active");
  });
  test("stop_hook_active=false does not skip", () => assert.equal(planHookCapture({ ...stop, stop_hook_active: false }, flags()).kind, "capture"));
  test("SessionStart is left to inject", () => {
    assert.equal(planHookCapture({ ...stop, hook_event_name: "SessionStart" }, flags()).kind, "skip");
  });
});

describe("planHookCapture: field mapping", () => {
  test("Stop: stdin message, session, transcript, cwd", () => {
    const i = capture(planHookCapture(stop, flags()));
    assert.deepEqual(
      [i.cwd, i.sessionId, i.transcriptPath, i.lastMessage, i.statusHint, i.apiError],
      ["/proj", "sess-9", "/t/s.jsonl", "All done.", "in_progress", undefined],
    );
  });
  test("payload cwd beats the fallback; fallback used when absent", () => {
    assert.equal(capture(planHookCapture(stop, flags())).cwd, "/proj");
    assert.equal(capture(planHookCapture({ hook_event_name: "Stop" }, flags())).cwd, "/fallback");
  });
  test("explicit flags beat stdin fields", () => {
    const i = capture(planHookCapture(stop, flags({ sessionId: "f", transcript: "/f.jsonl", lastMessage: "from flag" })));
    assert.deepEqual([i.sessionId, i.transcriptPath, i.lastMessage], ["f", "/f.jsonl", "from flag"]);
  });
  test("StopFailure rate_limit -> rate_limited; its message is an API error, not a note", () => {
    const i = capture(planHookCapture({ ...stop, hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" }, flags()));
    assert.equal(i.statusHint, "rate_limited");
    assert.equal(i.lastMessage, null);
    assert.deepEqual(i.apiError, { kind: "rate_limit", message: "API Error: Rate limit reached" });
  });
  test("StopFailure with any other error -> blocked; missing error -> unknown/blocked", () => {
    for (const error of ["server_error", "authentication_failed", "billing_error", "max_output_tokens"]) {
      assert.equal(capture(planHookCapture({ ...stop, hook_event_name: "StopFailure", error }, flags())).statusHint, "blocked", error);
    }
    const i = capture(planHookCapture({ hook_event_name: "StopFailure" }, flags()));
    assert.equal(i.statusHint, "blocked");
    assert.equal(i.apiError?.kind, "unknown");
  });
  test("Interrupt -> in_progress, no apiError", () => {
    const i = capture(planHookCapture({ ...stop, hook_event_name: "Interrupt" }, flags()));
    assert.deepEqual([i.statusHint, i.apiError], ["in_progress", undefined]);
  });
  test("PreCompact caps transcript parsing; Stop does not", () => {
    assert.equal(capture(planHookCapture({ ...stop, hook_event_name: "PreCompact" }, flags())).transcriptMaxBytes, PRECOMPACT_MAX_BYTES);
    assert.equal(capture(planHookCapture(stop, flags())).transcriptMaxBytes, undefined);
  });
  test("statusForEvent", () => {
    assert.equal(statusForEvent("StopFailure", { error: "rate_limit" }), "rate_limited");
    assert.equal(statusForEvent("StopFailure", null), "blocked");
    assert.equal(statusForEvent("Stop", null), "in_progress");
  });
});

describe("withDeadline", () => {
  test("returns the value when work finishes in time", async () => {
    assert.deepEqual(await withDeadline(Promise.resolve(7), 500), { timedOut: false, value: 7 });
  });
  test("reports a timeout without waiting for the work", async () => {
    const t0 = Date.now();
    const r = await withDeadline(new Promise(() => undefined), 80);
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - t0 < 1000);
  });
  test("a rejection is returned, never thrown", async () => {
    const boom = new Error("boom");
    assert.equal((await withDeadline(Promise.reject(boom), 500)).error, boom);
  });
});

describe("appendCaptureLog", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rm(dirs.pop()!); });

  test("appends timestamped, redacted lines under .ctx/", () => {
    const d = tmpDir(); dirs.push(d);
    appendCaptureLog(d, "error: failed with password=hunter2hunter2");
    appendCaptureLog(d, "second");
    const lines = fs.readFileSync(path.join(d, ".ctx", "capture.log"), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^\d{4}-\d\d-\d\dT[\d:.]+Z error: failed with password=\[REDACTED\]$/);
  });

  test("a cwd inside a repo logs to the repo-root .ctx, not the subdirectory", () => {
    const d = makeRepo(); dirs.push(d);
    write(d, "sub/x.txt", "x");
    appendCaptureLog(path.join(d, "sub"), "from a subdirectory");
    assert.ok(fs.existsSync(path.join(d, ".ctx", "capture.log")));
    assert.ok(!fs.existsSync(path.join(d, "sub", ".ctx")));
  });

  test("never creates directories for a cwd that does not exist", () => {
    const d = tmpDir(); dirs.push(d);
    const ghost = path.join(d, "ghost", "dir");
    appendCaptureLog(ghost, "x");
    assert.ok(!fs.existsSync(path.join(d, "ghost")));
  });

  test("never throws when .ctx cannot be created", () => {
    const d = tmpDir(); dirs.push(d);
    fs.writeFileSync(path.join(d, ".ctx"), "i am a file");
    assert.doesNotThrow(() => appendCaptureLog(d, "x"));
  });
});
