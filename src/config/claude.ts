// Claude Code hook registration in .claude/settings.json (SPEC 5.5).
// Merge, never clobber: other hooks, other keys, key order and unknown fields are preserved.
// Hook shape (verified against the hooks reference):
//   "hooks": { "<Event>": [ { "matcher"?: "...", "hooks": [ { "type": "command", "command": "...", "timeout": <seconds> } ] } ] }

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readTextIfExists, result, writeTextAtomic, type ConfigResult, type WriteOptions } from "./result.js";

export const CAPTURE_EVENTS = ["Stop", "StopFailure", "Interrupt", "PreCompact"] as const;
export const INJECT_EVENT = "SessionStart";
export const CAPTURE_TIMEOUT_S = 20; // our own hard deadline is 8 s; Interrupt's default is 30 s
export const INJECT_TIMEOUT_S = 10;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** `node "<abs>/dist/cli/index.js" capture --from-hook`. Forward slashes work in bash, PowerShell and cmd. */
export function hookCommand(cliPath: string, sub: "capture" | "inject"): string {
  const p = cliPath.replace(/\\/g, "/");
  return sub === "capture" ? `node "${p}" capture --from-hook` : `node "${p}" inject`;
}

const BARE = /^\s*ctx-handover\s+(capture|inject)\b/;
const NODE_FORM = /^\s*node\s+"?[^"\n]*[\\/]dist[\\/]cli[\\/]index\.js"?\s+(capture|inject)\b/;

/** True for commands this tool registers: `ctx-handover capture|inject ...` or `node <...>/dist/cli/index.js capture|inject ...`. */
export function isCtxHandoverCommand(command: unknown): boolean {
  return typeof command === "string" && (BARE.test(command) || NODE_FORM.test(command));
}

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : path.join(os.homedir(), ".claude");
}

export function claudeSettingsPath(scope: "project" | "user", repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return scope === "user" ? path.join(claudeConfigDir(env), "settings.json") : path.join(repoRoot, ".claude", "settings.json");
}

// ---- formatting ---------------------------------------------------------

interface Style {
  indent: string | number;
  eol: "\n" | "\r\n";
  finalNewline: boolean;
}

function detectStyle(text: string): Style {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const m = /^([ \t]+)"/m.exec(text);
  const indent = m ? (m[1]!.includes("\t") ? "\t" : m[1]!.length) : 2;
  return { indent, eol, finalNewline: text === "" ? true : text.endsWith("\n") };
}

function serialize(value: unknown, s: Style): string {
  return JSON.stringify(value, null, s.indent).replace(/\n/g, s.eol) + (s.finalNewline ? s.eol : "");
}

class SettingsError extends Error {}

interface Loaded {
  data: Json;
  style: Style;
  existed: boolean;
  canonical: boolean; // re-serialising reproduces the file byte for byte
}

function load(file: string): Loaded {
  const text = readTextIfExists(file);
  if (text === null) return { data: {}, style: { indent: 2, eol: "\n", finalNewline: true }, existed: false, canonical: true };
  const style = detectStyle(text);
  if (text.trim() === "") return { data: {}, style, existed: true, canonical: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch (e) {
    throw new SettingsError(`${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}); left untouched`);
  }
  if (!isObj(parsed)) throw new SettingsError(`${file} must contain a JSON object; left untouched`);
  return { data: parsed, style, existed: true, canonical: serialize(parsed, style) === text };
}

/** Before rewriting a file whose formatting we cannot reproduce, keep a one-time copy. */
function backupIfNeeded(file: string, loaded: Loaded, notes: string[], opts: WriteOptions): void {
  if (!loaded.existed || loaded.canonical) return;
  const bak = `${file}.ctx-handover.bak`;
  notes.push(`formatting was normalised; original saved as ${path.basename(bak)}`);
  if (!opts.dryRun && !fs.existsSync(bak)) fs.copyFileSync(file, bak);
}

// ---- install ------------------------------------------------------------

interface HookEntry { type?: unknown; command?: unknown; timeout?: unknown }

function groupsOf(hooks: Json, event: string, file: string): Json[] {
  const v = hooks[event];
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new SettingsError(`${file}: "hooks.${event}" is not an array; left untouched`);
  return v as Json[];
}

/** Add (or refresh) our hooks. Safe to run repeatedly. */
export function installClaudeHooks(file: string, cliPath: string, opts: WriteOptions = {}): ConfigResult {
  const label = "claude hooks";
  let loaded: Loaded;
  try {
    loaded = load(file);
  } catch (e) {
    if (e instanceof SettingsError) return result(label, file, "error", e.message);
    throw e;
  }
  const { data } = loaded;
  const notes: string[] = [];
  let changed = false;

  try {
    if (data.hooks !== undefined && !isObj(data.hooks)) throw new SettingsError(`${file}: "hooks" is not an object; left untouched`);
    const hooks: Json = isObj(data.hooks) ? data.hooks : {};

    const plan: Array<[string, "capture" | "inject", number]> = [
      ...CAPTURE_EVENTS.map((e): [string, "capture", number] => [e, "capture", CAPTURE_TIMEOUT_S]),
      [INJECT_EVENT, "inject", INJECT_TIMEOUT_S],
    ];

    for (const [event, sub, timeout] of plan) {
      const groups = groupsOf(hooks, event, file);
      const command = hookCommand(cliPath, sub);
      let present = false;
      for (const g of groups) {
        if (!isObj(g) || !Array.isArray(g.hooks)) continue;
        for (const h of g.hooks as HookEntry[]) {
          if (!isObj(h) || !isCtxHandoverCommand(h.command)) continue;
          present = true;
          if (h.command !== command) { (h as Json).command = command; changed = true; notes.push(`${event}: command path refreshed`); }
        }
      }
      if (!present) {
        groups.push({ hooks: [{ type: "command", command, timeout }] });
        hooks[event] = groups;
        changed = true;
      }
    }
    data.hooks = hooks;
  } catch (e) {
    if (e instanceof SettingsError) return result(label, file, "error", e.message);
    throw e;
  }

  if (!changed) return result(label, file, "unchanged");
  backupIfNeeded(file, loaded, notes, opts);
  if (!opts.dryRun) writeTextAtomic(file, serialize(data, loaded.style));
  return result(label, file, loaded.existed ? "updated" : "created", ...notes);
}

// ---- uninstall -----------------------------------------------------------

/** Remove only our hook entries, then prune only the containers that removal emptied. */
export function uninstallClaudeHooks(file: string, opts: WriteOptions = {}): ConfigResult {
  const label = "claude hooks";
  let loaded: Loaded;
  try {
    loaded = load(file);
  } catch (e) {
    if (e instanceof SettingsError) return result(label, file, "error", e.message);
    throw e;
  }
  if (!loaded.existed) return result(label, file, "unchanged", "file does not exist");
  const { data } = loaded;
  if (!isObj(data.hooks)) return result(label, file, "unchanged", "no ctx-handover hooks");

  const hooks = data.hooks;
  let removedAny = false;

  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    let touched = false;
    const kept: unknown[] = [];
    for (const g of groups) {
      if (!isObj(g) || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const inner = (g.hooks as unknown[]).filter((h) => !(isObj(h) && isCtxHandoverCommand(h.command)));
      if (inner.length === g.hooks.length) { kept.push(g); continue; }
      touched = true;
      if (inner.length > 0) { g.hooks = inner; kept.push(g); } // the user's own hooks in the same group stay
    }
    if (!touched) continue;
    removedAny = true;
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }

  if (!removedAny) return result(label, file, "unchanged", "no ctx-handover hooks");
  if (Object.keys(hooks).length === 0) delete data.hooks;

  const notes: string[] = [];
  if (Object.keys(data).length === 0) {
    // The file only existed to hold our hooks.
    if (!opts.dryRun) fs.unlinkSync(file);
    return result(label, file, "removed", "file was empty after removal and has been deleted");
  }
  backupIfNeeded(file, loaded, notes, opts);
  if (!opts.dryRun) writeTextAtomic(file, serialize(data, loaded.style));
  return result(label, file, "updated", ...notes);
}

// ---- Claude Code MCP registration (.mcp.json) -----------------------------
// Hooks save and inject the handoff automatically; the MCP server is what lets the agent itself call
// get_handoff / get_handoff_details / checkpoint_state / clear_handoff.
// Project scope: a `ctx-handover` entry under `mcpServers` in `<repo>/.mcp.json` (stdio is the default
// transport, so no `type` is needed). Claude Code asks the user to approve a project server on first use.
// User scope lives in ~/.claude.json, which Claude Code rewrites constantly; we never edit it and print
// the equivalent `claude mcp add` command instead.

export const MCP_SERVER_NAME = "ctx-handover";

export function claudeMcpPath(repoRoot: string): string {
  return path.join(repoRoot, ".mcp.json");
}

/** The command a user runs to register the server at user scope (we do not edit ~/.claude.json ourselves). */
export function claudeMcpUserCommand(cliPath: string): string {
  return `claude mcp add --scope user ${MCP_SERVER_NAME} -- node "${cliPath.replace(/\\/g, "/")}" mcp`;
}

const OUR_ARGS_PATH = /[\\/]dist[\\/]cli[\\/]index\.js$/;

/** `node <...>/dist/cli/index.js mcp` or a bare `ctx-handover mcp`: entries this tool writes. Anything else is the user's. */
function isOurMcpEntry(v: unknown): boolean {
  if (!isObj(v) || !Array.isArray(v.args)) return false;
  const [first, second] = v.args as unknown[];
  if (v.command === "node") return typeof first === "string" && OUR_ARGS_PATH.test(first) && second === "mcp";
  return v.command === "ctx-handover" && first === "mcp";
}

function mcpServersOf(data: Json, file: string): Json {
  if (data.mcpServers === undefined) return {};
  if (!isObj(data.mcpServers)) throw new SettingsError(`${file}: "mcpServers" is not an object; left untouched`);
  return data.mcpServers;
}

/** Add (or refresh) our `mcpServers.ctx-handover` entry. Other servers, other keys and extra fields on our entry are preserved. */
export function installClaudeMcp(file: string, cliPath: string, opts: WriteOptions = {}): ConfigResult {
  const label = "claude mcp";
  let loaded: Loaded;
  try {
    loaded = load(file);
  } catch (e) {
    if (e instanceof SettingsError) return result(label, file, "error", e.message);
    throw e;
  }
  const { data } = loaded;
  let servers: Json;
  try {
    servers = mcpServersOf(data, file);
  } catch (e) {
    if (e instanceof SettingsError) return result(label, file, "error", e.message);
    throw e;
  }

  const command = "node";
  const args = [cliPath.replace(/\\/g, "/"), "mcp"];
  const notes: string[] = [];
  const existing = servers[MCP_SERVER_NAME];
  if (existing !== undefined && !isOurMcpEntry(existing)) {
    return result(label, file, "skipped", `an unmanaged "${MCP_SERVER_NAME}" server already exists; left alone`);
  }
  if (isObj(existing)) {
    const same = existing.command === command && JSON.stringify(existing.args) === JSON.stringify(args);
    if (same) return result(label, file, "unchanged");
    existing.command = command;
    existing.args = args;
    notes.push("command path refreshed");
  } else {
    servers[MCP_SERVER_NAME] = { command, args };
  }
  data.mcpServers = servers;

  backupIfNeeded(file, loaded, notes, opts);
  if (!opts.dryRun) writeTextAtomic(file, serialize(data, loaded.style));
  return result(label, file, loaded.existed ? "updated" : "created", ...notes);
}

/** Remove only our entry; prune `mcpServers` and delete the file only if that leaves them empty. */
export function uninstallClaudeMcp(file: string, opts: WriteOptions = {}): ConfigResult {
  const label = "claude mcp";
  let loaded: Loaded;
  try {
    loaded = load(file);
  } catch (e) {
    if (e instanceof SettingsError) return result(label, file, "error", e.message);
    throw e;
  }
  if (!loaded.existed) return result(label, file, "unchanged", "file does not exist");
  const { data } = loaded;
  if (!isObj(data.mcpServers)) return result(label, file, "unchanged", "no ctx-handover server");

  const servers = data.mcpServers;
  const existing = servers[MCP_SERVER_NAME];
  if (existing === undefined) return result(label, file, "unchanged", "no ctx-handover server");
  if (!isOurMcpEntry(existing)) return result(label, file, "unchanged", `unmanaged "${MCP_SERVER_NAME}" server left alone`);

  delete servers[MCP_SERVER_NAME];
  if (Object.keys(servers).length === 0) delete data.mcpServers;

  if (Object.keys(data).length === 0) {
    // The file only existed to hold our server.
    if (!opts.dryRun) fs.unlinkSync(file);
    return result(label, file, "removed", "file was empty after removal and has been deleted");
  }
  const notes: string[] = [];
  backupIfNeeded(file, loaded, notes, opts);
  if (!opts.dryRun) writeTextAtomic(file, serialize(data, loaded.style));
  return result(label, file, "updated", ...notes);
}
