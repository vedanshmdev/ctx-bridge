// SPEC section 9, end to end, against the BUILT CLI in separate processes: a temp git repo with
// pre-existing user config, `init`, a real Claude Stop hook, a Claude -> Codex handoff over stdio MCP,
// drift detection, a Codex rescue, and a byte-identical `uninstall`.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ctxPaths, readState } from "../src/core/store.js";
import { ensureBuilt } from "./helpers/build.js";
import { agentEvent, callOutput, patchBody, patchCall, sessionMeta, shellCall, userEvent } from "./helpers/codex.js";
import { git, makeRepo, rm, tmpDir, write } from "./helpers/repo.js";
import { assistantText, toolUse, userText, writeTranscript } from "./helpers/transcript.js";

let cli = "";
before(() => { cli = ensureBuilt(); });

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rm(dirs.pop()!); });

const read = (f: string) => fs.readFileSync(f, "utf8");
/** Changed files that are the session's own work. Project-scope config (.claude/settings.json, .mcp.json) legitimately shows up in git status too. */
const work = (s: { summary: { modifiedFiles: Array<{ path: string }> } }) => s.summary.modifiedFiles.map((f) => f.path).filter((p) => !p.startsWith(".claude/") && p !== ".mcp.json").sort();
const baseEnv = (extra: Record<string, string>): Record<string, string> => ({
  ...(Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string"))),
  ...extra,
});

interface ToolResult { isError?: boolean; structuredContent?: Record<string, any> }

test("SPEC §9: init -> Claude hook capture -> Codex handoff -> drift -> Codex rescue -> uninstall leaves user config byte-identical", { timeout: 180_000 }, async () => {
  // ---- a repo with pre-existing user configuration -----------------------
  const repo = makeRepo(); // main, one commit: a.txt, b.txt
  const claudeHome = tmpDir("ctxb-e2e-claude-");
  const codexHome = tmpDir("ctxb-e2e-codex-");
  dirs.push(repo, claudeHome, codexHome);
  const env = baseEnv({ CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome });

  const settingsFile = path.join(repo, ".claude", "settings.json");
  const tomlFile = path.join(codexHome, "config.toml");
  const excludeFile = path.join(repo, ".git", "info", "exclude");
  write(repo, ".claude/settings.json", JSON.stringify({
    model: "opus",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-stop-hook" }] }] },
    permissions: { allow: ["Bash(npm test)"] },
  }, null, 2) + "\n");
  fs.writeFileSync(tomlFile, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-server"\nargs = ["--flag"]\n');
  const mcpFile = path.join(repo, ".mcp.json");
  write(repo, ".mcp.json", JSON.stringify({ mcpServers: { github: { type: "http", url: "https://example.test/mcp" } } }, null, 2) + "\n");
  const preMcp = read(mcpFile);
  const preSettings = read(settingsFile);
  const preToml = read(tomlFile);
  const preExclude = read(excludeFile);

  const run = (args: string[], input = "") => {
    const r = spawnSync(process.execPath, [cli, "--cwd", repo, ...args], { cwd: repo, env, input, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  // ---- init, twice ---------------------------------------------------------
  const init1 = run(["init"]);
  assert.equal(init1.code, 0, init1.err);
  const afterInit = [settingsFile, mcpFile, tomlFile, excludeFile].map(read);
  assert.notDeepEqual(afterInit, [preSettings, preMcp, preToml, preExclude]);
  const init2 = run(["init"]);
  assert.equal(init2.code, 0, init2.err);
  assert.deepEqual([settingsFile, mcpFile, tomlFile, excludeFile].map(read), afterInit, "second init must change nothing");
  const registered = JSON.parse(read(mcpFile)).mcpServers;
  assert.deepEqual(Object.keys(registered), ["github", "ctx-handover"], "Claude Code gets the MCP tools too, next to the user's own server");

  const settings = JSON.parse(read(settingsFile));
  assert.equal(settings.model, "opus");
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "echo user-stop-hook", "the user's own hook is untouched and first");
  assert.equal(settings.hooks.Stop.length, 2);
  const stopCmd: string = settings.hooks.Stop[1].hooks[0].command;
  const startCmd: string = settings.hooks.SessionStart[0].hooks[0].command;

  // ---- Claude Code finishes a turn: run the REGISTERED Stop command, exactly as the harness would ----
  write(repo, "a.txt", "alpha, retried\n"); // a tracked file edited during the session
  const transcript = writeTranscript([
    userText("Add retry logic to the uploader"),
    toolUse("e1", "Edit", { file_path: path.join(repo, "a.txt") }),
    assistantText("Retries added to a.txt."),
  ]);
  dirs.push(path.dirname(transcript));
  const stop = spawnSync(stopCmd, {
    shell: true, cwd: repo, env, encoding: "utf8", timeout: 60_000,
    input: JSON.stringify({ hook_event_name: "Stop", session_id: "claude-sess-1", cwd: repo, transcript_path: transcript, last_assistant_message: "Retries added to a.txt." }),
  });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout, "", "a capture hook is silent");

  let state = readState(repo).state!;
  assert.equal(state.capture.sourceAgent, "claude-code");
  assert.equal(state.capture.triggerEvent, "Stop");
  assert.equal(state.summary.goal.value, "Add retry logic to the uploader");
  assert.equal(state.summary.goal.source, "transcript_inferred");
  assert.deepEqual(work(state), ["a.txt"]);
  assert.ok(state.summary.modifiedFiles.every((f) => f.source === "git_verified"));
  assert.equal(run(["status", "--check"]).code, 0, "fresh right after capture");
  assert.ok(!git(repo, "status", "--porcelain").includes(".ctx"), ".ctx/ is hidden by the git exclude init added");

  // ---- Claude -> Codex: Codex connects to the MCP server registered in ITS config.toml ----
  const block = /\[mcp_servers\.ctx-handover\]\s*command = "([^"]+)"\s*args = (\[[^\]]*\])/.exec(read(tomlFile));
  assert.ok(block, "init wrote the MCP registration");
  const mcpArgs = JSON.parse(block![2]!) as string[];
  const transport = new StdioClientTransport({ command: block![1]!, args: mcpArgs, cwd: repo, env, stderr: "pipe" });
  const codex = new Client({ name: "codex-mcp-client", version: "0.0.1" });
  await codex.connect(transport);
  try {
    const got = (await codex.callTool({ name: "get_handoff", arguments: {} })) as unknown as ToolResult;
    assert.match(got.structuredContent!.markdown, /Add retry logic to the uploader/);
    assert.equal(got.structuredContent!.freshness.kind, "fresh");

    const cp = (await codex.callTool({ name: "checkpoint_state", arguments: { nextStep: "Wire the retry helper into b.txt" } })) as unknown as ToolResult;
    assert.equal(cp.structuredContent!.ok, true);
  } finally {
    await codex.close();
  }
  state = readState(repo).state!;
  assert.equal(state.capture.sourceAgent, "codex", "the checkpoint came from a Codex client");
  assert.equal(state.summary.nextStep.value, "Wire the retry helper into b.txt");
  assert.equal(state.summary.nextStep.source, "agent_recorded");
  assert.equal(state.summary.goal.value, "Add retry logic to the uploader", "Codex's checkpoint did not clobber the Claude-derived goal");

  // ---- the workspace moves on after the checkpoint --------------------------
  write(repo, "b.txt", "bravo, edited by hand\n");
  const status = run(["status", "--check"]);
  assert.equal(status.code, 2, "drifted: exit 2");
  assert.match(status.out, /drifted/);
  assert.match(status.out, /b\.txt/);

  // A new Claude session starts: the REGISTERED SessionStart command injects the handoff with a warning.
  const inject = spawnSync(startCmd, { shell: true, cwd: repo, env, encoding: "utf8", timeout: 60_000, input: JSON.stringify({ hook_event_name: "SessionStart", source: "resume", cwd: repo, session_id: "claude-sess-2" }) });
  assert.equal(inject.status, 0, inject.stderr);
  assert.match(inject.stdout, /DRIFTED/);
  assert.match(inject.stdout, /Add retry logic to the uploader/);
  assert.match(inject.stdout, /Wire the retry helper into b\.txt/);

  // ---- hooks never fired for a Codex session: rescue it from the rollout on disk ----
  const uuid = "019a3333-0000-7000-8000-0000000000aa";
  const sessions = path.join(codexHome, "sessions", "2026", "12", "14");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `rollout-2026-12-14T10-00-00-${uuid}.jsonl`), [
    sessionMeta(repo, uuid),
    userEvent("Wire the retry helper into b.txt"),
    patchCall("p1", patchBody(["Update", "b.txt"])),
    shellCall("t1", "npm test"),
    callOutput("t1", "Exit code: 1\nOutput:\n# fail 1\nnot ok 1 - retries b.txt"),
    agentEvent("b.txt edited, but a test is failing."),
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");

  const list = run(["rescue", "--agent", "codex", "--list"]);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, new RegExp(uuid));
  const rescue = run(["rescue", "--agent", "codex", "--session", uuid]);
  assert.equal(rescue.code, 0, rescue.err);
  state = readState(repo).state!;
  assert.equal(state.capture.sourceAgent, "codex");
  assert.equal(state.capture.triggerEvent, "rescue");
  assert.equal(state.capture.sourceSessionId, uuid);
  assert.equal(state.summary.status, "in_progress"); // only a StopFailure event marks a session blocked
  assert.match(state.summary.activeBlocker!.value, /Tests failing \(npm test\)/, "the failing test becomes the blocker");
  assert.equal(state.summary.activeBlocker!.source, "transcript_inferred");
  assert.match(state.evidence.failingTest!.output, /not ok 1 - retries b\.txt/);
  assert.deepEqual(work(state), ["a.txt", "b.txt"]);
  assert.equal(run(["status", "--check"]).code, 0, "a rescue re-captures, so the state is fresh again");

  // ---- uninstall (twice) leaves every pre-existing byte as it was -----------
  const un1 = run(["uninstall"]);
  assert.equal(un1.code, 0, un1.err);
  assert.equal(read(settingsFile), preSettings, "settings.json byte-identical");
  assert.equal(read(mcpFile), preMcp, ".mcp.json byte-identical");
  assert.equal(read(tomlFile), preToml, "config.toml byte-identical");
  assert.equal(read(excludeFile), preExclude, "info/exclude byte-identical");
  assert.ok(fs.existsSync(ctxPaths(repo).state), "uninstall keeps the saved handoff unless --purge");

  const un2 = run(["uninstall"]);
  assert.equal(un2.code, 0, un2.err);
  assert.ok(!/^(updated|removed)/m.test(un2.out), un2.out);
  assert.equal(read(settingsFile), preSettings);
  assert.equal(read(tomlFile), preToml);
  assert.equal(read(excludeFile), preExclude);

  const purge = run(["uninstall", "--purge", "--yes"]);
  assert.equal(purge.code, 0, purge.err);
  assert.ok(!fs.existsSync(ctxPaths(repo).dir), "--purge removes .ctx/");
  assert.equal(read(settingsFile), preSettings);
});
