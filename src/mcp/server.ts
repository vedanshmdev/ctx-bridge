// stdio MCP server (SPEC section 3). Four tools: get_handoff, get_handoff_details,
// checkpoint_state, clear_handoff. NOTHING may be written to stdout except JSON-RPC:
// no console.log anywhere, diagnostics go to stderr only.
//
// `zod` is imported directly because the SDK's tool API takes zod schemas. It is a required
// peer dependency of @modelcontextprotocol/sdk, so it is always installed alongside it; we do
// not list it in our own `dependencies` (CLAUDE.md allows only commander and the SDK).

import * as fs from "node:fs";
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { DiffSnippet, Freshness, HandoffState, Layer2Evidence, Tagged, TestFailure } from "../core/schema.js";
import { runCheckpoint } from "../core/compile.js";
import { buildHandoffText } from "../core/inject.js";
import { LAYER1_MAX_CHARS } from "../core/render.js";
import { clearState, readState } from "../core/store.js";
import { checkFreshness, resolveStoreRoot } from "../core/workspace.js";

export const DETAILS_DEFAULT_CHARS = 8000;
export const DETAILS_MAX_CHARS = 24000;

const INSTRUCTIONS =
  "ctx-handover keeps a compact handoff of the current coding task. Call get_handoff at the start of a session " +
  "to resume; call get_handoff_details only when you need diffs, the failing test output or the last note. " +
  "Call checkpoint_state when your goal, next step or blockers change, and before you stop. " +
  "Facts are tagged: [git] verified by git, [test] observed test output, [agent] recorded by an agent, [inferred] a guess.";

// ---- schemas ------------------------------------------------------------

const sourceSchema = z.enum(["git_verified", "test_output_observed", "agent_recorded", "transcript_inferred"]);

const freshnessSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fresh") }),
  z.object({ kind: z.literal("drifted"), changedPaths: z.array(z.string()) }),
  z.object({ kind: z.literal("diverged"), reason: z.enum(["head", "branch", "path"]) }),
  z.object({ kind: z.literal("unknown") }),
]);

const diffSnippetSchema = z.object({
  path: z.string(),
  staged: z.boolean(),
  patch: z.string(),
  truncated: z.boolean(),
  source: z.literal("git_verified"),
});

const testFailureSchema = z.object({
  command: z.string().nullable(),
  output: z.string(),
  source: z.literal("test_output_observed"),
});

const taggedNoteSchema = z.object({ value: z.string(), source: sourceSchema });

const cwdField = z.string().min(1).optional().describe("Workspace directory (default: the server's working directory)");

// ---- pure helpers (exported for tests) ----------------------------------

/** Normalise a user-supplied path to the repo-relative, forward-slash form stored in snippets. */
export function normalizeRelPath(file: string, root: string): string {
  let p = file.replace(/\\/g, "/");
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const win = process.platform === "win32";
  const startsWithRoot = win ? p.toLowerCase().startsWith(r.toLowerCase() + "/") : p.startsWith(r + "/");
  if (startsWithRoot) p = p.slice(r.length + 1);
  return p.replace(/^\.\//, "");
}

export type DetailsSection = "diffs" | "failing_test" | "last_note" | "all";

export interface Details {
  diffSnippets?: DiffSnippet[];
  failingTest?: TestFailure | null;
  lastAssistantNote?: Tagged<string> | null;
  truncated: boolean;
}

/**
 * Select Layer 2 evidence under a character budget (default 8000, hard cap 24000).
 * Order of spending: failing test, diffs, last note. `truncated` is true if anything was cut
 * or left out to honour the budget.
 */
export function selectDetails(
  evidence: Layer2Evidence,
  opts: { section: DetailsSection; file?: string; maxChars?: number; root?: string },
): Details {
  let remaining = Math.max(0, Math.min(Math.floor(opts.maxChars ?? DETAILS_DEFAULT_CHARS), DETAILS_MAX_CHARS));
  let truncated = false;
  const out: Details = { truncated: false };
  const all = opts.section === "all";

  const take = (text: string, keep: "start" | "end"): { text: string; cut: boolean } => {
    if (text.length <= remaining) {
      remaining -= text.length;
      return { text, cut: false };
    }
    const cut = remaining <= 0 ? "" : keep === "start" ? text.slice(0, remaining) : text.slice(text.length - remaining);
    remaining = 0;
    truncated = true;
    return { text: cut, cut: true };
  };

  if (all || opts.section === "failing_test") {
    const f = evidence.failingTest;
    out.failingTest = f ? { ...f, output: take(f.output, "end").text } : null;
  }

  if (all || opts.section === "diffs") {
    const want = opts.file === undefined ? null : normalizeRelPath(opts.file, opts.root ?? "");
    const snippets = want === null ? evidence.diffSnippets : evidence.diffSnippets.filter((d) => d.path === want);
    const kept: DiffSnippet[] = [];
    for (const d of snippets) {
      if (remaining <= 0) {
        truncated = true; // budget exhausted: the remaining snippets are omitted
        break;
      }
      const t = take(d.patch, "start");
      kept.push({ ...d, patch: t.text, truncated: d.truncated || t.cut });
    }
    out.diffSnippets = kept;
  }

  if (all || opts.section === "last_note") {
    const n = evidence.lastAssistantNote;
    out.lastAssistantNote = n ? { ...n, value: take(n.value, "end").text } : null;
  }

  out.truncated = truncated;
  return out;
}

/** Heuristic: the MCP client's name says whether this checkpoint came from Codex or Claude Code. */
export function agentFromClientName(name: string | undefined): "claude-code" | "codex" {
  return name !== undefined && /codex/i.test(name) ? "codex" : "claude-code";
}

// ---- server -------------------------------------------------------------

export interface ServerOptions {
  /** Directory used when a tool call has no `cwd` (default: process.cwd()). */
  defaultCwd?: string;
}

function ok<T extends Record<string, unknown>>(result: T): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
}

function fail(e: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
}

export function createServer(opts: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "ctx-handover", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  /** Resolve a tool's cwd to an existing directory; never create anything for a bogus path. */
  const workDir = (cwd: string | undefined): string => {
    const dir = path.resolve(cwd ?? opts.defaultCwd ?? process.cwd());
    if (!fs.existsSync(dir)) throw new Error(`cwd does not exist: ${dir}`);
    return dir;
  };
  const loadState = (root: string): HandoffState => {
    const { state } = readState(root, { quarantine: false });
    if (!state) throw new Error(`No handoff state found for ${root}. Nothing has been captured yet (try checkpoint_state).`);
    return state;
  };

  server.registerTool(
    "get_handoff",
    {
      title: "Get handoff",
      description:
        "Compact (<=1500 chars) summary of the previous session: goal, status, changed files, blocker, next step, " +
        "each tagged with its provenance. A DRIFTED/DIVERGED/STALE/PARTIAL warning is prepended when the workspace has moved on.",
      inputSchema: { cwd: cwdField },
      outputSchema: {
        markdown: z.string(),
        freshness: freshnessSchema,
        capturedAt: z.string(),
        confidence: z.enum(["verified", "partial"]),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ cwd }) => {
      try {
        const root = resolveStoreRoot(workDir(cwd));
        const { text, freshness, state } = buildHandoffText(root, { format: "markdown", maxChars: LAYER1_MAX_CHARS });
        if (!state || !freshness) loadState(root); // throws the "no state" error
        return ok({ markdown: text, freshness: freshness as Freshness, capturedAt: state!.capture.capturedAt, confidence: state!.workspace.confidence });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_handoff_details",
    {
      title: "Get handoff details",
      description:
        "Layer 2 evidence, fetched on demand: diff snippets, the failing test output, or the last assistant note. " +
        `maxChars defaults to ${DETAILS_DEFAULT_CHARS} and is capped at ${DETAILS_MAX_CHARS}; \`truncated\` reports whether anything was cut.`,
      inputSchema: {
        section: z.enum(["diffs", "failing_test", "last_note", "all"]),
        file: z.string().min(1).optional().describe("Restrict diffs to one path (repo-relative or absolute)"),
        maxChars: z.number().int().positive().optional().describe(`Character budget (default ${DETAILS_DEFAULT_CHARS}, hard cap ${DETAILS_MAX_CHARS})`),
        cwd: cwdField,
      },
      outputSchema: {
        diffSnippets: z.array(diffSnippetSchema).optional(),
        failingTest: testFailureSchema.nullable().optional(),
        lastAssistantNote: taggedNoteSchema.nullable().optional(),
        truncated: z.boolean(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ section, file, maxChars, cwd }) => {
      try {
        const root = resolveStoreRoot(workDir(cwd));
        const state = loadState(root);
        return ok({ ...selectDetails(state.evidence, { section, file, maxChars, root }) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "checkpoint_state",
    {
      title: "Checkpoint state",
      description:
        "Record what you know that git cannot: the goal, status, next step, blocker (null clears it), approaches you rejected, " +
        "and a note. Supplied fields are stored as agent_recorded and survive later automatic captures; omitted fields are left alone. " +
        "Git facts are re-read from the repo. Text is redacted for secrets before it is written.",
      inputSchema: {
        goal: z.string().min(1).optional(),
        status: z.enum(["in_progress", "blocked", "rate_limited"]).optional(),
        nextStep: z.string().min(1).optional(),
        blocker: z.string().min(1).nullable().optional(),
        rejectedApproaches: z.array(z.string().min(1)).max(50).optional(),
        note: z.string().min(1).optional(),
        cwd: cwdField,
      },
      outputSchema: { ok: z.literal(true), captureSeq: z.number().int(), freshness: freshnessSchema },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ cwd, ...cp }) => {
      try {
        const dir = workDir(cwd);
        const state = await runCheckpoint(
          { cwd: dir, agent: agentFromClientName(server.server.getClientVersion()?.name) },
          cp,
        );
        return ok({ ok: true as const, captureSeq: state.capture.captureSeq, freshness: checkFreshness(dir, state.workspace) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "clear_handoff",
    {
      title: "Clear handoff",
      description: "Delete the stored handoff (state.json and HANDOFF.md). Requires confirm: true.",
      inputSchema: { confirm: z.literal(true), cwd: cwdField },
      outputSchema: { cleared: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ cwd }) => {
      try {
        return ok({ cleared: clearState(resolveStoreRoot(workDir(cwd))) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

/** Serve over stdio until the client disconnects. Resolves when the transport closes. */
export async function runMcpServer(opts: ServerOptions = {}): Promise<void> {
  const server = createServer(opts);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
  });
  process.stdin.once("end", () => void server.close().catch(() => undefined));
  await server.connect(transport);
  await closed;
}
