import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { applyBlock, FENCE_END, FENCE_START, hasBlock, readBlockBody, removeBlock } from "../src/config/fence.js";
import {
  CAPTURE_EVENTS,
  claudeMcpPath,
  claudeMcpUserCommand,
  claudeSettingsPath,
  hookCommand,
  installClaudeHooks,
  installClaudeMcp,
  isCtxHandoverCommand,
  uninstallClaudeHooks,
  uninstallClaudeMcp,
} from "../src/config/claude.js";
import { codexBlockBody, codexConfigPath, installCodexConfig, uninstallCodexConfig } from "../src/config/codex.js";
import { addGitExclude, gitExcludePath, removeGitExclude } from "../src/config/exclude.js";
import { makeRepo, rm, tmpDir } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });
const tmp = () => { const d = tmpDir("ctxb-cfg-"); dirs.push(d); return d; };
const repo = () => { const d = makeRepo(); dirs.push(d); return d; };

const CLI = "C:\\tools\\ctx-handover\\dist\\cli\\index.js";
const CLI2 = "D:\\elsewhere\\ctx-handover\\dist\\cli\\index.js";
const read = (f: string) => fs.readFileSync(f, "utf8");

// ---- fence ---------------------------------------------------------------

describe("fence: apply/remove are exact inverses", () => {
  const samples: Array<[string, string]> = [
    ["empty", ""],
    ["one line with newline", "model = \"x\"\n"],
    ["no final newline", "model = \"x\""],
    ["CRLF file", "a = 1\r\nb = 2\r\n"],
    ["CRLF without final newline", "a = 1\r\nb = 2"],
    ["only blank lines", "\n\n"],
    ["trailing blank line", "a = 1\n\n"],
    ["unicode and tabs", "\t# naïve ☃\n[x]\n\tk = \"v\"\n"],
  ];
  for (const [name, text] of samples) {
    test(name, () => {
      const applied = applyBlock(text, ["[t]", "k = 1"]);
      assert.equal(applied.changed, true);
      assert.ok(hasBlock(applied.text));
      assert.equal(removeBlock(applied.text).text, text);
    });
  }

  test("a second apply with the same body changes nothing", () => {
    const once = applyBlock("a = 1\n", ["x"]).text;
    const twice = applyBlock(once, ["x"]);
    assert.equal(twice.changed, false);
    assert.equal(twice.text, once);
  });

  test("a different body replaces only the fenced lines", () => {
    const once = applyBlock("before = 1\n", ["old"]).text;
    const next = applyBlock(once, ["new1", "new2"]);
    assert.equal(next.changed, true);
    assert.deepEqual(readBlockBody(next.text), ["new1", "new2"]);
    assert.ok(next.text.startsWith("before = 1\n"));
    assert.equal(removeBlock(next.text).text, "before = 1\n");
  });

  test("content the user adds before and after the block survives its removal", () => {
    const text = applyBlock("top = 1\n", ["x"]).text;
    const edited = "# user header\n" + text + "bottom = 2\n";
    assert.equal(removeBlock(edited).text, "# user header\ntop = 1\nbottom = 2\n");
  });

  test("removeBlock is a no-op without a block; a lone start marker is left alone", () => {
    assert.deepEqual(removeBlock("a = 1\n"), { text: "a = 1\n", removed: false });
    const broken = `a = 1\n${FENCE_START}\nno end marker\n`;
    assert.equal(hasBlock(broken), false);
    assert.equal(removeBlock(broken).removed, false);
    assert.ok(FENCE_END.length > 0);
  });
});

// ---- claude settings ------------------------------------------------------

describe("hook command helpers", () => {
  test("hookCommand uses forward slashes and a quoted node invocation", () => {
    assert.equal(hookCommand(CLI, "capture"), 'node "C:/tools/ctx-handover/dist/cli/index.js" capture --from-hook');
    assert.equal(hookCommand(CLI, "inject"), 'node "C:/tools/ctx-handover/dist/cli/index.js" inject');
  });

  test("isCtxHandoverCommand recognises our forms and nothing else", () => {
    assert.equal(isCtxHandoverCommand(hookCommand(CLI, "capture")), true);
    assert.equal(isCtxHandoverCommand(hookCommand(CLI2, "inject")), true);
    assert.equal(isCtxHandoverCommand("ctx-handover capture --from-hook"), true);
    assert.equal(isCtxHandoverCommand("ctx-handover inject"), true);
    assert.equal(isCtxHandoverCommand('node "/x/dist/cli/index.js" status'), false);
    assert.equal(isCtxHandoverCommand("echo ctx-handover capture"), false);
    assert.equal(isCtxHandoverCommand("my-own-hook.sh"), false);
    assert.equal(isCtxHandoverCommand(undefined), false);
    assert.equal(isCtxHandoverCommand(42), false);
  });

  test("claudeSettingsPath: project scope under the repo, user scope honours CLAUDE_CONFIG_DIR", () => {
    assert.equal(claudeSettingsPath("project", "/r"), path.join("/r", ".claude", "settings.json"));
    assert.equal(claudeSettingsPath("user", "/r", { CLAUDE_CONFIG_DIR: "/cfg" } as NodeJS.ProcessEnv), path.join("/cfg", "settings.json"));
  });
});

const EVENTS = [...CAPTURE_EVENTS, "SessionStart"];
const settings = (f: string) => JSON.parse(read(f)) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout: number }> }>> } & Record<string, unknown>;
const canonical = (v: unknown, indent: number | string = 2) => JSON.stringify(v, null, indent) + "\n";

describe("installClaudeHooks", () => {
  test("creates the file with a capture hook for each event and an inject hook for SessionStart", () => {
    const f = path.join(tmp(), ".claude", "settings.json");
    const r = installClaudeHooks(f, CLI);
    assert.equal(r.action, "created");
    const s = settings(f);
    assert.deepEqual(Object.keys(s.hooks), EVENTS);
    for (const e of CAPTURE_EVENTS) {
      assert.equal(s.hooks[e]!.length, 1);
      assert.deepEqual(s.hooks[e]![0]!.hooks[0], { type: "command", command: hookCommand(CLI, "capture"), timeout: 20 });
    }
    assert.deepEqual(s.hooks.SessionStart![0]!.hooks[0], { type: "command", command: hookCommand(CLI, "inject"), timeout: 10 });
    assert.ok(read(f).endsWith("\n"));
  });

  test("an empty file is filled in; an existing file is 'updated'", () => {
    const d = tmp();
    const f = path.join(d, "settings.json");
    fs.writeFileSync(f, "");
    assert.equal(installClaudeHooks(f, CLI).action, "updated");
    assert.deepEqual(Object.keys(settings(f).hooks), EVENTS);
  });

  test("is idempotent: the second run reports 'unchanged' and the bytes do not move", () => {
    const f = path.join(tmp(), "settings.json");
    installClaudeHooks(f, CLI);
    const before = read(f);
    assert.equal(installClaudeHooks(f, CLI).action, "unchanged");
    assert.equal(read(f), before);
  });

  test("preserves unrelated keys, key order, the user's own hooks and matchers", () => {
    const f = path.join(tmp(), "settings.json");
    const original = {
      model: "opus",
      permissions: { allow: ["Bash(npm test)"] },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "notify.sh", timeout: 5 }] }],
      },
      env: { A: "1" },
    };
    fs.writeFileSync(f, canonical(original));
    assert.equal(installClaudeHooks(f, CLI).action, "updated");
    const s = settings(f);
    assert.deepEqual(Object.keys(s), ["model", "permissions", "hooks", "env"]);
    assert.deepEqual(s.permissions, original.permissions);
    assert.deepEqual(s.env, original.env);
    assert.deepEqual(s.hooks.PreToolUse, original.hooks.PreToolUse);
    assert.equal(s.hooks.Stop![0]!.hooks[0]!.command, "notify.sh");
    assert.equal(s.hooks.Stop!.length, 2); // theirs untouched, ours appended as its own group
    assert.equal(s.hooks.Stop![1]!.hooks[0]!.command, hookCommand(CLI, "capture"));
  });

  test("a changed CLI path refreshes our entries instead of duplicating them", () => {
    const f = path.join(tmp(), "settings.json");
    installClaudeHooks(f, CLI);
    const r = installClaudeHooks(f, CLI2);
    assert.equal(r.action, "updated");
    assert.ok(r.notes.some((n) => /path refreshed/.test(n)));
    const s = settings(f);
    for (const e of EVENTS) {
      assert.equal(s.hooks[e]!.length, 1);
      assert.ok(s.hooks[e]![0]!.hooks[0]!.command.includes("D:/elsewhere/ctx-handover"));
    }
  });

  test("invalid JSON, a non-object root, and malformed hooks shapes abort and leave the file untouched", () => {
    const d = tmp();
    for (const text of ["{ not json", "[1, 2]", '{"hooks": []}', '{"hooks": {"Stop": {"oops": true}}}']) {
      const f = path.join(d, "s.json");
      fs.writeFileSync(f, text);
      const r = installClaudeHooks(f, CLI);
      assert.equal(r.action, "error", text);
      assert.equal(read(f), text);
      assert.ok(!fs.existsSync(f + ".ctx-handover.bak"));
    }
  });

  test("CRLF line endings and tab indentation are preserved", () => {
    const d = tmp();
    const crlf = path.join(d, "crlf.json");
    fs.writeFileSync(crlf, canonical({ model: "x" }).replace(/\n/g, "\r\n"));
    installClaudeHooks(crlf, CLI);
    assert.ok(read(crlf).includes("\r\n"));
    assert.ok(!/[^\r]\n/.test(read(crlf)));

    const tabs = path.join(d, "tabs.json");
    fs.writeFileSync(tabs, canonical({ model: "x" }, "\t"));
    installClaudeHooks(tabs, CLI);
    assert.match(read(tabs), /^\t"model"/m);
    assert.match(read(tabs), /^\t"hooks"/m);
  });

  test("a file we cannot reproduce byte for byte gets a one-time backup and a note", () => {
    const f = path.join(tmp(), "settings.json");
    const minified = '{"model":"x"}';
    fs.writeFileSync(f, minified);
    const r = installClaudeHooks(f, CLI);
    assert.ok(r.notes.some((n) => /normalised/.test(n)));
    assert.equal(read(f + ".ctx-handover.bak"), minified);
    // a later refresh must not overwrite the first backup
    installClaudeHooks(f, CLI2);
    assert.equal(read(f + ".ctx-handover.bak"), minified);
  });

  test("--dry-run reports the change and writes nothing", () => {
    const d = tmp();
    const f = path.join(d, "settings.json");
    assert.equal(installClaudeHooks(f, CLI, { dryRun: true }).action, "created");
    assert.ok(!fs.existsSync(f));
    fs.writeFileSync(f, '{"model":"x"}');
    installClaudeHooks(f, CLI, { dryRun: true });
    assert.equal(read(f), '{"model":"x"}');
    assert.ok(!fs.existsSync(f + ".ctx-handover.bak"));
  });
});

describe("uninstallClaudeHooks", () => {
  test("install then uninstall restores a canonical settings.json byte for byte", () => {
    const f = path.join(tmp(), "settings.json");
    const original = canonical({
      model: "opus",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "notify.sh" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit.sh" }] }],
      },
      env: { A: "1" },
    });
    fs.writeFileSync(f, original);
    installClaudeHooks(f, CLI);
    assert.notEqual(read(f), original);
    const r = uninstallClaudeHooks(f);
    assert.equal(r.action, "updated");
    assert.equal(read(f), original);
  });

  test("a file that only held our hooks is deleted, so a fresh machine returns to its start state", () => {
    const f = path.join(tmp(), ".claude", "settings.json");
    installClaudeHooks(f, CLI);
    const r = uninstallClaudeHooks(f);
    assert.equal(r.action, "removed");
    assert.ok(!fs.existsSync(f));
  });

  test("the user's own hook in the same group stays; only emptied containers are pruned", () => {
    const f = path.join(tmp(), "settings.json");
    fs.writeFileSync(f, canonical({
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "mine.sh" }, { type: "command", command: hookCommand(CLI, "capture") }] }],
        SessionStart: [{ hooks: [{ type: "command", command: hookCommand(CLI, "inject") }] }],
        Notification: [],
      },
    }));
    uninstallClaudeHooks(f);
    const s = settings(f);
    assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: "command", command: "mine.sh" }] }]);
    assert.equal(s.hooks.SessionStart, undefined); // emptied by us: pruned
    assert.deepEqual(s.hooks.Notification, []); // not ours: left exactly as it was
  });

  test("lookalike commands that are not ours are never removed", () => {
    const f = path.join(tmp(), "settings.json");
    const original = canonical({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo ctx-handover capture" }, { type: "command", command: 'node "/x/dist/cli/index.js" status' }] }] } });
    fs.writeFileSync(f, original);
    assert.equal(uninstallClaudeHooks(f).action, "unchanged");
    assert.equal(read(f), original);
  });

  test("is idempotent, tolerates a missing file, and reports invalid JSON without touching it", () => {
    const d = tmp();
    const f = path.join(d, "settings.json");
    assert.equal(uninstallClaudeHooks(f).action, "unchanged");
    installClaudeHooks(f, CLI);
    fs.writeFileSync(f, read(f).replace(/^\{/, "{\n  \"keep\": 1,"));
    uninstallClaudeHooks(f);
    const once = read(f);
    assert.equal(uninstallClaudeHooks(f).action, "unchanged");
    assert.equal(read(f), once);

    const bad = path.join(d, "bad.json");
    fs.writeFileSync(bad, "{ nope");
    assert.equal(uninstallClaudeHooks(bad).action, "error");
    assert.equal(read(bad), "{ nope");
  });

  test("--dry-run deletes and rewrites nothing", () => {
    const f = path.join(tmp(), "settings.json");
    installClaudeHooks(f, CLI);
    const before = read(f);
    assert.equal(uninstallClaudeHooks(f, { dryRun: true }).action, "removed");
    assert.equal(read(f), before);
  });
});

// ---- claude .mcp.json -----------------------------------------------------

describe("claude .mcp.json registration", () => {
  const mcp = (f: string) => JSON.parse(read(f)) as { mcpServers: Record<string, any> } & Record<string, unknown>;
  const OURS = { command: "node", args: ["C:/tools/ctx-handover/dist/cli/index.js", "mcp"] };

  test("claudeMcpPath is <repo>/.mcp.json; the user-scope command is printed, not executed", () => {
    assert.equal(claudeMcpPath("/r"), path.join("/r", ".mcp.json"));
    assert.equal(claudeMcpUserCommand(CLI), 'claude mcp add --scope user ctx-handover -- node "C:/tools/ctx-handover/dist/cli/index.js" mcp');
  });

  test("creates .mcp.json with a stdio entry (no type needed) and forward-slash paths", () => {
    const f = path.join(tmp(), ".mcp.json");
    const r = installClaudeMcp(f, CLI);
    assert.equal(r.action, "created");
    assert.deepEqual(mcp(f), { mcpServers: { "ctx-handover": OURS } });
    assert.ok(read(f).endsWith("\n"));
  });

  test("is idempotent; a changed CLI path refreshes the entry in place", () => {
    const f = path.join(tmp(), ".mcp.json");
    installClaudeMcp(f, CLI);
    const once = read(f);
    assert.equal(installClaudeMcp(f, CLI).action, "unchanged");
    assert.equal(read(f), once);
    const r = installClaudeMcp(f, CLI2);
    assert.equal(r.action, "updated");
    assert.ok(r.notes.some((n) => /path refreshed/.test(n)));
    assert.deepEqual(mcp(f).mcpServers["ctx-handover"].args, ["D:/elsewhere/ctx-handover/dist/cli/index.js", "mcp"]);
  });

  test("preserves other servers, other keys and extra fields on our own entry", () => {
    const f = path.join(tmp(), ".mcp.json");
    fs.writeFileSync(f, canonical({
      mcpServers: { github: { type: "http", url: "https://example.test/mcp" }, "ctx-handover": { command: "ctx-handover", args: ["mcp"], env: { DEBUG: "1" } } },
      note: "keep me",
    }));
    assert.equal(installClaudeMcp(f, CLI).action, "updated"); // the bare form is ours: upgraded to the node form
    const s = mcp(f);
    assert.deepEqual(Object.keys(s), ["mcpServers", "note"]);
    assert.deepEqual(s.mcpServers.github, { type: "http", url: "https://example.test/mcp" });
    assert.deepEqual(s.mcpServers["ctx-handover"], { ...OURS, env: { DEBUG: "1" } });
  });

  test("an unmanaged server that happens to be named ctx-handover is never touched", () => {
    const f = path.join(tmp(), ".mcp.json");
    const original = canonical({ mcpServers: { "ctx-handover": { command: "python", args: ["my_server.py"] } } });
    fs.writeFileSync(f, original);
    assert.equal(installClaudeMcp(f, CLI).action, "skipped");
    assert.equal(read(f), original);
    assert.equal(uninstallClaudeMcp(f).action, "unchanged");
    assert.equal(read(f), original);
  });

  test("invalid JSON, a non-object root, or a malformed mcpServers abort and leave the file untouched", () => {
    const d = tmp();
    for (const text of ["{ nope", "[]", '{"mcpServers": []}']) {
      const f = path.join(d, "m.json");
      fs.writeFileSync(f, text);
      assert.equal(installClaudeMcp(f, CLI).action, "error", text);
      assert.equal(read(f), text);
    }
    const bad = path.join(d, "bad.json");
    fs.writeFileSync(bad, "{ nope");
    assert.equal(uninstallClaudeMcp(bad).action, "error");
    assert.equal(read(bad), "{ nope");
  });

  test("uninstall restores a canonical file with other servers byte for byte", () => {
    const f = path.join(tmp(), ".mcp.json");
    const original = canonical({ mcpServers: { github: { type: "http", url: "https://example.test/mcp" } } });
    fs.writeFileSync(f, original);
    installClaudeMcp(f, CLI);
    assert.notEqual(read(f), original);
    assert.equal(uninstallClaudeMcp(f).action, "updated");
    assert.equal(read(f), original);
  });

  test("a file that only held our server is deleted; a missing file or absent entry is a no-op", () => {
    const d = tmp();
    const f = path.join(d, ".mcp.json");
    installClaudeMcp(f, CLI);
    assert.equal(uninstallClaudeMcp(f).action, "removed");
    assert.ok(!fs.existsSync(f));
    assert.equal(uninstallClaudeMcp(f).action, "unchanged");
    fs.writeFileSync(f, canonical({ mcpServers: { other: { command: "x" } } }));
    assert.equal(uninstallClaudeMcp(f).action, "unchanged");
  });

  test("--dry-run writes and deletes nothing", () => {
    const f = path.join(tmp(), ".mcp.json");
    assert.equal(installClaudeMcp(f, CLI, { dryRun: true }).action, "created");
    assert.ok(!fs.existsSync(f));
    installClaudeMcp(f, CLI);
    const before = read(f);
    assert.equal(uninstallClaudeMcp(f, { dryRun: true }).action, "removed");
    assert.equal(read(f), before);
  });
});

// ---- codex config ---------------------------------------------------------

describe("codex config.toml", () => {
  test("codexConfigPath honours CODEX_HOME", () => {
    assert.equal(codexConfigPath({ CODEX_HOME: "/x/cx" } as NodeJS.ProcessEnv), path.join("/x/cx", "config.toml"));
  });

  test("the block registers the MCP server with forward-slash paths", () => {
    assert.deepEqual(codexBlockBody(CLI), ["[mcp_servers.ctx-handover]", 'command = "node"', 'args = ["C:/tools/ctx-handover/dist/cli/index.js", "mcp"]']);
  });

  test("without ~/.codex it skips (Codex not installed), unless forced", () => {
    const f = path.join(tmp(), "codex", "config.toml");
    const r = installCodexConfig(f, CLI);
    assert.equal(r.action, "skipped");
    assert.ok(!fs.existsSync(path.dirname(f)));
    assert.equal(installCodexConfig(f, CLI, { force: true }).action, "created");
    assert.ok(read(f).includes("[mcp_servers.ctx-handover]"));
  });

  test("appends to an existing config, is idempotent, refreshes a changed path", () => {
    const d = tmp();
    const f = path.join(d, "config.toml");
    const original = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n';
    fs.writeFileSync(f, original);
    assert.equal(installCodexConfig(f, CLI).action, "updated");
    const once = read(f);
    assert.ok(once.startsWith(original));
    assert.equal(installCodexConfig(f, CLI).action, "unchanged");
    assert.equal(read(f), once);
    assert.equal(installCodexConfig(f, CLI2).action, "updated");
    assert.ok(read(f).includes("D:/elsewhere"));
    assert.equal((read(f).match(/\[mcp_servers\.ctx-handover\]/g) ?? []).length, 1);
  });

  test("an unmanaged [mcp_servers.ctx-handover] table is the user's: left alone on install and uninstall", () => {
    const f = path.join(tmp(), "config.toml");
    const text = '[mcp_servers.ctx-handover]\ncommand = "custom"\n';
    fs.writeFileSync(f, text);
    const r = installCodexConfig(f, CLI);
    assert.equal(r.action, "skipped");
    assert.equal(read(f), text);
    assert.equal(uninstallCodexConfig(f).action, "unchanged");
    assert.equal(read(f), text);
  });

  test("uninstall restores every kind of pre-existing file byte for byte", () => {
    const d = tmp();
    for (const [i, text] of ["", 'a = 1\n', 'a = 1', 'a = 1\r\nb = 2\r\n', "\n\n"].entries()) {
      const f = path.join(d, `c${i}.toml`);
      fs.writeFileSync(f, text);
      installCodexConfig(f, CLI);
      uninstallCodexConfig(f);
      if (text === "") assert.ok(!fs.existsSync(f), "an empty file we filled is deleted again");
      else assert.equal(read(f), text);
    }
  });

  test("a config.toml created by init is deleted by uninstall; a missing file is fine", () => {
    const d = tmp();
    const f = path.join(d, "config.toml");
    installCodexConfig(f, CLI, { force: true });
    assert.equal(uninstallCodexConfig(f).action, "removed");
    assert.ok(!fs.existsSync(f));
    assert.equal(uninstallCodexConfig(f).action, "unchanged");
  });

  test("--dry-run writes nothing", () => {
    const f = path.join(tmp(), "config.toml");
    fs.writeFileSync(f, "a = 1\n");
    installCodexConfig(f, CLI, { dryRun: true });
    assert.equal(read(f), "a = 1\n");
    installCodexConfig(f, CLI);
    const before = read(f);
    uninstallCodexConfig(f, { dryRun: true });
    assert.equal(read(f), before);
  });
});

// ---- git exclude ----------------------------------------------------------

describe("git info/exclude", () => {
  test("adds .ctx/ in a fenced block, is idempotent, and uninstall restores the file", () => {
    const d = repo();
    const file = gitExcludePath(d)!;
    const before = read(file);
    assert.equal(addGitExclude(d).action, "updated");
    assert.match(read(file), /^\.ctx\/$/m);
    assert.equal(addGitExclude(d).action, "unchanged");
    assert.equal(removeGitExclude(d).action, "updated");
    assert.equal(read(file), before);
    assert.equal(removeGitExclude(d).action, "unchanged");
  });

  test("if the exclude file did not exist, uninstall deletes the one it created", () => {
    const d = repo();
    const file = gitExcludePath(d)!;
    fs.rmSync(file, { force: true });
    assert.equal(addGitExclude(d).action, "created");
    assert.equal(removeGitExclude(d).action, "removed");
    assert.ok(!fs.existsSync(file));
  });

  test("an existing .ctx/ rule of the user's is respected: nothing added, nothing removed", () => {
    const d = repo();
    const file = gitExcludePath(d)!;
    fs.appendFileSync(file, "\n.ctx/\n");
    const before = read(file);
    assert.equal(addGitExclude(d).action, "unchanged");
    assert.equal(removeGitExclude(d).action, "unchanged");
    assert.equal(read(file), before);
  });

  test("the entry actually hides .ctx/ from git status", () => {
    const d = repo();
    addGitExclude(d);
    fs.mkdirSync(path.join(d, ".ctx"));
    fs.writeFileSync(path.join(d, ".ctx", "state.json"), "{}");
    const out = spawnSync("git", ["status", "--porcelain"], { cwd: d, encoding: "utf8" }).stdout;
    assert.equal(out.trim(), "");
  });

  test("outside a git repository it is skipped", () => {
    const d = tmp();
    assert.equal(gitExcludePath(d), null);
    assert.equal(addGitExclude(d).action, "skipped");
    assert.equal(removeGitExclude(d).action, "skipped");
  });

  test("--dry-run changes nothing", () => {
    const d = repo();
    const file = gitExcludePath(d)!;
    const before = read(file);
    addGitExclude(d, { dryRun: true });
    assert.equal(read(file), before);
  });
});
