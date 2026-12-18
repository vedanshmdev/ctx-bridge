import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { isEphemeralInstallPath, runCli, resolveCliPath, type Io } from "../src/cli/index.js";
import { gitExcludePath } from "../src/config/exclude.js";
import { ctxPaths, readState } from "../src/core/store.js";
import { ensureBuilt } from "./helpers/build.js";
import { makeRepo, rm, tmpDir, write } from "./helpers/repo.js";
import { agentEvent, callOutput, patchBody, patchCall, sessionMeta, shellCall, userEvent } from "./helpers/codex.js";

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
const saved: Record<string, string | undefined> = {};
let claudeDir = "";
let codexDir = "";
beforeEach(() => {
  ensureBuilt(); // init points hooks at dist/cli/index.js
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) saved[k] = process.env[k];
  claudeDir = tmpDir("ctxb-claude-");
  codexDir = tmpDir("ctxb-codex-");
  dirs.push(claudeDir, codexDir);
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.CODEX_HOME = codexDir;
});
afterEach(() => {
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  while (dirs.length) rm(dirs.pop()!);
});
const repo = () => { const d = makeRepo(); dirs.push(d); return d; };
const read = (f: string) => fs.readFileSync(f, "utf8");

describe("resolveCliPath", () => {
  test("from source (tsx) it points at the built dist CLI", () => {
    const p = resolveCliPath();
    assert.ok(p && p.replace(/\\/g, "/").endsWith("/dist/cli/index.js"));
    assert.ok(fs.existsSync(p!));
  });
});

describe("init", () => {
  test("default: project-scope Claude hooks, the Codex MCP block and the git exclude", async () => {
    const d = repo();
    const r = await cli(["--cwd", d, "init"]);
    assert.equal(r.code, 0, r.err);
    const settings = JSON.parse(read(path.join(d, ".claude", "settings.json")));
    assert.deepEqual(Object.keys(settings.hooks), ["Stop", "StopFailure", "Interrupt", "PreCompact", "SessionStart"]);
    assert.match(read(path.join(codexDir, "config.toml")), /\[mcp_servers\.ctx-handover\]/);
    assert.match(read(gitExcludePath(d)!), /^\.ctx\/$/m);
    assert.match(r.out, /claude hooks \(project\)/);
    assert.match(r.out, /claude mcp \(project\)/);
    assert.deepEqual(JSON.parse(read(path.join(d, ".mcp.json"))).mcpServers["ctx-handover"].args.at(-1), "mcp");
    assert.match(r.out, /codex mcp/);
    assert.match(r.out, /git exclude/);
  });

  test("--scope user writes to CLAUDE_CONFIG_DIR instead of the repo", async () => {
    const d = repo();
    const r = await cli(["--cwd", d, "init", "--scope", "user"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(fs.existsSync(path.join(claudeDir, "settings.json")));
    assert.ok(!fs.existsSync(path.join(d, ".claude")));
    // ~/.claude.json is never edited: the user gets the exact command instead
    assert.ok(!fs.existsSync(path.join(d, ".mcp.json")));
    assert.match(r.out, /claude mcp add --scope user ctx-handover -- node ".*dist\/cli\/index\.js" mcp/);
  });

  test("run from a subdirectory it still configures the repo root", async () => {
    const d = repo();
    write(d, "sub/x.txt", "x");
    assert.equal((await cli(["--cwd", path.join(d, "sub"), "init", "--claude"])).code, 0);
    assert.ok(fs.existsSync(path.join(d, ".claude", "settings.json")));
    assert.ok(!fs.existsSync(path.join(d, "sub", ".claude")));
  });

  test("twice in a row: the second run changes nothing", async () => {
    const d = repo();
    await cli(["--cwd", d, "init"]);
    const snapshot = [path.join(d, ".claude", "settings.json"), path.join(codexDir, "config.toml"), gitExcludePath(d)!].map(read);
    const again = await cli(["--cwd", d, "init"]);
    assert.equal(again.code, 0);
    assert.ok(!/^(created|updated)/m.test(again.out), again.out);
    assert.deepEqual([path.join(d, ".claude", "settings.json"), path.join(codexDir, "config.toml"), gitExcludePath(d)!].map(read), snapshot);
  });

  test("--claude and --codex restrict the targets", async () => {
    const d = repo();
    await cli(["--cwd", d, "init", "--claude"]);
    assert.ok(fs.existsSync(path.join(d, ".claude", "settings.json")));
    assert.ok(fs.existsSync(path.join(d, ".mcp.json")));
    assert.ok(!fs.existsSync(path.join(codexDir, "config.toml")));

    const e = repo();
    await cli(["--cwd", e, "init", "--codex"]);
    assert.ok(fs.existsSync(path.join(codexDir, "config.toml")));
    assert.ok(!fs.existsSync(path.join(e, ".claude")));
    assert.ok(!fs.existsSync(path.join(e, ".mcp.json")));
  });

  test("without --codex, a machine with no ~/.codex is skipped quietly; with --codex the folder is created", async () => {
    const d = repo();
    rm(codexDir);
    const r = await cli(["--cwd", d, "init"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /skipped\s+codex mcp/);
    assert.ok(!fs.existsSync(codexDir));
    assert.equal((await cli(["--cwd", d, "init", "--codex"])).code, 0);
    assert.ok(fs.existsSync(path.join(codexDir, "config.toml")));
  });

  test("--dry-run writes nothing", async () => {
    const d = repo();
    const exclude = read(gitExcludePath(d)!);
    const r = await cli(["--cwd", d, "init", "--dry-run"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /dry run/);
    assert.ok(!fs.existsSync(path.join(d, ".claude")));
    assert.ok(!fs.existsSync(path.join(codexDir, "config.toml")));
    assert.equal(read(gitExcludePath(d)!), exclude);
  });

  test("--json prints the per-target results", async () => {
    const d = repo();
    const rows = JSON.parse((await cli(["--cwd", d, "--json", "init"])).out) as Array<{ target: string; action: string }>;
    assert.deepEqual(rows.map((x) => x.target), ["claude hooks (project)", "claude mcp (project)", "codex mcp", "git exclude"]);
    assert.ok(rows.every((x) => x.action === "created" || x.action === "updated"));
  });

  test("invalid settings.json: exit 1, file untouched, the other targets still configured", async () => {
    const d = repo();
    fs.mkdirSync(path.join(d, ".claude"));
    fs.writeFileSync(path.join(d, ".claude", "settings.json"), "{ broken");
    const r = await cli(["--cwd", d, "init"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /error\s+claude hooks/);
    assert.equal(read(path.join(d, ".claude", "settings.json")), "{ broken");
    assert.match(read(path.join(codexDir, "config.toml")), /ctx-handover/);
  });

  test("outside a git repo the exclude step is skipped without failing", async () => {
    const d = tmpDir("ctxb-nogit-");
    dirs.push(d);
    const r = await cli(["--cwd", d, "init", "--claude"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /skipped\s+git exclude/);
  });
});

describe("uninstall", () => {
  test("removes only ours from project settings, user settings, config.toml and the exclude file", async () => {
    const d = repo();
    await cli(["--cwd", d, "init"]);
    await cli(["--cwd", d, "init", "--scope", "user", "--claude"]);
    const r = await cli(["--cwd", d, "uninstall"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(!fs.existsSync(path.join(d, ".claude", "settings.json")));
    assert.ok(!fs.existsSync(path.join(d, ".mcp.json")));
    assert.ok(!fs.existsSync(path.join(claudeDir, "settings.json")));
    assert.ok(!fs.existsSync(path.join(codexDir, "config.toml")));
    assert.ok(!/ctx-handover/.test(read(gitExcludePath(d)!)));
  });

  test("twice in a row is a no-op the second time", async () => {
    const d = repo();
    await cli(["--cwd", d, "init"]);
    await cli(["--cwd", d, "uninstall"]);
    const again = await cli(["--cwd", d, "uninstall"]);
    assert.equal(again.code, 0);
    assert.ok(!/^(updated|removed)/m.test(again.out), again.out);
  });

  test("keeps .ctx/ by default; --purge --yes deletes it", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    await cli(["--cwd", d, "uninstall"]);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    const r = await cli(["--cwd", d, "uninstall", "--purge", "--yes"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(!fs.existsSync(ctxPaths(d).dir));
    assert.match(r.out, /removed\s+ctx data/);
  });

  test("--purge needs --yes when not interactive, and asks when interactive", async () => {
    const d = repo();
    await cli(["--cwd", d, "capture"]);
    const refused = await cli(["--cwd", d, "uninstall", "--purge"]);
    assert.equal(refused.code, 1);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    const declined = await cli(["--cwd", d, "uninstall", "--purge"], { tty: true, confirm: false });
    assert.equal(declined.code, 0);
    assert.match(declined.out, /skipped\s+ctx data/);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    assert.equal((await cli(["--cwd", d, "uninstall", "--purge"], { tty: true, confirm: true })).code, 0);
    assert.ok(!fs.existsSync(ctxPaths(d).dir));
  });

  test("--dry-run (even with --purge) deletes nothing", async () => {
    const d = repo();
    await cli(["--cwd", d, "init"]);
    await cli(["--cwd", d, "capture"]);
    const r = await cli(["--cwd", d, "uninstall", "--purge", "--yes", "--dry-run"]);
    assert.equal(r.code, 0);
    assert.ok(fs.existsSync(ctxPaths(d).state));
    assert.ok(fs.existsSync(path.join(d, ".claude", "settings.json")));
    assert.ok(fs.existsSync(path.join(codexDir, "config.toml")));
  });

  test("user content in all three files survives an init/uninstall cycle byte for byte", async () => {
    const d = repo();
    const settingsFile = path.join(d, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(settingsFile));
    fs.writeFileSync(settingsFile, JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "mine.sh" }] }] } }, null, 2) + "\n");
    fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "gpt-5"\n[mcp_servers.other]\ncommand = "x"\n');
    const mcpFile = path.join(d, ".mcp.json");
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { github: { type: "http", url: "https://example.test/mcp" } } }, null, 2) + "\n");
    const exclude = gitExcludePath(d)!;
    const tracked = [settingsFile, mcpFile, path.join(codexDir, "config.toml"), exclude];
    const before = tracked.map(read);
    await cli(["--cwd", d, "init"]);
    await cli(["--cwd", d, "uninstall"]);
    assert.deepEqual(tracked.map(read), before);
  });
});

describe("rescue --agent codex", () => {
  const UUID = "019a1111-0000-7000-8000-00000000000a";
  function addRollout(cwd: string, uuid = UUID, age = 5): string {
    const dir = path.join(codexDir, "sessions", "2026", "12", "14");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-12-14T10-00-00-${uuid}.jsonl`);
    fs.writeFileSync(file, [
      sessionMeta(cwd, uuid),
      userEvent("Rework the importer"),
      patchCall("p1", patchBody(["Update", "a.txt"])),
      shellCall("t1", "npm test"),
      callOutput("t1", "Exit code: 1\nOutput:\n# fail 1\nnot ok 1 - import"),
      agentEvent("Importer still failing."),
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    const t = new Date(Date.now() - age * 1000);
    fs.utimesSync(file, t, t);
    return file;
  }

  test("--list shows this repo's Codex sessions with their goal", async () => {
    const d = repo();
    addRollout(d);
    addRollout(path.join(d, "..", "unrelated-project"), "019a1111-0000-7000-8000-00000000000b");
    const r = await cli(["--cwd", d, "rescue", "--agent", "codex", "--list"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(UUID));
    assert.match(r.out, /Rework the importer/);
    assert.ok(!r.out.includes("00000000000b"));
    const j = JSON.parse((await cli(["--cwd", d, "--json", "rescue", "--agent", "codex", "--list"])).out);
    assert.equal(j.length, 1);
  });

  test("--session captures from the rollout: sourceAgent codex, goal, failing test", async () => {
    const d = repo();
    write(d, "a.txt", "changed\n");
    addRollout(d);
    const r = await cli(["--cwd", d, "rescue", "--agent", "codex", "--session", UUID]);
    assert.equal(r.code, 0, r.err);
    const s = readState(d).state!;
    assert.equal(s.capture.sourceAgent, "codex");
    assert.equal(s.capture.triggerEvent, "rescue");
    assert.equal(s.capture.sourceSessionId, UUID);
    assert.equal(s.summary.goal.value, "Rework the importer");
    assert.match(s.evidence.failingTest!.output, /not ok 1 - import/);
    assert.deepEqual(s.summary.modifiedFiles.map((f) => f.path), ["a.txt"]);
  });

  test("--latest refuses non-interactively and captures after confirmation", async () => {
    const d = repo();
    addRollout(d);
    const no = await cli(["--cwd", d, "rescue", "--agent", "codex", "--latest"]);
    assert.equal(no.code, 1);
    assert.match(no.err, /--session/);
    assert.equal((await cli(["--cwd", d, "rescue", "--agent", "codex", "--latest"], { tty: true, confirm: true })).code, 0);
    assert.equal(readState(d).state?.capture.sourceAgent, "codex");
  });

  test("--transcript accepts a rollout path; --dry-run writes nothing", async () => {
    const d = repo();
    const f = addRollout(d);
    const dry = await cli(["--cwd", d, "rescue", "--agent", "codex", "--transcript", f, "--dry-run"]);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /dry run/);
    assert.equal(readState(d).state, null);
  });

  test("unknown id and compressed rollouts give a clear error", async () => {
    const d = repo();
    const miss = await cli(["--cwd", d, "rescue", "--agent", "codex", "--session", "ghost"]);
    assert.equal(miss.code, 1);
    assert.match(miss.err, /no session "ghost"/);

    const dir = path.join(codexDir, "sessions", "2026", "12", "14");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "rollout-2026-12-14T10-00-00-019a2222-0000-7000-8000-00000000000c.jsonl.zst"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
    const zst = await cli(["--cwd", d, "rescue", "--agent", "codex", "--session", "019a2222-0000-7000-8000-00000000000c"]);
    assert.equal(zst.code, 1);
    assert.match(zst.err, /zstd/);
  });

  test("an empty Codex home lists nothing instead of failing", async () => {
    const r = await cli(["--cwd", repo(), "rescue", "--agent", "codex", "--list"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /No Codex sessions found/);
  });
});

describe("isEphemeralInstallPath", () => {
  test("flags npx / dlx / bunx caches (Windows and POSIX styles)", () => {
    for (const p of [
      "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\1a2b3c\\node_modules\\ctx-handover\\dist\\cli\\index.js",
      "/home/me/.npm/_npx/9f8e7d/node_modules/ctx-handover/dist/cli/index.js",
      "/home/me/.cache/pnpm/dlx/abc123/node_modules/ctx-handover/dist/cli/index.js",
      "/tmp/bunx-1000-ctx-handover@latest/node_modules/ctx-handover/dist/cli/index.js",
      "/tmp/xfs-1234/dlx-5/node_modules/ctx-handover/dist/cli/index.js",
    ]) assert.equal(isEphemeralInstallPath(p), true, p);
  });

  test("does not flag normal installs", () => {
    for (const p of [
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\ctx-handover\\dist\\cli\\index.js",
      "/usr/local/lib/node_modules/ctx-handover/dist/cli/index.js",
      "/home/me/projects/ctx-handover/dist/cli/index.js",
    ]) assert.equal(isEphemeralInstallPath(p), false, p);
  });
});
