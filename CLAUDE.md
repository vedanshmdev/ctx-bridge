# ctx-handover

Zero-cloud local CLI + stdio MCP server that compiles deterministic git, test, and transcript evidence into a two-layer handoff snapshot (`.ctx/state.json` + `.ctx/HANDOFF.md`) for switching between Claude Code and Codex CLI (and across fresh sessions).

## Commands
- `npm run build` — Compile TypeScript to `dist/`
- `npm run typecheck` — Run strict type checking
- `npm test` — Run all unit tests via `node:test`

## Architecture & Hard Constraints
- **Zero external infrastructure:** No Postgres, SQLite, Redis, or HTTP servers. Persist only to local `.ctx/state.json` and `.ctx/HANDOFF.md`, and use `stdio` for MCP.
- **Minimal dependencies:** Only `commander` and `@modelcontextprotocol/sdk` are allowed in `dependencies`. Use Node built-ins (`node:fs`, `node:path`, `node:child_process`, `node:crypto`, `node:readline`, `node:test`).
- **Source of truth hierarchy:** Git (`git status --porcelain=v1`, `git diff`, `git diff --cached`, `HEAD` SHA) is authoritative for workspace state; session `.jsonl` transcripts provide historical goal, `Edit`/`Write` history, and failing test output. Non-git folders must explicitly set `workspace.confidence = "partial"`.
- **Hook & transcript safety:** Prefer hook `stdin` payload fields (`last_assistant_message`, `transcript_path`, `cwd`) over assuming the transcript on disk is already flushed; stream-parse `.jsonl` files and ignore malformed trailing lines.
- **Two-layer context budget:** Layer 1 (`summary` / `HANDOFF.md`) stays compact (~1,200–1,500 chars max). Full diff snippets and stack traces stay in Layer 2 (`evidence`), fetched on demand via MCP `get_handoff_details`.
- **Provenance required:** Every extracted fact must carry an explicit `source` tag (`git_verified`, `test_output_observed`, `agent_recorded`, or `transcript_inferred`). Never mix guesses with verified facts.

## Safety & Concurrency Rules
- **Workspace identity & staleness:** Key state by canonical repo/worktree path, branch, and commit SHA; detect manual post-checkpoint file modifications before resuming.
- **Atomic writes only:** Write to `.ctx/state.json.tmp` and `fs.renameSync()` into `.ctx/state.json`. Never write directly to `state.json`.
- **Secret redaction:** Pass all diff snippets, assistant messages, and error logs through `src/core/redactor.ts` before writing to disk.
- **Idempotent config edits:** `init` and `uninstall` must safely merge or remove only `ctx-handover` entries in `.claude/settings.json` and `~/.codex/config.toml` without clobbering existing user settings.

## Workflow & Verification
- Read `SPEC.md` before implementing any module.
- Never edit code while in Plan Mode.
- Always explain architectural trade-offs before adding a new file or changing a schema field.
- A task is incomplete until `npm run typecheck` and `npm test` both pass with zero errors.