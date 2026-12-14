import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  entriesToChanges,
  getBranch,
  getDiffSnippets,
  getHeadSha,
  getRepoRoot,
  getStatus,
  parseStatusZ,
  run,
} from "../src/core/git.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
const repo = (o?: { commit?: boolean }) => { const d = makeRepo(o); dirs.push(d); return d; };

describe("run()", () => {
  test("times out and reports timedOut instead of throwing", () => {
    const r = run(process.execPath, ["-e", "setTimeout(()=>{},10000)"], process.cwd(), 300);
    assert.equal(r.ok, false);
    assert.equal(r.timedOut, true);
  });

  test("missing binary returns ok=false", () => {
    assert.equal(run("definitely-not-a-real-binary-xyz", [], process.cwd()).ok, false);
  });
});

describe("parseStatusZ", () => {
  test("plain, rename (extra path token), untracked", () => {
    const out = "M  a.txt\0 M b.txt\0R  new name.txt\0old name.txt\0?? c.txt\0";
    assert.deepEqual(parseStatusZ(out), [
      { x: "M", y: " ", path: "a.txt", origPath: null },
      { x: " ", y: "M", path: "b.txt", origPath: null },
      { x: "R", y: " ", path: "new name.txt", origPath: "old name.txt" },
      { x: "?", y: "?", path: "c.txt", origPath: null },
    ]);
  });

  test("empty output", () => assert.deepEqual(parseStatusZ(""), []));
});

describe("entriesToChanges", () => {
  test("MM yields a staged and an unstaged entry; ignored files are skipped", () => {
    const c = entriesToChanges([
      { x: "M", y: "M", path: "a", origPath: null },
      { x: "!", y: "!", path: "ignored", origPath: null },
    ]);
    assert.deepEqual(c.map((x) => [x.path, x.change, x.staged]), [
      ["a", "modified", true],
      ["a", "modified", false],
    ]);
  });

  test("unmerged becomes a single modified entry", () => {
    const c = entriesToChanges([{ x: "U", y: "U", path: "m", origPath: null }]);
    assert.equal(c.length, 1);
    assert.equal(c[0]!.change, "modified");
  });
});

describe("repo queries", () => {
  test("clean repo", () => {
    const d = repo();
    assert.equal(getBranch(d), "main");
    assert.match(getHeadSha(d)!, /^[0-9a-f]{40}$/);
    assert.deepEqual(getStatus(d), []);
    assert.ok(getRepoRoot(d));
  });

  test("subdirectory resolves to the worktree root", () => {
    const d = repo();
    write(d, "sub/x.txt", "x");
    const root = getRepoRoot(path.join(d, "sub"))!;
    assert.equal(fs.realpathSync.native(root).toLowerCase(), fs.realpathSync.native(d).toLowerCase());
  });

  test("unborn branch: no HEAD sha, branch name still known", () => {
    const d = repo({ commit: false });
    assert.equal(getHeadSha(d), null);
    assert.equal(getBranch(d), "main");
    write(d, "n.txt", "n");
    assert.deepEqual(entriesToChanges(getStatus(d)!).map((c) => c.change), ["untracked"]);
  });

  test("detached HEAD: branch is null, sha present", () => {
    const d = repo();
    git(d, "checkout", "-q", "--detach");
    assert.equal(getBranch(d), null);
    assert.ok(getHeadSha(d));
  });

  test("non-git folder: no root", () => {
    const d = tmpDir(); dirs.push(d);
    assert.equal(getRepoRoot(d), null);
    assert.equal(getStatus(d), null);
  });

  test("modified, staged, both, deleted, untracked", () => {
    const d = repo();
    write(d, "a.txt", "changed\n");                       // unstaged
    write(d, "b.txt", "changed\n"); git(d, "add", "b.txt"); // staged
    write(d, "b.txt", "changed again\n");                 // now staged + unstaged
    write(d, "new.txt", "n");                             // untracked
    const c = entriesToChanges(getStatus(d)!).map((x) => `${x.path}:${x.change}:${x.staged}`);
    assert.deepEqual(c, [
      "a.txt:modified:false",
      "b.txt:modified:true",
      "b.txt:modified:false",
      "new.txt:untracked:false",
    ]);
  });

  test("deleted and staged deletion", () => {
    const d = repo();
    fs.unlinkSync(path.join(d, "a.txt"));
    git(d, "rm", "-q", "b.txt");
    const c = entriesToChanges(getStatus(d)!).map((x) => `${x.path}:${x.change}:${x.staged}`);
    assert.deepEqual(c, ["a.txt:deleted:false", "b.txt:deleted:true"]);
  });

  test("rename keeps the new path (names with spaces and unicode survive -z)", () => {
    const d = repo();
    git(d, "mv", "a.txt", "dir name/héllo wörld.txt".replace("dir name/", ""));
    const c = entriesToChanges(getStatus(d)!);
    assert.deepEqual(c.map((x) => [x.path, x.change, x.staged]), [["héllo wörld.txt", "renamed", true]]);
  });

  test("untracked files in new directories are listed individually", () => {
    const d = repo();
    write(d, "newdir/one.txt", "1");
    write(d, "newdir/two.txt", "2");
    assert.deepEqual(entriesToChanges(getStatus(d)!).map((x) => x.path), ["newdir/one.txt", "newdir/two.txt"]);
  });
});

describe("getDiffSnippets", () => {
  test("staged and unstaged diffs are separate, source is git_verified", () => {
    const d = repo();
    write(d, "a.txt", "alpha\nstaged line\n"); git(d, "add", "a.txt");
    write(d, "a.txt", "alpha\nstaged line\nworktree line\n");
    const s = getDiffSnippets(d, entriesToChanges(getStatus(d)!));
    assert.equal(s.length, 2);
    const staged = s.find((x) => x.staged)!;
    const wt = s.find((x) => !x.staged)!;
    assert.match(staged.patch, /\+staged line/);
    assert.ok(!staged.patch.includes("worktree line"));
    assert.match(wt.patch, /\+worktree line/);
    assert.equal(staged.source, "git_verified");
  });

  test("untracked files get no snippet", () => {
    const d = repo();
    write(d, "u.txt", "x");
    assert.deepEqual(getDiffSnippets(d, entriesToChanges(getStatus(d)!)), []);
  });

  test("sensitive file is listed as changed but its diff body is never captured", () => {
    const d = repo({ commit: false });
    write(d, ".env", "KEY=one\n"); write(d, "a.txt", "a\n");
    git(d, "add", "-f", "."); git(d, "commit", "-q", "-m", "x");
    write(d, ".env", "KEY=two-super-secret\n"); write(d, "a.txt", "b\n");
    const changes = entriesToChanges(getStatus(d)!);
    assert.ok(changes.some((c) => c.path === ".env"));
    const s = getDiffSnippets(d, changes);
    assert.deepEqual(s.map((x) => x.path), ["a.txt"]);
    assert.ok(!JSON.stringify(s).includes("super-secret"));
  });

  test("secrets inside a normal diff are redacted", () => {
    const d = repo();
    write(d, "a.txt", "alpha\npassword=hunter2hunter2\n");
    const s = getDiffSnippets(d, entriesToChanges(getStatus(d)!));
    assert.ok(!s[0]!.patch.includes("hunter2"));
    assert.ok(s[0]!.patch.includes("[REDACTED]"));
  });

  test("per-file cap truncates and flags it", () => {
    const d = repo();
    write(d, "a.txt", "x\n".repeat(5000));
    const s = getDiffSnippets(d, entriesToChanges(getStatus(d)!));
    assert.equal(s[0]!.truncated, true);
    assert.ok(s[0]!.patch.length <= 4096);
  });

  test("max 10 files and a 24 KB total", () => {
    const d = repo({ commit: false });
    for (let i = 0; i < 15; i++) write(d, `f${String(i).padStart(2, "0")}.txt`, "seed\n");
    git(d, "add", "."); git(d, "commit", "-q", "-m", "x");
    for (let i = 0; i < 15; i++) write(d, `f${String(i).padStart(2, "0")}.txt`, "line\n".repeat(2000));
    const changes = entriesToChanges(getStatus(d)!);
    const s = getDiffSnippets(d, changes);
    assert.equal(s.length, 6); // 6 * 4096 = 24576 hits the total cap before the 10-file cap
    assert.ok(s.reduce((n, x) => n + x.patch.length, 0) <= 24 * 1024);
    assert.equal(getDiffSnippets(d, changes, { perFileChars: 100 }).length, 10);
  });

  test("CRLF in diff output is normalised", () => {
    const d = repo();
    write(d, "a.txt", "alpha\r\nwindows line\r\n");
    const s = getDiffSnippets(d, entriesToChanges(getStatus(d)!));
    assert.ok(!s[0]!.patch.includes("\r"));
  });
});
