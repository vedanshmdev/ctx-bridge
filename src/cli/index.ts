#!/usr/bin/env node
// ctx-bridge CLI. Phase 5 commands: capture, status, inspect, clear, rescue.
// (init, uninstall, inject, mcp and --from-hook arrive in later phases.)

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { pathToFileURL } from "node:url";
import { Command, CommanderError, Option } from "commander";
import type { Freshness, HandoffState } from "../core/schema.js";
import { TRIGGER_EVENTS, runCapture } from "../core/compile.js";
import { renderLayer1 } from "../core/render.js";
import { clearState, ctxPaths, readState, regenerateHandoffIfStale } from "../core/store.js";
import { checkFreshness, inspectWorkspace, isInsidePath } from "../core/workspace.js";
import { claudeProjectsDir, findSessionById, listClaudeSessions, summarizeSessions } from "../core/sessions.js";
import type { TriggerEvent } from "../core/schema.js";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  isTTY: boolean;
  confirm(question: string): Promise<boolean>;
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

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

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

function captureCmd(o: { event?: string; agent: "claude-code" | "codex"; transcript?: string; sessionId?: string; lastMessage?: string }): Handler {
  return async (io, cwd, g) => {
    const trigger = (o.event ?? "manual") as TriggerEvent;
    if (!TRIGGER_EVENTS.includes(trigger)) {
      io.err(`ctx-bridge: unknown --event "${o.event}". Expected one of: ${TRIGGER_EVENTS.join(", ")}\n`);
      return 1;
    }
    let transcriptPath: string | null = null;
    if (o.transcript) {
      transcriptPath = path.resolve(o.transcript);
      if (!fs.existsSync(transcriptPath)) {
        io.err(`ctx-bridge: transcript not found: ${transcriptPath}\n`);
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
      else io.out("No handoff state. Run `ctx-bridge capture` first.\n");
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
      io.err("ctx-bridge: no handoff state to inspect.\n");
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
        io.err("ctx-bridge: refusing to clear without --yes in a non-interactive session.\n");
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
    if (o.agent === "codex") {
      io.err("ctx-bridge: rescue for Codex sessions is not implemented yet (planned for Phase 8).\n");
      return 1;
    }
    const repo = inspectWorkspace(cwd).identity.canonicalRepoPath;
    const projectsDir = claudeProjectsDir();

    if (o.list) {
      const rows = await summarizeSessions(listClaudeSessions(repo, { projectsDir }));
      if (g.json) io.out(JSON.stringify(rows.map((r) => ({ id: r.id, modified: new Date(r.mtimeMs).toISOString(), size: r.size, cwd: r.cwd, goal: r.goal }))) + "\n");
      else if (rows.length === 0) io.out(`No Claude Code sessions found for ${repo}\n`);
      else io.out(rows.map((r) => `${r.id}  ${new Date(r.mtimeMs).toISOString()}  ${Math.round(r.size / 1024)} KB  ${(r.goal ?? "(no prompt)").replace(/\s+/g, " ").slice(0, 70)}`).join("\n") + "\n");
      return 0;
    }

    let file: string;
    let sessionId: string | null = null;
    if (o.transcript) {
      file = path.resolve(o.transcript);
      if (!fs.existsSync(file)) { io.err(`ctx-bridge: transcript not found: ${file}\n`); return 1; }
    } else if (o.session) {
      const s = findSessionById(o.session, projectsDir);
      if (!s) { io.err(`ctx-bridge: no session "${o.session}" under ${projectsDir}\n`); return 1; }
      if (s.cwd && !isInsidePath(s.cwd, repo)) io.err(`ctx-bridge: warning: session was recorded in ${s.cwd}, not in ${repo}\n`);
      file = s.file;
      sessionId = s.id;
    } else if (o.latest) {
      const rows = await summarizeSessions(listClaudeSessions(repo, { projectsDir, limit: 5 }));
      if (rows.length === 0) { io.err(`ctx-bridge: no Claude Code sessions recorded for ${repo}\n`); return 1; }
      io.err("Candidate sessions (newest first):\n" + rows.map((r, i) => `${i === 0 ? ">" : " "} ${r.id}  ${new Date(r.mtimeMs).toISOString()}  ${(r.goal ?? "(no prompt)").replace(/\s+/g, " ").slice(0, 60)}\n`).join(""));
      if (!io.isTTY) {
        io.err("ctx-bridge: refusing to pick a session non-interactively. Re-run with --session <id>.\n");
        return 1;
      }
      if (!(await io.confirm(`Capture from ${rows[0]!.id}? [y/N] `))) { io.out("Aborted.\n"); return 1; }
      file = rows[0]!.file;
      sessionId = rows[0]!.id;
    } else {
      io.err("ctx-bridge: rescue needs one of --list, --latest, --session <id> or --transcript <path>.\n");
      return 1;
    }

    const { state, written } = await runCapture(
      { cwd, agent: "claude-code", trigger: "rescue", sessionId, transcriptPath: file },
      { dryRun: o.dryRun, existing: o.dryRun ? readState(cwd).state : undefined },
    );
    if (g.json) io.out(JSON.stringify({ written, captureSeq: state.capture.captureSeq, summary: state.summary }) + "\n");
    else if (o.dryRun) io.out(renderLayer1(state) + "\n\n(dry run: nothing written)\n");
    else if (!g.quiet) io.out(`Rescued #${state.capture.captureSeq} from ${path.basename(file)} on ${where(state)} [${state.workspace.confidence}]\n`);
    return 0;
  };
}

// ---- program ------------------------------------------------------------

export async function runCli(argv: string[], io: Io = defaultIo()): Promise<number> {
  let code = 0;
  const run = (build: (opts: Record<string, unknown>) => Handler) => async (opts: Record<string, unknown>, cmd: Command) => {
    const g = cmd.optsWithGlobals() as Globals;
    const cwd = path.resolve(g.cwd ?? process.cwd());
    try {
      code = await build(opts)(io, cwd, g);
    } catch (e) {
      io.err(`ctx-bridge: ${e instanceof Error ? e.message : String(e)}\n`);
      code = 1;
    }
  };

  const program = new Command("ctx-bridge")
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
    .action(run((o) => captureCmd(o as Parameters<typeof captureCmd>[0])));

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

  try {
    await program.parseAsync(argv, { from: "user" });
    return code;
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode === 0 ? 0 : 1; // usage errors were already printed
    io.err(`ctx-bridge: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

// Run only when executed directly (not when imported by tests).
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href) {
  runCli(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
