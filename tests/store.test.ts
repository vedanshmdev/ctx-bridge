import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  atomicWriteFile,
  clearState,
  ctxPaths,
  handoffInSync,
  hashContent,
  readState,
  regenerateHandoffIfStale,
  renameWithRetry,
  withLock,
  writeState,
} from "../src/core/store.js";
import { parseFooterHash } from "../src/core/render.js";
import { makeState } from "./helpers/fixtures.js";
import { rm } from "./helpers/repo.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctxb-")); });
afterEach(() => { rm(dir); });

function codeErr(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("writeState / readState", () => {
  test("round trips and writes both files with no leftovers", () => {
    const s = makeState();
    writeState(dir, s);
    const p = ctxPaths(dir);
    assert.deepEqual(readState(dir).state, s);
    assert.ok(fs.existsSync(p.handoff));
    assert.ok(!fs.existsSync(p.state + ".tmp"));
    assert.ok(!fs.existsSync(p.handoff + ".tmp"));
    assert.ok(!fs.existsSync(p.lock));
  });

  test("HANDOFF.md footer matches state.json hash", () => {
    writeState(dir, makeState());
    const p = ctxPaths(dir);
    const hash = hashContent(fs.readFileSync(p.state, "utf8"));
    assert.equal(parseFooterHash(fs.readFileSync(p.handoff, "utf8")), hash.slice(0, 16));
    assert.equal(handoffInSync(dir), true);
  });

  test("HANDOFF.md stays within the 1500 char budget", () => {
    writeState(dir, makeState({ files: 100, goal: "g".repeat(5000) }));
    assert.ok(fs.readFileSync(ctxPaths(dir).handoff, "utf8").length <= 1500);
  });

  test("readState on empty dir returns null", () => {
    assert.deepEqual(readState(dir), { state: null, corruptPath: null });
  });
});

describe("hand-edited / out-of-sync HANDOFF.md", () => {
  test("mismatch is detected and regenerated from state.json", () => {
    writeState(dir, makeState());
    const p = ctxPaths(dir);
    fs.writeFileSync(p.handoff, "tampered\n");
    assert.equal(handoffInSync(dir), false);
    assert.equal(regenerateHandoffIfStale(dir), true);
    assert.equal(handoffInSync(dir), true);
    assert.equal(regenerateHandoffIfStale(dir), false); // already in sync
  });

  test("missing HANDOFF.md is regenerated", () => {
    writeState(dir, makeState());
    fs.unlinkSync(ctxPaths(dir).handoff);
    assert.equal(regenerateHandoffIfStale(dir), true);
    assert.ok(fs.existsSync(ctxPaths(dir).handoff));
  });
});

describe("corrupt state recovery", () => {
  for (const [name, content] of [
    ["garbage", "{{not json"],
    ["truncated", '{"workspace": {'],
    ["wrong shape", '{"hello": 1}'],
    ["empty", ""],
  ] as const) {
    test(`${name}: renamed aside, returns null, next write works`, () => {
      const p = ctxPaths(dir);
      fs.mkdirSync(p.dir, { recursive: true });
      fs.writeFileSync(p.state, content);
      const r = readState(dir);
      assert.equal(r.state, null);
      assert.ok(r.corruptPath && /state\.json\.corrupt-/.test(r.corruptPath));
      assert.equal(fs.readFileSync(r.corruptPath, "utf8"), content);
      assert.ok(!fs.existsSync(p.state));
      writeState(dir, makeState());
      assert.ok(readState(dir).state);
    });
  }
});

describe("atomic write", () => {
  test("failed rename leaves the original untouched and no tmp file", () => {
    const f = path.join(dir, "x.json");
    fs.writeFileSync(f, "original");
    assert.throws(() => atomicWriteFile(f, "new", { rename: () => { throw codeErr("EIO"); } }));
    assert.equal(fs.readFileSync(f, "utf8"), "original");
    assert.ok(!fs.existsSync(f + ".tmp"));
  });

  test("uses <file>.tmp as the staging name", () => {
    const f = path.join(dir, "x.json");
    let seen = "";
    atomicWriteFile(f, "data", { rename: (from, to) => { seen = from; fs.renameSync(from, to); } });
    assert.equal(seen, f + ".tmp");
    assert.equal(fs.readFileSync(f, "utf8"), "data");
  });

  test("stale tmp from a crashed writer is overwritten", () => {
    const f = path.join(dir, "x.json");
    fs.writeFileSync(f + ".tmp", "half-written garbage");
    atomicWriteFile(f, "good");
    assert.equal(fs.readFileSync(f, "utf8"), "good");
  });
});

describe("rename retry", () => {
  test("retries EPERM/EBUSY then succeeds", () => {
    let calls = 0;
    renameWithRetry("a", "b", () => { if (++calls <= 3) throw codeErr(calls === 1 ? "EPERM" : "EBUSY"); });
    assert.equal(calls, 4);
  });

  test("gives up after 5 retries (6 attempts)", () => {
    let calls = 0;
    assert.throws(() => renameWithRetry("a", "b", () => { calls++; throw codeErr("EPERM"); }), /EPERM/);
    assert.equal(calls, 6);
  });

  test("non-retryable errors throw immediately", () => {
    let calls = 0;
    assert.throws(() => renameWithRetry("a", "b", () => { calls++; throw codeErr("ENOENT"); }));
    assert.equal(calls, 1);
  });
});

describe("lock", () => {
  test("is released after fn, and also when fn throws", () => {
    const p = ctxPaths(dir);
    withLock(dir, () => assert.ok(fs.existsSync(p.lock)));
    assert.ok(!fs.existsSync(p.lock));
    assert.throws(() => withLock(dir, () => { throw new Error("boom"); }), /boom/);
    assert.ok(!fs.existsSync(p.lock));
  });

  test("a fresh lock held by someone else times out", () => {
    const p = ctxPaths(dir);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.lock, JSON.stringify({ pid: 1, ts: Date.now() }));
    assert.throws(() => withLock(dir, () => 1, { lockTimeoutMs: 100 }), /timed out/);
    assert.ok(fs.existsSync(p.lock)); // not ours, not removed
  });

  test("transient EPERM/EACCES/EBUSY on create (win32 delete-pending) is retried, not thrown", () => {
    const real = fsDefault.openSync;
    let failures = 0;
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      let left = 3;
      fsDefault.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
        if (String(p).endsWith(".lock") && left-- > 0) { failures++; throw codeErr(code); }
        return (real as (...a: unknown[]) => number)(p, ...rest);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      try {
        assert.equal(withLock(dir, () => code, { lockTimeoutMs: 2000 }), code);
      } finally {
        fsDefault.openSync = real;
        syncBuiltinESMExports();
      }
    }
    assert.equal(failures, 9);
    assert.ok(!fs.existsSync(ctxPaths(dir).lock));
  });

  test("a persistent EPERM times out with the error code in the message", () => {
    const real = fsDefault.openSync;
    fsDefault.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).endsWith(".lock")) throw codeErr("EPERM");
      return (real as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => withLock(dir, () => 1, { lockTimeoutMs: 100 }), /timed out waiting for .*\(EPERM\)/);
    } finally {
      fsDefault.openSync = real;
      syncBuiltinESMExports();
    }
  });

  test("a non-retryable error (ENOENT) is thrown immediately", () => {
    const real = fsDefault.openSync;
    fsDefault.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).endsWith(".lock")) throw codeErr("ENOENT");
      return (real as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => withLock(dir, () => 1, { lockTimeoutMs: 5000 }), /ENOENT/);
    } finally {
      fsDefault.openSync = real;
      syncBuiltinESMExports();
    }
  });

  test("a stale lock (> 10 s) is broken", () => {
    const p = ctxPaths(dir);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.lock, JSON.stringify({ pid: 1, ts: Date.now() - 20_000 }));
    assert.equal(withLock(dir, () => "ok", { lockTimeoutMs: 500 }), "ok");
    assert.ok(!fs.existsSync(p.lock));
  });

  test("an unparseable old lock is judged by mtime", () => {
    const p = ctxPaths(dir);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.lock, "???");
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(p.lock, old, old);
    assert.equal(withLock(dir, () => "ok", { lockTimeoutMs: 500 }), "ok");
  });
});

describe("concurrent writers", () => {
  test("separate processes never tear state.json or HANDOFF.md", async () => {
    const helper = path.join(import.meta.dirname, "helpers", "writer.ts");
    const writers = 4;
    const writes = 6;
    const results = await Promise.all(
      Array.from({ length: writers }, (_, i) =>
        new Promise<{ code: number | null; err: string }>((resolve) => {
          const child = spawn(process.execPath, ["--import", "tsx", helper, dir, String(i + 1), String(writes)], {
            stdio: ["ignore", "ignore", "pipe"],
          });
          let err = "";
          child.stderr.on("data", (d) => { err += String(d); });
          child.on("close", (code) => resolve({ code, err }));
        }),
      ),
    );
    for (const r of results) assert.equal(r.code, 0, r.err);

    const p = ctxPaths(dir);
    const parsed = JSON.parse(fs.readFileSync(p.state, "utf8")); // would throw if torn
    assert.equal(parsed.capture.schemaVersion, "1");
    assert.equal(readState(dir).corruptPath, null);
    assert.equal(handoffInSync(dir), true);
    assert.ok(!fs.existsSync(p.state + ".tmp"));
    assert.ok(!fs.existsSync(p.handoff + ".tmp"));
    assert.ok(!fs.existsSync(p.lock));
    assert.deepEqual(fs.readdirSync(p.dir).sort(), ["HANDOFF.md", "state.json"]);
  });
});

describe("clearState", () => {
  test("removes both files, reports whether anything was removed", () => {
    writeState(dir, makeState());
    assert.equal(clearState(dir), true);
    assert.ok(!fs.existsSync(ctxPaths(dir).state));
    assert.ok(!fs.existsSync(ctxPaths(dir).handoff));
    assert.equal(clearState(dir), false);
  });

  test("no .ctx dir is not an error", () => {
    assert.equal(clearState(dir), false);
  });
});
