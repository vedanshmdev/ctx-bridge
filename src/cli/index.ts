#!/usr/bin/env node
// ctx-handover CLI. Commands: capture (incl. --from-hook), inject, status, inspect, clear, rescue, mcp, init, uninstall.

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command, CommanderError, Option } from "commander";
import type { Freshness, HandoffState } from "../core/schema.js";
import { TRIGGER_EVENTS, runCapture } from "../core/compile.js";
import { renderLayer1 } from "../core/render.js";
import { clearState, ctxPaths, readState, regenerateHandoffIfStale } from "../core/store.js";
import { checkFreshness, inspectWorkspace, isInsidePath, resolveStoreRoot } from "../core/workspace.js";
import { appendCaptureLog, HOOK_DEADLINE_MS, parseHookPayload, planHookCapture, withDeadline } from "../core/hook.js";
import { buildHandoffText, formatAge } from "../core/inject.js";
import { runMcpServer } from "../mcp/server.js";
import { claudeProjectsDir, findSessionById, listClaudeSessions, summarizeSessions } from "../core/sessions.js";
import { COMPRESSED_ROLLOUT_ERROR, codexSessionsDir, findCodexSessionById, listCodexSessions } from "../core/codex.js";
import type { TriggerEvent } from "../core/schema.js";
import {
  claudeMcpPath,
  claudeMcpUserCommand,
  claudeSettingsPath,
  installClaudeHooks,
  installClaudeMcp,
  uninstallClaudeHooks,
  uninstallClaudeMcp,
} from "../config/claude.js";
import { codexConfigPath, installCodexConfig, uninstallCodexConfig } from "../config/codex.js";
import { addGitExclude, removeGitExclude } from "../config/exclude.js";
import type { ConfigResult } from "../config/result.js";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  isTTY: boolean;
  confirm(question: string): Promise<boolean>;
  /** Whole stdin as text; "" when stdin is a terminal or nothing arrives within timeoutMs. */
  readStdin(timeoutMs: number): Promise<string>;
}

export function defaultIo(): Io {
  return {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: (q) =>
      new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        rl.question(q, (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
      }),
    readStdin: (timeoutMs) =>
      new Promise((resolve) => {
        if (process.stdin.isTTY) return resolve("");
        const chunks: Buffer[] = [];
        const done = () => { clearTimeout(timer); process.stdin.removeAllListeners(); process.stdin.pause(); resolve(Buffer.concat(chunks).toString("utf8")); };
        const timer = setTimeout(done, timeoutMs);
        process.stdin.on("data", (c: Buffer) => chunks.push(c));
        process.stdin.on("end", done);
        process.stdin.on("error", done);
      }),
  };
}

interface Globals { cwd?: string; json?: boolean; quiet?: boolean }

// ---- formatting ---------------------------------------------------------

export function describeFreshness(f: Freshness): string {
  switch (f.kind) {
    case "fresh": return "fresh";
    case "drifted": return `drifted (${f.changedPaths.length} file${f.changedPaths.length === 1 ? "" : "s"}: ${f.changedPaths.slice(0, 5).join(", ")}${f.changedPaths.length > 5 ? ", ..." : ""})`;
    case "diverged": return `diverged (${f.reason})`;
    case "unknown": return "unknown (partial confidence)";
  }
}

export { formatAge };

const where = (s: HandoffState): string =>
  s.workspace.isGitRepo ? `${s.workspace.branch ?? "detached"}@${(s.workspace.baseCommitSha ?? "unborn").slice(0, 7)}` : "no git";

function renderLayer2(state: HandoffState, file?: string): string {
  const ev = state.evidence;
  const parts: string[] = [];
  if (ev.failingTest) {
    parts.push(`== failing test [test] ==\n$ ${ev.failingTest.command ?? "(unknown command)"}\n${ev.failingTest.output}`);
  }
  const diffs = file ? ev.diffSnippets.filter((d) => d.path === file) : ev.diffSnippets;
  if (diffs.length) {
    parts.push("== diffs [git] ==\n" + diffs.map((d) => `--- ${d.path}${d.staged ? " (staged)" : ""}${d.truncated ? " [truncated]" : ""}\n${d.patch}`).join("\n"));
  } else if (file) {
    parts.push(`== diffs ==\n(no diff snippet for ${file})`);
  }
  if (ev.lastAssistantNote) parts.push(`== last assistant note ${ev.lastAssistantNote.source === "agent_recorded" ? "[agent]" : "[inferred]"} ==\n${ev.lastAssistantNote.value}`);
  return parts.length ? parts.join("\n\n") + "\n" : "(no Layer 2 evidence captured)\n";
}

// ---- commands -----------------------------------------------------------

type Handler = (io: Io, cwd: string, g: Globals) => Promise<number>;

interface CaptureOpts { event?: string; agent: "claude-code" | "codex"; transcript?: string; sessionId?: string; lastMessage?: string; fromHook?: boolean }

/** Hook mode: silent, never throws, always exit 0. Problems go to .ctx/capture.log. */
function hookCaptureCmd(o: CaptureOpts): Handler {
  return async (io, cwd) => {
    let logCwd = cwd;
    try {
      const payload = parseHookPayload(await io.readStdin(2000));
      const plan = planHookCapture(payload, { event: o.event, agent: o.agent, cwd, transcript: o.transcript, sessionId: o.sessionId, lastMessage: o.lastMessage });
      logCwd = plan.kind === "capture" ? plan.input.cwd : plan.cwd;
      if (plan.kind === "capture") {
        const r = await withDeadline(runCapture(plan.input), HOOK_DEADLINE_MS);
        if (r.timedOut) appendCaptureLog(logCwd, `error: capture exceeded ${HOOK_DEADLINE_MS} ms`);
        else if (r.error) appendCaptureLog(logCwd, `error: ${r.error instanceof Error ? r.error.message : String(r.error)}`);
      }
      for (const w of plan.warnings) appendCaptureLog(logCwd, `warning: ${w}`);
      if (!payload && !o.event) appendCaptureLog(logCwd, "warning: stdin was empty or not a JSON object");
    } catch (e) {
      appendCaptureLog(logCwd, `error: ${e instanceof Error ? e.message : String(e)}`);
    }
    return 0;
  };
}

function injectCmd(o: { format: "hook" | "markdown"; maxChars: number }): Handler {
  return async (io, cwd) => {
    // SessionStart hands us {source, cwd, ...} on stdin; a terminal run has none.
    const payload = parseHookPayload(await io.readStdin(500));
    const { text } = buildHandoffText(payload?.cwd ?? cwd, { format: o.format, maxChars: o.maxChars, source: payload?.source });
    if (text) io.out(text + "\n");
    return 0;
  };
}

function captureCmd(o: CaptureOpts): Handler {
  if (o.fromHook) return hookCaptureCmd(o);
  return async (io, cwd, g) => {
    const trigger = (o.event ?? "manual") as TriggerEvent;
    if (!TRIGGER_EVENTS.includes(trigger)) {
      io.err(`ctx-handover: unknown --event "${o.event}". Expected one of: ${TRIGGER_EVENTS.join(", ")}\n`);
      return 1;
    }
    let transcriptPath: string | null = null;
    if (o.transcript) {
      transcriptPath = path.resolve(o.transcript);
      if (!fs.existsSync(transcriptPath)) {
        io.err(`ctx-handover: transcript not found: ${transcriptPath}\n`);
        return 1;
      }
    }
    const { state } = await runCapture({
      cwd, agent: o.agent, trigger, sessionId: o.sessionId ?? null, transcriptPath, lastMessage: o.lastMessage ?? null,
    });
    if (g.json) io.out(JSON.stringify({ captureSeq: state.capture.captureSeq, trigger, confidence: state.workspace.confidence, branch: state.workspace.branch, baseCommitSha: state.workspace.baseCommitSha, files: state.summary.modifiedFiles.length }) + "\n");
    else if (!g.quiet) io.out(`Captured #${state.capture.captureSeq} (${trigger}) on ${where(state)} [${state.workspace.confidence}]: ${state.summary.modifiedFiles.length} changed file(s)\n`);
    return 0;
  };
}

function statusCmd(check: boolean): Handler {
  return async (io, cwd, g) => {
    const { state } = readState(cwd);
    if (!state) {
      if (g.json) io.out(JSON.stringify({ state: null }) + "\n");
      else io.out("No handoff state. Run `ctx-handover capture` first.\n");
      return check ? 2 : 0;
    }
    const regenerated = regenerateHandoffIfStale(cwd);
    const freshness = checkFreshness(cwd, state.workspace);
    const ageMs = Date.now() - Date.parse(state.capture.capturedAt);
    if (g.json) {
      io.out(JSON.stringify({ freshness, capturedAt: state.capture.capturedAt, ageSeconds: Math.round(ageMs / 1000), branch: state.workspace.branch, baseCommitSha: state.workspace.baseCommitSha, confidence: state.workspace.confidence, captureSeq: state.capture.captureSeq, triggerEvent: state.capture.triggerEvent, handoffRegenerated: regenerated }) + "\n");
    } else if (!g.quiet) {
      io.out(
        `freshness:  ${describeFreshness(freshness)}\n` +
        `captured:   ${state.capture.capturedAt} (${formatAge(ageMs)}), #${state.capture.captureSeq} via ${state.capture.triggerEvent} (${state.capture.sourceAgent})\n` +
        `workspace:  ${where(state)}\n` +
        `confidence: ${state.workspace.confidence}\n` +
        (regenerated ? "note:       HANDOFF.md was out of sync and has been regenerated\n" : ""),
      );
    }
    return check && freshness.kind !== "fresh" ? 2 : 0;
  };
}

function inspectCmd(o: { layer: string; file?: string; raw?: boolean }): Handler {
  return async (io, cwd, g) => {
    const { state } = readState(cwd);
    if (!state) {
      io.err("ctx-handover: no handoff state to inspect.\n");
      return 1;
    }
    regenerateHandoffIfStale(cwd);
    if (o.raw) {
      io.out(fs.readFileSync(ctxPaths(cwd).state, "utf8"));
    } else if (o.layer === "2") {
      if (g.json) io.out(JSON.stringify(o.file ? { ...state.evidence, diffSnippets: state.evidence.diffSnippets.filter((d) => d.path === o.file) } : state.evidence, null, 2) + "\n");
      else io.out(renderLayer2(state, o.file));
    } else if (g.json) {
      io.out(JSON.stringify(state.summary, null, 2) + "\n");
    } else {
      io.out(renderLayer1(state) + "\n");
    }
    return 0;
  };
}

function clearCmd(yes: boolean): Handler {
  return async (io, cwd, g) => {
    if (!yes) {
      if (!io.isTTY) {
        io.err("ctx-handover: refusing to clear without --yes in a non-interactive session.\n");
        return 1;
      }
      if (!(await io.confirm("Delete .ctx/state.json and .ctx/HANDOFF.md? [y/N] "))) {
        io.out("Aborted.\n");
        return 1;
      }
    }
    const removed = clearState(cwd);
    if (!g.quiet) io.out(removed ? "Cleared handoff state.\n" : "Nothing to clear.\n");
    return 0;
  };
}

interface RescueOpts { list?: boolean; session?: string; latest?: boolean; transcript?: string; agent: "claude-code" | "codex"; dryRun?: boolean }

function rescueCmd(o: RescueOpts): Handler {
  return async (io, cwd, g) => {
    const codex = o.agent === "codex";
    const label = codex ? "Codex" : "Claude Code";
    const repo = inspectWorkspace(cwd).identity.canonicalRepoPath;
    const projectsDir = codex ? codexSessionsDir() : claudeProjectsDir();
    const list = (limit?: number) => (codex ? listCodexSessions(repo, { sessionsDir: projectsDir, limit }) : listClaudeSessions(repo, { projectsDir, limit }));
    const find = (id: string) => (codex ? findCodexSessionById(id, projectsDir) : findSessionById(id, projectsDir));

    if (o.list) {
      const rows = await summarizeSessions(list(), o.agent);
      if (g.json) io.out(JSON.stringify(rows.map((r) => ({ id: r.id, modified: new Date(r.mtimeMs).toISOString(), size: r.size, cwd: r.cwd, goal: r.goal }))) + "\n");
      else if (rows.length === 0) io.out(`No ${label} sessions found for ${repo}\n`);
      else io.out(rows.map((r) => `${r.id}  ${new Date(r.mtimeMs).toISOString()}  ${Math.round(r.size / 1024)} KB  ${(r.goal ?? "(no prompt)").replace(/\s+/g, " ").slice(0, 70)}`).join("\n") + "\n");
      return 0;
    }

    let file: string;
    let sessionId: string | null = null;
    if (o.transcript) {
      file = path.resolve(o.transcript);
      if (!fs.existsSync(file)) { io.err(`ctx-handover: transcript not found: ${file}\n`); return 1; }
    } else if (o.session) {
      const s = find(o.session);
      if (s && s.file.toLowerCase().endsWith(".zst")) { io.err(`ctx-handover: ${COMPRESSED_ROLLOUT_ERROR}: ${s.file}\n`); return 1; }
      if (!s) { io.err(`ctx-handover: no session "${o.session}" under ${projectsDir}\n`); return 1; }
      if (s.cwd && !isInsidePath(s.cwd, repo)) io.err(`ctx-handover: warning: session was recorded in ${s.cwd}, not in ${repo}\n`);
      file = s.file;
      sessionId = s.id;
    } else if (o.latest) {
      const rows = await summarizeSessions(list(5), o.agent);
      if (rows.length === 0) { io.err(`ctx-handover: no ${label} sessions recorded for ${repo}\n`); return 1; }
      io.err("Candidate sessions (newest first):\n" + rows.map((r, i) => `${i === 0 ? ">" : " "} ${r.id}  ${new Date(r.mtimeMs).toISOString()}  ${(r.goal ?? "(no prompt)").replace(/\s+/g, " ").slice(0, 60)}\n`).join(""));
      if (!io.isTTY) {
        io.err("ctx-handover: refusing to pick a session non-interactively. Re-run with --session <id>.\n");
        return 1;
      }
      if (!(await io.confirm(`Capture from ${rows[0]!.id}? [y/N] `))) { io.out("Aborted.\n"); return 1; }
      file = rows[0]!.file;
      sessionId = rows[0]!.id;
    } else {
      io.err("ctx-handover: rescue needs one of --list, --latest, --session <id> or --transcript <path>.\n");
      return 1;
    }

    const { state, written } = await runCapture(
      { cwd, agent: o.agent, trigger: "rescue", sessionId, transcriptPath: file },
      { dryRun: o.dryRun, existing: o.dryRun ? readState(cwd).state : undefined },
    );
    if (g.json) io.out(JSON.stringify({ written, captureSeq: state.capture.captureSeq, summary: state.summary }) + "\n");
    else if (o.dryRun) io.out(renderLayer1(state) + "\n\n(dry run: nothing written)\n");
    else if (!g.quiet) io.out(`Rescued #${state.capture.captureSeq} from ${path.basename(file)} on ${where(state)} [${state.workspace.confidence}]\n`);
    return 0;
  };
}

// ---- init / uninstall ---------------------------------------------------

/** Absolute path of the built CLI (what the hook commands and the Codex MCP entry point at), or null if unbuilt. */
export function resolveCliPath(): string | null {
  const here = fileURLToPath(import.meta.url);
  if (here.endsWith(".js")) return here; // running from dist/
  const built = path.resolve(path.dirname(here), "../../dist/cli/index.js"); // running from src/ (tsx)
  return fs.existsSync(built) ? built : null;
}

/**
 * True for a path inside a throw-away package cache (`npx`, `pnpm dlx`, `bunx`, `yarn dlx`). Hooks and MCP entries
 * store the absolute path of this CLI, so registering such a path would silently break once the cache is cleaned.
 */
export function isEphemeralInstallPath(p: string): boolean {
  const n = p.replace(/\\/g, "/").toLowerCase();
  return /\/_npx\//.test(n) || /\/(?:pnpm\/)?dlx[-\w]*\//.test(n) || /\/bunx-[^/]*\//.test(n) || /\/xfs-[^/]*\//.test(n);
}

function reportConfig(io: Io, g: Globals, results: ConfigResult[]): number {
  if (g.json) io.out(JSON.stringify(results) + "\n");
  else if (!g.quiet) {
    for (const r of results) {
      io.out(`${r.action.padEnd(9)} ${r.target}: ${r.file}\n`);
      for (const n of r.notes) io.out(`          ${n}\n`);
    }
  }
  return results.some((r) => r.action === "error") ? 1 : 0;
}

interface InitOpts { scope: "project" | "user"; claude?: boolean; codex?: boolean; dryRun?: boolean }

function initCmd(o: InitOpts): Handler {
  return async (io, cwd, g) => {
    const cli = resolveCliPath();
    if (!cli) {
      io.err("ctx-handover: dist/cli/index.js not found. Run `npm run build` first; hooks must point at the built CLI.\n");
      return 1;
    }
    if (isEphemeralInstallPath(cli)) {
      io.err(
        "ctx-handover: refusing to register hooks from a temporary npx/dlx cache; they would break when the cache is cleaned.\n" +
        "Install it first, then run init:  npm install -g ctx-handover && ctx-handover init\n",
      );
      return 1;
    }
    const explicit = Boolean(o.claude || o.codex);
    const results: ConfigResult[] = [];
    if (!explicit || o.claude) {
      const r = installClaudeHooks(claudeSettingsPath(o.scope, cwd), cli, { dryRun: o.dryRun });
      r.target = `claude hooks (${o.scope})`;
      results.push(r);
      if (o.scope === "project") {
        const m = installClaudeMcp(claudeMcpPath(cwd), cli, { dryRun: o.dryRun });
        m.target = "claude mcp (project)";
        results.push(m);
      } else {
        // ~/.claude.json is rewritten constantly by Claude Code; registering there is left to its own CLI.
        results.push({
          target: "claude mcp (user)",
          file: "~/.claude.json",
          action: "skipped",
          notes: ["not edited automatically; to register the MCP tools for every project, run:", claudeMcpUserCommand(cli)],
        });
      }
    }
    if (!explicit || o.codex) results.push(installCodexConfig(codexConfigPath(), cli, { dryRun: o.dryRun, force: Boolean(o.codex) }));
    results.push(addGitExclude(cwd, { dryRun: o.dryRun }));
    if (!g.json && !g.quiet && o.dryRun) io.out("(dry run: nothing written)\n");
    return reportConfig(io, g, results);
  };
}

function uninstallCmd(o: { purge?: boolean; yes?: boolean; dryRun?: boolean }): Handler {
  return async (io, cwd, g) => {
    const dryRun = o.dryRun;
    const results: ConfigResult[] = [
      uninstallClaudeHooks(claudeSettingsPath("project", cwd), { dryRun }),
      uninstallClaudeHooks(claudeSettingsPath("user", cwd), { dryRun }),
      uninstallClaudeMcp(claudeMcpPath(cwd), { dryRun }),
      uninstallCodexConfig(codexConfigPath(), { dryRun }),
      removeGitExclude(cwd, { dryRun }),
    ];
    // Distinguish the two Claude lines in the report.
    results[0]!.target = "claude hooks (project)";
    results[1]!.target = "claude hooks (user)";
    results[2]!.target = "claude mcp (project)";

    if (o.purge) {
      const dir = ctxPaths(cwd).dir;
      if (!fs.existsSync(dir)) {
        results.push({ target: "ctx data", file: dir, action: "unchanged", notes: [".ctx/ does not exist"] });
      } else if (dryRun) {
        results.push({ target: "ctx data", file: dir, action: "removed", notes: ["dry run: not deleted"] });
      } else if (!o.yes && !io.isTTY) {
        results.push({ target: "ctx data", file: dir, action: "error", notes: ["refusing to delete .ctx/ without --yes in a non-interactive session"] });
      } else if (!o.yes && !(await io.confirm(`Delete ${dir} (saved handoff state)? [y/N] `))) {
        results.push({ target: "ctx data", file: dir, action: "skipped", notes: ["declined"] });
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
        results.push({ target: "ctx data", file: dir, action: "removed", notes: [] });
      }
    }
    if (!g.json && !g.quiet && dryRun) io.out("(dry run: nothing written)\n");
    return reportConfig(io, g, results);
  };
}

// ---- program ------------------------------------------------------------

export async function runCli(argv: string[], io: Io = defaultIo()): Promise<number> {
  // A hook must never block the agent: in hook mode nothing is printed and the exit code is always 0.
  const hookMode = argv.includes("--from-hook");
  if (hookMode) io = { ...io, out: () => undefined, err: () => undefined };

  let code = 0;
  const run = (build: (opts: Record<string, unknown>) => Handler) => async (opts: Record<string, unknown>, cmd: Command) => {
    const g = cmd.optsWithGlobals() as Globals;
    // State lives at the repo root even when invoked from a subdirectory.
    const cwd = resolveStoreRoot(path.resolve(g.cwd ?? process.cwd()));
    try {
      code = await build(opts)(io, cwd, g);
    } catch (e) {
      io.err(`ctx-handover: ${e instanceof Error ? e.message : String(e)}\n`);
      code = 1;
    }
  };

  const program = new Command("ctx-handover")
    .description("Local handoff snapshots for switching between Claude Code and Codex CLI")
    .option("--cwd <path>", "workspace directory (default: current directory)")
    .option("--json", "machine-readable output")
    .option("--quiet", "suppress informational output")
    .exitOverride()
    .configureOutput({ writeOut: io.out, writeErr: io.err });

  const agentOpt = () => new Option("--agent <agent>", "source agent").choices(["claude-code", "codex"]).default("claude-code");

  program.command("capture").description("Compile and write the handoff state")
    .option("--event <name>", `trigger event (${TRIGGER_EVENTS.join("|")})`)
    .addOption(agentOpt())
    .option("--transcript <path>", "session transcript (.jsonl)")
    .option("--session-id <id>", "source session id")
    .option("--last-message <text>", "last assistant message")
    .option("--from-hook", "read the hook payload from stdin; silent, never fails")
    .action(run((o) => captureCmd(o as unknown as CaptureOpts)));

  program.command("inject").description("Print the handoff for SessionStart (reads nothing from disk but .ctx/state.json)")
    .addOption(new Option("--format <format>", "output format").choices(["hook", "markdown"]).default("hook"))
    .addOption(new Option("--max-chars <n>", "character budget").argParser((v) => { const n = Number.parseInt(v, 10); if (!Number.isFinite(n) || n < 1) throw new Error("--max-chars must be a positive integer"); return n; }).default(1500))
    .action(run((o) => injectCmd(o as unknown as { format: "hook" | "markdown"; maxChars: number })));

  program.command("mcp").description("Run the stdio MCP server (JSON-RPC on stdout; nothing else is ever written there)")
    .action(run(() => async (_io, cwd) => { await runMcpServer({ defaultCwd: cwd }); return 0; }));

  program.command("status").description("Show freshness, age, branch and confidence")
    .option("--check", "exit 2 unless the state is fresh")
    .action(run((o) => statusCmd(Boolean(o.check))));

  program.command("inspect").description("Print Layer 1 (default) or Layer 2 evidence")
    .addOption(new Option("--layer <n>", "layer to print").choices(["1", "2"]).default("1"))
    .option("--file <path>", "restrict diffs to one path (layer 2)")
    .option("--raw", "print state.json verbatim")
    .action(run((o) => inspectCmd(o as Parameters<typeof inspectCmd>[0])));

  program.command("clear").description("Delete state.json and HANDOFF.md")
    .option("--yes", "do not prompt")
    .action(run((o) => clearCmd(Boolean(o.yes))));

  program.command("rescue").description("Capture from an on-disk session when hooks never fired")
    .option("--list", "list sessions recorded for this repo")
    .option("--session <id>", "capture from a specific session id")
    .option("--latest", "capture from the newest session for this repo (asks to confirm)")
    .option("--transcript <path>", "capture from a transcript file")
    .addOption(agentOpt())
    .option("--dry-run", "show the result without writing")
    .action(run((o) => rescueCmd(o as unknown as RescueOpts)));

  program.command("init").description("Register ctx-handover hooks (Claude Code) and the MCP server (Codex); idempotent")
    .addOption(new Option("--scope <scope>", "where to write Claude Code hooks").choices(["project", "user"]).default("project"))
    .option("--claude", "only configure Claude Code")
    .option("--codex", "only configure Codex (creates ~/.codex if missing)")
    .option("--dry-run", "show what would change without writing")
    .action(run((o) => initCmd(o as unknown as InitOpts)));

  program.command("uninstall").description("Remove only ctx-handover entries from Claude Code settings, Codex config and .git/info/exclude")
    .option("--purge", "also delete this repo's .ctx/ directory")
    .option("--yes", "do not prompt for --purge")
    .option("--dry-run", "show what would change without writing")
    .action(run((o) => uninstallCmd(o as unknown as { purge?: boolean; yes?: boolean; dryRun?: boolean })));

  try {
    await program.parseAsync(argv, { from: "user" });
    return hookMode ? 0 : code;
  } catch (e) {
    if (hookMode) return 0;
    if (e instanceof CommanderError) return e.exitCode === 0 ? 0 : 1; // usage errors were already printed
    io.err(`ctx-handover: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

// Run only when executed directly (not when imported by tests).
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href) {
  runCli(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
