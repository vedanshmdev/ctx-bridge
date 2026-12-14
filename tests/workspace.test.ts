import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalizePath, computeFreshness, inspectWorkspace } from "../src/core/workspace.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
const repo = (o?: { commit?: boolean }) => { const d = makeRepo(o); dirs.push(d); return d; };

describe("canonicalizePath", () => {
  test("is stable and idempotent", () => {
    const d = repo();
    const c = canonicalizePath(d);
    assert.equal(canonicalizePath(c), c);
  });

  test("win32: forward slashes and lowercase drive letter", { skip: process.platform !== "win32" }, () => {
    const c = canonicalizePath(repo());
    assert.match(c, /^[a-z]:\//);
    assert.ok(!c.includes("\\"));
  });

  test("resolves symlinked / differently-cased spellings to one path", { skip: process.platform !== "win32" }, () => {
    const d = repo();
    assert.equal(canonicalizePath(d.toUpperCase()), canonicalizePath(d));
  });

  test("nonexistent path falls back instead of throwing", () => {
    assert.ok(canonicalizePath(path.join(tmpDir(), "nope", "x")));
  });
});

describe("inspectWorkspace: git", () => {
  test("clean repo is verified with branch and sha", () => {
    const d = repo();
    const { identity, changes } = inspectWorkspace(d);
    assert.equal(identity.isGitRepo, true);
    assert.equal(identity.confidence, "verified");
    assert.equal(identity.branch, "main");
    assert.match(identity.baseCommitSha!, /^[0-9a-f]{40}$/);
    assert.match(identity.workspaceFingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(changes, []);
    assert.deepEqual(identity.dirtyFileHashes, {});
  });

  test("subdirectory cwd gives the same identity as the root", () => {
    const d = repo();
    write(d, "sub/x.txt", "x");
    assert.deepEqual(inspectWorkspace(path.join(d, "sub")).identity, inspectWorkspace(d).identity);
  });

  test("dirty files are tagged git_verified", () => {
    const d = repo();
    write(d, "a.txt", "changed\n");
    write(d, "u.txt", "u");
    const { changes, identity } = inspectWorkspace(d);
    assert.deepEqual(changes.map((c) => [c.path, c.change, c.source]), [
      ["a.txt", "modified", "git_verified"],
      ["u.txt", "untracked", "git_verified"],
    ]);
    assert.deepEqual(Object.keys(identity.dirtyFileHashes), ["a.txt", "u.txt"]);
  });

  test("fingerprint is stable when nothing changes", () => {
    const d = repo();
    write(d, "a.txt", "changed\n");
    assert.equal(inspectWorkspace(d).identity.workspaceFingerprint, inspectWorkspace(d).identity.workspaceFingerprint);
  });

  test("fingerprint changes when an already-dirty file is edited again", () => {
    const d = repo();
    write(d, "a.txt", "one\n");
    const before = inspectWorkspace(d).identity.workspaceFingerprint;
    write(d, "a.txt", "two\n");
    assert.notEqual(inspectWorkspace(d).identity.workspaceFingerprint, before);
  });

  test("fingerprint changes on stage, commit, and branch switch", () => {
    const d = repo();
    write(d, "a.txt", "one\n");
    const f0 = inspectWorkspace(d).identity.workspaceFingerprint;
    git(d, "add", "a.txt");
    const f1 = inspectWorkspace(d).identity.workspaceFingerprint;
    git(d, "commit", "-q", "-m", "c");
    const f2 = inspectWorkspace(d).identity.workspaceFingerprint;
    git(d, "checkout", "-q", "-b", "feature");
    const f3 = inspectWorkspace(d).identity.workspaceFingerprint;
    assert.equal(new Set([f0, f1, f2, f3]).size, 4);
  });

  test(".ctx/ is excluded from changes and fingerprint", () => {
    const d = repo();
    const before = inspectWorkspace(d).identity.workspaceFingerprint;
    write(d, ".ctx/state.json", "{}");
    write(d, ".ctx/HANDOFF.md", "x");
    const after = inspectWorkspace(d);
    assert.equal(after.identity.workspaceFingerprint, before);
    assert.deepEqual(after.changes, []);
  });

  test("deleted file is handled", () => {
    const d = repo();
    fs.unlinkSync(path.join(d, "a.txt"));
    const { changes, identity } = inspectWorkspace(d);
    assert.equal(changes[0]!.change, "deleted");
    assert.ok(identity.dirtyFileHashes["a.txt"]);
  });

  test("large (> 1 MB) dirty file does not crash and is stable", () => {
    const d = repo();
    write(d, "big.bin", Buffer.alloc(1024 * 1024 + 10, 7));
    const a = inspectWorkspace(d).identity.workspaceFingerprint;
    assert.equal(inspectWorkspace(d).identity.workspaceFingerprint, a);
  });

  test("unborn branch is verified with null sha", () => {
    const d = repo({ commit: false });
    write(d, "n.txt", "n");
    const { identity } = inspectWorkspace(d);
    assert.equal(identity.confidence, "verified");
    assert.equal(identity.baseCommitSha, null);
    assert.equal(identity.branch, "main");
  });

  test("detached HEAD: null branch, sha present, still verified", () => {
    const d = repo();
    git(d, "checkout", "-q", "--detach");
    const { identity } = inspectWorkspace(d);
    assert.equal(identity.branch, null);
    assert.ok(identity.baseCommitSha);
    assert.equal(identity.confidence, "verified");
  });
});

describe("inspectWorkspace: non-git", () => {
  test("is partial, with no branch or sha", () => {
    const d = tmpDir(); dirs.push(d);
    const { identity, changes } = inspectWorkspace(d);
    assert.deepEqual(
      [identity.isGitRepo, identity.confidence, identity.branch, identity.baseCommitSha],
      [false, "partial", null, null],
    );
    assert.deepEqual(changes, []);
  });

  test("files come from transcript paths and are transcript_inferred", () => {
    const d = tmpDir(); dirs.push(d);
    write(d, "src/a.ts", "a");
    const { changes, identity } = inspectWorkspace(d, {
      transcriptPaths: [path.join(d, "src", "a.ts"), "missing.ts", path.join(tmpDir(), "outside.ts"), ".ctx/state.json"],
    });
    assert.deepEqual(changes.map((c) => [c.path, c.source]), [
      ["missing.ts", "transcript_inferred"],
      ["src/a.ts", "transcript_inferred"],
    ]);
    assert.deepEqual(Object.keys(identity.dirtyFileHashes), ["missing.ts", "src/a.ts"]);
  });

  test("fingerprint reflects the content of transcript files", () => {
    const d = tmpDir(); dirs.push(d);
    write(d, "a.ts", "1");
    const f1 = inspectWorkspace(d, { transcriptPaths: ["a.ts"] }).identity.workspaceFingerprint;
    write(d, "a.ts", "2");
    assert.notEqual(inspectWorkspace(d, { transcriptPaths: ["a.ts"] }).identity.workspaceFingerprint, f1);
  });
});

describe("computeFreshness", () => {
  test("fresh when nothing changed", () => {
    const d = repo();
    write(d, "a.txt", "wip\n");
    const saved = inspectWorkspace(d).identity;
    assert.deepEqual(computeFreshness(saved, inspectWorkspace(d).identity), { kind: "fresh" });
  });

  test("drifted lists exactly the changed paths", () => {
    const d = repo();
    write(d, "a.txt", "wip\n");
    const saved = inspectWorkspace(d).identity;
    write(d, "a.txt", "edited after checkpoint\n"); // already dirty, edited again
    write(d, "new.txt", "n");                       // newly dirty
    const f = computeFreshness(saved, inspectWorkspace(d).identity);
    assert.deepEqual(f, { kind: "drifted", changedPaths: ["a.txt", "new.txt"] });
  });

  test("drifted when a dirty file is reverted", () => {
    const d = repo();
    write(d, "a.txt", "wip\n");
    const saved = inspectWorkspace(d).identity;
    git(d, "checkout", "--", "a.txt");
    assert.deepEqual(computeFreshness(saved, inspectWorkspace(d).identity), { kind: "drifted", changedPaths: ["a.txt"] });
  });

  test("diverged: head", () => {
    const d = repo();
    const saved = inspectWorkspace(d).identity;
    write(d, "c.txt", "c"); git(d, "add", "."); git(d, "commit", "-q", "-m", "more");
    assert.deepEqual(computeFreshness(saved, inspectWorkspace(d).identity), { kind: "diverged", reason: "head" });
  });

  test("diverged: branch (same commit)", () => {
    const d = repo();
    const saved = inspectWorkspace(d).identity;
    git(d, "checkout", "-q", "-b", "other");
    assert.deepEqual(computeFreshness(saved, inspectWorkspace(d).identity), { kind: "diverged", reason: "branch" });
  });

  test("diverged: path (a different clone)", () => {
    const a = repo();
    const b = repo();
    assert.deepEqual(
      computeFreshness(inspectWorkspace(a).identity, inspectWorkspace(b).identity),
      { kind: "diverged", reason: "path" },
    );
  });

  test("unknown when either side is partial", () => {
    const g = inspectWorkspace(repo()).identity;
    const n = tmpDir(); dirs.push(n);
    const np = inspectWorkspace(n).identity;
    assert.deepEqual(computeFreshness(np, np), { kind: "unknown" });
    assert.deepEqual(computeFreshness(g, { ...g, confidence: "partial" }), { kind: "unknown" });
  });

  test("path comparison ignores case on win32", { skip: process.platform !== "win32" }, () => {
    const g = inspectWorkspace(repo()).identity;
    assert.deepEqual(
      computeFreshness(g, { ...g, canonicalRepoPath: g.canonicalRepoPath.toUpperCase() }),
      { kind: "fresh" },
    );
  });
});
