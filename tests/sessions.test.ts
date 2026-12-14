import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { claudeProjectsDir, findSessionById, listClaudeSessions, peekCwd, summarizeSessions } from "../src/core/sessions.js";
import { tmpDir, rm } from "./helpers/repo.js";
import { userText } from "./helpers/transcript.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });

/** Fake ~/.claude/projects with sessions given as [projectFolder, id, cwd, ageSeconds, prompt]. */
function fakeProjects(sessions: Array<[string, string, string | null, number, string]>): string {
  const root = tmpDir("ctxb-proj-");
  dirs.push(root);
  const now = Date.now();
  for (const [folder, id, cwd, age, prompt] of sessions) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    const entry = cwd === null ? { type: "queue-operation" } : { ...userText(prompt), cwd };
    fs.writeFileSync(file, JSON.stringify({ type: "mode", sessionId: id }) + "\n" + JSON.stringify(entry) + "\n");
    const t = new Date(now - age * 1000);
    fs.utimesSync(file, t, t);
  }
  return root;
}

describe("claudeProjectsDir", () => {
  test("honours CLAUDE_CONFIG_DIR", () => {
    assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: "/x/cfg" } as NodeJS.ProcessEnv), path.join("/x/cfg", "projects"));
  });
  test("defaults to ~/.claude/projects", () => {
    assert.match(claudeProjectsDir({} as NodeJS.ProcessEnv), /\.claude[\\/]projects$/);
  });
});

describe("peekCwd", () => {
  test("finds the first recorded cwd, skipping lines without one", () => {
    const root = fakeProjects([["p", "a", "c:\\repo", 10, "hi"]]);
    assert.equal(peekCwd(path.join(root, "p", "a.jsonl")), "c:\\repo");
  });
  test("null when none or unreadable", () => {
    const root = fakeProjects([["p", "a", null, 10, ""]]);
    assert.equal(peekCwd(path.join(root, "p", "a.jsonl")), null);
    assert.equal(peekCwd(path.join(root, "nope.jsonl")), null);
  });
});

describe("listClaudeSessions", () => {
  const repo = process.platform === "win32" ? "c:/work/repo" : "/work/repo";
  const other = process.platform === "win32" ? "c:/work/other" : "/work/other";
  const sub = repo + "/packages/sub";

  test("filters by the cwd recorded inside each file, newest first", () => {
    const root = fakeProjects([
      ["folder-a", "old", repo, 300, "old prompt"],
      ["folder-b", "mine-new", repo, 10, "new prompt"],
      ["folder-c", "theirs", other, 5, "other project"],
      ["folder-a", "nocwd", null, 1, ""],
    ]);
    const r = listClaudeSessions(repo, { projectsDir: root });
    assert.deepEqual(r.map((s) => s.id), ["mine-new", "old"]);
  });

  test("a session started in a subdirectory of the repo matches", () => {
    const root = fakeProjects([["f", "insub", sub, 5, "x"]]);
    assert.deepEqual(listClaudeSessions(repo, { projectsDir: root }).map((s) => s.id), ["insub"]);
  });

  test("a sibling with a shared name prefix does not match", () => {
    const root = fakeProjects([["f", "sibling", repo + "-2", 5, "x"]]);
    assert.deepEqual(listClaudeSessions(repo, { projectsDir: root }), []);
  });

  test("windows: backslashes and case do not matter", { skip: process.platform !== "win32" }, () => {
    const root = fakeProjects([["f", "w", "C:\\Work\\Repo", 5, "x"]]);
    assert.equal(listClaudeSessions("c:/work/repo", { projectsDir: root }).length, 1);
  });

  test("respects limit and ignores non-jsonl files and nested subagent files", () => {
    const root = fakeProjects([["f", "s1", repo, 30, "x"], ["f", "s2", repo, 20, "x"], ["f", "s3", repo, 10, "x"]]);
    fs.writeFileSync(path.join(root, "f", "notes.txt"), "x");
    fs.mkdirSync(path.join(root, "f", "s1", "subagents"), { recursive: true });
    fs.writeFileSync(path.join(root, "f", "s1", "subagents", "agent-1.jsonl"), JSON.stringify({ cwd: repo }) + "\n");
    assert.deepEqual(listClaudeSessions(repo, { projectsDir: root, limit: 2 }).map((s) => s.id), ["s3", "s2"]);
  });

  test("missing projects dir yields an empty list", () => {
    assert.deepEqual(listClaudeSessions(repo, { projectsDir: path.join(tmpDir(), "nope") }), []);
  });
});

describe("findSessionById / summarizeSessions", () => {
  test("finds an id in any project folder; rejects path-like ids", () => {
    const root = fakeProjects([["f1", "abc-123", "/x", 5, "x"]]);
    assert.equal(findSessionById("abc-123", root)?.id, "abc-123");
    assert.equal(findSessionById("missing", root), null);
    assert.equal(findSessionById("../abc-123", root), null);
  });

  test("summaries carry a goal preview", async () => {
    const root = fakeProjects([["f", "s1", "/x", 5, "Build the thing"]]);
    const [s] = await summarizeSessions(listClaudeSessions("/x", { projectsDir: root }));
    assert.equal(s!.goal, "Build the thing");
  });
});
