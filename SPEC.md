# ctx-handover SPEC

Zero-cloud local CLI + stdio MCP server that compiles deterministic git, test, and transcript evidence into a two-layer handoff snapshot (`.ctx/state.json` + `.ctx/HANDOFF.md`) for switching between Claude Code and Codex CLI and across fresh sessions.

This document is the implementation contract. `CLAUDE.md` holds the hard constraints; this file holds the concrete shapes. If they conflict, `CLAUDE.md` wins.

## 0. Toolchain

- Node 20.19 or newer (developed and tested on Node 20.19.6), ESM (`"type": "module"`), TypeScript `^5.7.0`, `@types/node` `^22.0.0` (type definitions only).
- `dependencies`: only `commander` and `@modelcontextprotocol/sdk`. Dev dependencies (e.g. `tsx` for running tests) are allowed.
- Phase 1 also: add `tsconfig.json` (strict), add `tsx` to `devDependencies`, remove the stale `main` field, add a shebang to `src/cli/index.ts`, and make the test run shell-portable. Node 20 does not expand globs in `--test`, so `scripts/run-tests.mjs` builds the project, collects `tests/**/*.test.ts` itself and runs them with `node --import tsx --test` (a plain glob works on Node 21+).

## 1. Schema (`src/core/schema.ts`)

```ts
export const SCHEMA_VERSION = "1" as const;

export type Source =
  | "git_verified" | "test_output_observed" | "agent_recorded" | "transcript_inferred";

export interface Tagged<T> { value: T; source: Source; }

// ---- Workspace Identity ----
export interface WorkspaceIdentity {
  canonicalRepoPath: string;          // realpath; win32: lowercase drive letter, forward slashes
  isGitRepo: boolean;
  branch: string | null;              // null if detached or non-git
  baseCommitSha: string | null;       // HEAD SHA; null if non-git or unborn branch
  workspaceFingerprint: string;       // sha256 hex, see 5.2
  confidence: "verified" | "partial"; // partial iff !isGitRepo or git failed
}

// ---- Capture Metadata ----
export type TriggerEvent =
  | "Stop" | "StopFailure" | "Interrupt" | "PreCompact" | "SessionStart"
  | "manual" | "rescue" | "mcp_checkpoint";

export interface CaptureMetadata {
  schemaVersion: typeof SCHEMA_VERSION;
  sourceAgent: "claude-code" | "codex";
  sourceSessionId: string | null;
  triggerEvent: TriggerEvent;
  capturedAt: string;                 // ISO-8601 UTC
  captureSeq: number;                 // monotonic; merge ordering (see 5.4)
}

// ---- Layer 1: quick summary (rendered to HANDOFF.md, <= 1500 chars) ----
export type HandoffStatus = "in_progress" | "blocked" | "rate_limited";

export interface TaggedFileChange {
  path: string;                       // repo-relative, forward slashes
  change: "added" | "modified" | "deleted" | "renamed" | "untracked";
  staged: boolean;
  source: Source;                     // git_verified in git repos; transcript_inferred otherwise
}

export interface Layer1Summary {
  goal: Tagged<string>;
  status: HandoffStatus;
  modifiedFiles: TaggedFileChange[];      // render caps the list; full list stays here
  activeBlocker: Tagged<string> | null;
  rejectedApproaches: Tagged<string>[];
  nextStep: Tagged<string>;
}

// ---- Layer 2: on-demand evidence (only via get_handoff_details) ----
export interface DiffSnippet {
  path: string;
  staged: boolean;
  patch: string;                      // redacted, truncated to 4 KB per file
  truncated: boolean;
  source: "git_verified";
}

export interface TestFailure {
  command: string | null;
  output: string;                     // redacted, last 6 KB
  source: "test_output_observed";
}

export interface Layer2Evidence {
  diffSnippets: DiffSnippet[];        // max 10 files, 24 KB total
  failingTest: TestFailure | null;
  lastAssistantNote: Tagged<string> | null;   // redacted, 2 KB; from hook last_assistant_message
}

export interface HandoffState {
  workspace: WorkspaceIdentity;
  capture: CaptureMetadata;
  summary: Layer1Summary;
  evidence: Layer2Evidence;
}

export type Freshness =
  | { kind: "fresh" }
  | { kind: "drifted"; changedPaths: string[] }                // same HEAD and branch, files changed
  | { kind: "diverged"; reason: "head" | "branch" | "path" }   // HEAD, branch or repo path differs
  | { kind: "unknown" };                                       // partial confidence
```

Deviations from the original diagram, all approved: `capture.captureSeq` added; `rejectedApproaches` is `Tagged<string>[]` rather than `string[]`; `lastAssistantNote` is `Tagged<string> | null` rather than `string`. Reason: every extracted fact must carry a source tag, and merge ordering must not depend on clock skew.

### Provenance rules
- `goal`: `transcript_inferred` (first user message); `agent_recorded` once `checkpoint_state` sets it.
- File list and `baseCommitSha`: `git_verified` (non-git: `transcript_inferred`).
- Failing test: `test_output_observed`.
- `nextStep`, `activeBlocker`, `rejectedApproaches`: `agent_recorded` if set via MCP, otherwise `transcript_inferred`.
- Trust order, high to low: `git_verified` / `test_output_observed` (each authoritative for its own fields) > `agent_recorded` > `transcript_inferred`. A merge may replace a value only with one of equal or higher trust. Never promote a source.

## 2. CLI (`ctx-handover`, commander)

Global flags: `--cwd <path>` (default `process.cwd()`), `--json`, `--quiet`.
Exit codes: `0` ok, `1` error, `2` stale or nothing to resume (only from `status --check`).

| Command | Flags | Behavior |
|---|---|---|
| `init` | `--scope <project\|user>` (default `project`), `--claude`, `--codex` (both if neither given), `--dry-run` | Merge hooks into `.claude/settings.json`, add the MCP block to `~/.codex/config.toml`, add `.ctx/` to `.git/info/exclude`. Idempotent. |
| `uninstall` | `--purge` (also delete `.ctx/`), `--dry-run` | Remove only ctx-handover entries. |
| `capture` | `--event <name>` (optional), `--from-hook`, `--agent <claude-code\|codex>`, `--transcript <path>`, `--session-id <id>`, `--last-message <text>` | Compile and write state. With `--from-hook`, read JSON from stdin. If `--event` is not passed, infer the event from `hook_event_name` in the stdin JSON, so hook configuration is just `ctx-handover capture --from-hook`. An explicit `--event` overrides stdin. If neither is available, the event falls back to `manual` and a warning goes to `.ctx/capture.log`. With `--from-hook` it never blocks: always exit 0, no stdout, errors go to `.ctx/capture.log`. |
| `inject` | `--format <hook\|markdown>` (default `hook`), `--max-chars <n>` (default 1500) | SessionStart: print Layer 1 plus a freshness warning to stdout. Print nothing if there is no state. Never mutates state. |
| `status` | `--check` | Print freshness, age, branch, confidence. With `--check`, exit 2 unless fresh. |
| `inspect` | `--layer <1\|2>`, `--file <path>`, `--raw` | Print Layer 1 (default) or Layer 2 evidence. `--raw` prints `state.json`. |
| `clear` | `--yes` | Delete `state.json` and `HANDOFF.md`. Prompt unless `--yes`. |
| `rescue` | `--list`, `--session <id>`, `--latest`, `--transcript <path>`, `--agent <claude-code\|codex>`, `--dry-run` | Manual capture from an on-disk session `.jsonl` when hooks never fired (crash, rate limit). Event is `rescue`. |
| `mcp` | none | Run the stdio MCP server (section 3). |

## 3. MCP server (stdio, `ctx-handover mcp`)

All tools accept an optional `cwd` (default: server cwd). Input schemas use the zod support in the SDK.

```ts
get_handoff(input: { cwd?: string }): {
  markdown: string;                   // Layer 1 only, <= 1500 chars; freshness warning prepended if not fresh
  freshness: Freshness;
  capturedAt: string;
  confidence: "verified" | "partial";
}

get_handoff_details(input: {
  section: "diffs" | "failing_test" | "last_note" | "all";
  file?: string;                      // restrict diffs to one path
  maxChars?: number;                  // default 8000, hard cap 24000
  cwd?: string;
}): {
  diffSnippets?: DiffSnippet[];
  failingTest?: TestFailure | null;
  lastAssistantNote?: Tagged<string> | null;
  truncated: boolean;
}

checkpoint_state(input: {
  goal?: string;
  status?: HandoffStatus;
  nextStep?: string;
  blocker?: string | null;
  rejectedApproaches?: string[];
  note?: string;
  cwd?: string;
}): { ok: true; captureSeq: number; freshness: Freshness }
// Re-reads git, merges the supplied fields as agent_recorded, redacts, writes atomically.

clear_handoff(input: { confirm: true; cwd?: string }): { cleared: boolean }
// `confirm` is a literal-true schema field, so the call is rejected without it.
```

Errors return `isError: true` with a plain-text reason. Never write anything to stdout except JSON-RPC.

## 4. Hook handling

`init` registers `ctx-handover capture --from-hook` for each event (no `--event`; the event comes from `hook_event_name` in stdin), and `ctx-handover inject` for SessionStart. Every hook receives JSON on stdin including `session_id`, `transcript_path`, `cwd`, `hook_event_name`.

| Event | Behavior |
|---|---|
| **Stop** | Use `last_assistant_message` (redacted) as `lastAssistantNote`, so the on-disk transcript does not need to be flushed. Stream-parse `transcript_path` for goal, Edit/Write history and test output. If `stop_hook_active` is true, skip the work. Silent, exit 0. |
| **StopFailure** | Same as Stop, with `status = "rate_limited"` if the payload error indicates rate limiting, otherwise `"blocked"`. Silent. |
| **Interrupt** | Same as Stop, `status = "in_progress"`. |
| **PreCompact** | Capture before context is lost. Prefer stdin data, because the transcript is mid-rewrite. Cap tail parsing. Silent. |
| **SessionStart** | Run `inject`. Stdout becomes agent context. Read `source` (`startup`, `resume`, `clear`, `compact`). Skip on `clear`. Prepend `STALE:`, `DRIFTED:` or `DIVERGED:` warnings from `Freshness`. |

**Open item, resolve before Phase 6:** `Interrupt` and `StopFailure` may not exist as Claude Code hook events under those names, and the exact payload fields (`last_assistant_message`, error type) must be checked against the current hooks documentation. If `Interrupt` is not real, fold it into `Stop` and detect status heuristically. Codex has no equivalent hooks (only a `notify` setting), so Codex integration is MCP plus `rescue`, with a Codex rollout-JSONL adapter; its transcript format must also be verified in Phase 8.

Rules for every capture hook: silent on stdout, always exit 0, never throw, honor `stop_hook_active`, and finish within the hook time limit (see 5.6).

## 5. Edge cases

### 5.1 Non-git fallback
`isGitRepo = false`, `confidence = "partial"`, `baseCommitSha = null`, `branch = null`. `modifiedFiles` come from Edit/Write tool calls in the transcript with `source: transcript_inferred`. `diffSnippets` is empty. `inject` and `get_handoff` prefix output with `PARTIAL (no git):`. A git failure or timeout (5 s per command) also yields partial. Never throw.

### 5.2 Workspace fingerprint and staleness
```
fingerprint = sha256( canonicalRepoPath \0 branch \0 HEAD \0
                      sorted[ statusCode \0 path \0 sha256(file bytes) ] )
```
- Dirty-file inputs come from `git status --porcelain=v1 -z` (correct quoting, rename handling). Exclude `.ctx/`. Files over 1 MB hash their size and mtime instead of contents.
- Non-git fingerprint: `canonicalRepoPath` plus content hashes of the files named in the transcript's Edit/Write history.
- `Freshness`: repo path or branch differs, `diverged`. HEAD differs, `diverged(head)`. Same HEAD and branch but fingerprint differs, `drifted` with the changed paths. Partial confidence, `unknown`. Staleness warnings are advisory and never block resume; the warning states that `goal` and `nextStep` predate the listed edits.

### 5.3 Secret redaction (`src/core/redactor.ts`)
`redact(text): { text: string; count: number }` is a pure function applied to every string before it touches disk: diffs, last assistant message, test output, goal, and all agent-supplied text.
- Token shapes: `sk-…`, `ghp_` / `gho_` / `ghs_` / `github_pat_`, `AKIA[0-9A-Z]{16}`, `xox[baprs]-`, JWTs (`eyJ…`.`…`.`…`), `-----BEGIN … PRIVATE KEY-----` blocks, `Bearer <token>`, URL credentials (`://user:pass@`).
- Key-value assignments: `(api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*\S+` keeps the key and replaces the value with `[REDACTED]`.
- High-entropy fallback: 32+ character base64 or hex strings with Shannon entropy >= 4.0 in a value position.
- Sensitive files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`): the path is listed but the diff body is never captured.
- Order: redact first, then truncate, so truncation cannot split a secret into an unmatched fragment. Re-run `redact` over the rendered `HANDOFF.md` as a final guard.
- Limit: heuristics will miss custom secret formats; this is documented, not hidden.

### 5.4 Atomic writes, locking, merge
- Acquire `.ctx/.lock` with `fs.openSync(path, "wx")`, writing pid and timestamp; treat the lock as stale after 10 s. Then write `.ctx/state.json.tmp`, `fsyncSync`, `fs.renameSync` to `.ctx/state.json`, release the lock. Never write directly to `state.json`. Then write `HANDOFF.md` the same way, with the state hash in a footer so a mismatch is detectable. `state.json` is authoritative; `HANDOFF.md` is derived and is regenerated by `status` and `inspect` if the hash mismatches.
- The lock exists because `CLAUDE.md` fixes the tmp name, and two concurrent writers (for example Stop and PreCompact, or two sessions in one worktree) would otherwise interleave into the same tmp file.
- On win32, `renameSync` can throw `EPERM` or `EBUSY` while an antivirus scanner or indexer holds the target. Retry up to 5 times with 20 to 100 ms backoff.
- Merge on capture: read existing state. For the same `sourceSessionId` and unchanged HEAD, keep existing `agent_recorded` fields (`goal`, `nextStep`, `activeBlocker`, `rejectedApproaches`) unless the new value is also `agent_recorded` with a higher `captureSeq`. Git-derived fields are always overwritten from fresh git.
- Corrupt or unparseable `state.json`: rename to `state.json.corrupt-<timestamp>` and start fresh. Never crash a hook.

### 5.5 Idempotent config merging
- `.claude/settings.json`: parse JSON (tolerate a missing file). For each event, append a hook entry only if no existing entry's command starts with `ctx-handover capture` (or `ctx-handover inject`). Preserve other hooks, key order and unknown fields. Write atomically. If the JSON is invalid, abort without modifying it and report why.
- `~/.codex/config.toml`: no TOML dependency is allowed, so manage only a fenced block, `# >>> ctx-handover >>>` to `# <<< ctx-handover <<<`, by text replacement. If an unfenced `[mcp_servers.ctx-handover]` already exists, leave it alone and warn.
- `uninstall` removes only ctx-handover entries and the fenced block. Running `init` twice, then `uninstall` twice, must leave files byte-identical to their pre-`init` state.
- Hook command path: use a stable absolute form (`node <abs path>/dist/cli/index.js`) because a `.cmd` shim is not reliable under hook shells on Windows. Final choice is made in Phase 8.

### 5.6 Hook performance and safety
- Per git command timeout 5 s; per-file and total byte caps (section 1); tail-window parsing for very large transcripts; stream-parse `.jsonl` and ignore malformed trailing lines.
- `git status` is called with `-z`; Windows concerns handled explicitly: realpath normalization, case-insensitive paths, 8.3 short names, CRLF in diffs.
- `rescue --latest` filters sessions by recorded `cwd` against the canonical repo path, and prints a confirmation list unless `--session` is given.

### 5.7 Layer 1 budget
Render provenance as compact markers (`[git]`, `[test]`, `[agent]`, `[inferred]`). If over 1500 chars, truncate in this order: drop `rejectedApproaches`, show only the first 8 files plus `+N more`, then shorten `goal`. Never drop `activeBlocker` or `nextStep`.

## 6. Build order (8 vertical phases)

Every phase ends with `npm run typecheck` and `npm test` passing with zero errors, and no module depends on a later phase.

1. **Scaffold, schema, redactor.** `tsconfig.json`, `package.json` fixes (section 0), `src/core/schema.ts`, `src/core/redactor.ts`. Tests: every redaction rule, and redact-before-truncate.
2. **Store and renderer.** `src/core/store.ts` (lock, tmp, rename retry, corrupt recovery), `src/core/render.ts` (Layer 1 to `HANDOFF.md`, enforced budget). Tests: atomicity, concurrent writers, corrupt file, budget.
3. **Git extractor, identity, staleness.** `src/core/git.ts` (execFile, timeout, `-z`), `src/core/workspace.ts` (canonical path, fingerprint, `Freshness`). Tests use temp git repos: clean, dirty, staged, renamed, detached, unborn, non-git.
4. **Transcript parser.** `src/core/transcript.ts`: readline stream, ignores malformed trailing lines. Extracts goal, Edit/Write paths, failing test output. Fixture-driven tests, including a truncated last line and sidechain entries.
5. **Compiler and core CLI.** `src/core/compile.ts` (provenance tagging, merge rules), `src/cli/index.ts` with `capture`, `status`, `inspect`, `clear`, `rescue`. Tests: merge precedence, partial mode, rescue listing.
6. **Hooks and inject.** Stdin handling per event, event inference from `hook_event_name`, status mapping, silent-failure guarantee, `stop_hook_active`, `inject`. Resolve the open hook-name item first. Tests spawn the built CLI with fixture payloads.
7. **MCP server.** `src/mcp/server.ts` with the four tools over stdio. Tests with an SDK client: budget, `maxChars` cap, `confirm` literal, `checkpoint_state` merge.
8. **Config install, Codex adapter, e2e.** `src/config/claude.ts`, `src/config/codex.ts`, `init`, `uninstall`, Codex rollout-JSONL adapter for `rescue --agent codex`. End-to-end test: capture in a temp repo, simulate a Claude to Codex handoff, detect drift.

## 7. Known risks and mitigations

| # | Risk | Mitigation |
|---|---|---|
| 1 | Fixed `state.json.tmp` name with concurrent writers can produce a torn file | `.ctx/.lock` (5.4) |
| 2 | `.ctx/` appears in `git status`, so every capture makes the workspace look dirty | Exclude `.ctx/` from the fingerprint; `init` adds it to `.git/info/exclude`, not `.gitignore` |
| 3 | A Stop hook after `checkpoint_state` overwrites agent-recorded fields with weaker guesses | Field-level trust merge (5.4) |
| 4 | Windows rename failures, path casing, CRLF, quoting | Retry loop, realpath normalization, `-z` (5.4, 5.6) |
| 5 | Hook killed mid-write by timeout | Timeouts, byte caps, atomic path only (5.6) |
| 6 | `state.json` and `HANDOFF.md` disagree after a crash between renames | State authoritative, hash footer, regenerate (5.4) |
| 7 | Stop fires before the transcript is flushed; PreCompact rewrites it | Prefer stdin fields; cap tail parsing (4) |
| 8 | Stop hook output re-triggers the agent | Silent, exit 0, honor `stop_hook_active` (4) |
| 9 | Redaction misses a secret and it persists on disk | Skip sensitive-file diffs, redact before truncating, re-redact the render (5.3) |
| 10 | Resume uses a stale `nextStep` after manual edits | Advisory warning with drifted paths (5.2) |
| 11 | `rescue --latest` picks another project's session | Filter by `cwd`, confirm (5.6) |
| 12 | Unverified hook names, payload fields, Codex transcript format | Verify against current docs before Phases 6 and 8 (4) |
| 13 | Provenance markers consume the 1500-char budget | Compact markers and fixed truncation order (5.7) |

## 8. Architecture trade-offs

- **Lock file vs. unique tmp names.** Unique tmp names avoid a lock but violate the literal `state.json.tmp` rule in `CLAUDE.md`. A lock keeps the rule at the cost of one transient file.
- **Fenced TOML block vs. a TOML parser.** A parser would break the dependency limit. Text fencing is safe for our own block, and we never touch content outside it.
- **`captureSeq` vs. timestamps for merge order.** A counter is immune to clock skew across agents and machines.
- **Planned files** (each added in the phase above): `src/core/{schema,redactor,store,render,git,workspace,transcript,compile}.ts`, `src/cli/index.ts`, `src/mcp/server.ts`, `src/config/{claude,codex}.ts`, `tests/**`.

## 9. End-to-end verification

Temp git repo, `capture`, modify a tracked file, `status --check` exits 2, `inject` shows `DRIFTED`, then `uninstall` leaves any pre-existing `.claude/settings.json` and `config.toml` content byte-identical.
