// Codex CLI MCP registration in ~/.codex/config.toml (SPEC 5.5). No TOML dependency is allowed, so we
// manage ONLY a fenced block by text replacement and never read or rewrite anything outside it.
// Verified against the Codex config reference: [mcp_servers.<id>] with `command` and `args`.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyBlock, hasBlock, removeBlock } from "./fence.js";
import { readTextIfExists, result, writeTextAtomic, type ConfigResult, type WriteOptions } from "./result.js";

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME ? env.CODEX_HOME : path.join(os.homedir(), ".codex");
}

export function codexConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexHome(env), "config.toml");
}

const tomlString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function codexBlockBody(cliPath: string): string[] {
  return [
    "[mcp_servers.ctx-handover]",
    'command = "node"',
    `args = [${tomlString(cliPath.replace(/\\/g, "/"))}, "mcp"]`,
  ];
}

// A server table of ours that is NOT inside our fence: the user (or an older setup) owns it.
const UNFENCED_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*(?:"ctx-handover"|'ctx-handover'|ctx-handover)\s*\]/m;

export function installCodexConfig(file: string, cliPath: string, opts: WriteOptions & { force?: boolean } = {}): ConfigResult {
  const label = "codex mcp";
  const existing = readTextIfExists(file);
  if (existing === null && !opts.force && !fs.existsSync(path.dirname(file))) {
    return result(label, file, "skipped", `${path.dirname(file)} not found (Codex not installed?); use --codex to create it`);
  }

  const text = existing ?? "";
  if (!hasBlock(text) && UNFENCED_TABLE.test(text)) {
    return result(label, file, "skipped", "an unmanaged [mcp_servers.ctx-handover] table already exists; left alone");
  }

  const next = applyBlock(text, codexBlockBody(cliPath));
  if (!next.changed) return result(label, file, "unchanged");
  if (!opts.dryRun) writeTextAtomic(file, next.text);
  return result(label, file, existing === null ? "created" : "updated");
}

export function uninstallCodexConfig(file: string, opts: WriteOptions = {}): ConfigResult {
  const label = "codex mcp";
  const text = readTextIfExists(file);
  if (text === null) return result(label, file, "unchanged", "file does not exist");
  const r = removeBlock(text);
  if (!r.removed) {
    return result(label, file, "unchanged", UNFENCED_TABLE.test(text) ? "unmanaged [mcp_servers.ctx-handover] table left alone" : "no ctx-handover block");
  }
  if (r.text === "") {
    if (!opts.dryRun) fs.unlinkSync(file); // the file existed only to hold our block
    return result(label, file, "removed", "file was empty after removal and has been deleted");
  }
  if (!opts.dryRun) writeTextAtomic(file, r.text);
  return result(label, file, "updated");
}
