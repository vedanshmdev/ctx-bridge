<div align="center">

# ctx-handover

**Switch between Claude Code and Codex CLI without losing the thread.**

A zero-cloud CLI and stdio MCP server that compiles *deterministic* git, test and transcript evidence into a compact, provenance-tagged handoff, so the next agent (or the next session) picks up exactly where the last one stopped.

![Node](https://img.shields.io/badge/node-%E2%89%A520.19-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio-8A2BE2)
![Cloud](https://img.shields.io/badge/cloud-zero-success)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-2-informational)
![License](https://img.shields.io/badge/license-MIT-blue)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Commands](#commands) · [MCP tools](#mcp-tools) · [Safety](#safety-and-privacy) · [Development](#development)

</div>

---

## Why

Agent sessions end: a rate limit hits, you interrupt, you want a second opinion from a different model, or you simply start fresh tomorrow. The new session knows nothing, and you spend the first ten minutes re-explaining the goal, the half-finished edits and the test that was failing.

`ctx-handover` writes that context down for you, automatically, in a form an agent can trust:

- **Facts come from git and test output**, not from a model's recollection. Guesses are labelled as guesses.
- **The handoff is tiny** (about 1,500 characters), so it costs almost nothing to load. Bulky evidence stays on disk and is fetched on demand.
- **Nothing leaves your machine.** No server, no database, no network. State is two files in `.ctx/`.

## What a handoff looks like

This is real output from the built CLI, captured after a Claude Code turn that edited one file and left a test failing:

```text
# Handoff in_progress | main@2f0d0cf | 2026-12-14T18:07Z
Goal [inferred]: Add exponential backoff and retries to the S3 uploader, then make sure the tests pass.
Files [git] (1): M src/uploader.ts
Blocker [inferred]: Tests failing (npm test): # fail 1
Next [inferred]: Fix failing tests (npm test)
```

Every line carries where it came from: `[git]` verified against the repository, `[test]` observed test output, `[agent]` recorded by an agent through MCP, `[inferred]` derived from the transcript.

If the project changed after the checkpoint, the next session is warned before it trusts anything:

```text
DRIFTED: 1 file(s) changed since the checkpoint (src/uploader.ts). Goal and next step predate these edits.
# Handoff in_progress | main@2f0d0cf | ...
```

The full failing-test output and diff snippets (Layer 2) are not in that summary; an agent pulls them only when it needs them.

## Quick start

Requires **Node 20.19+** and **git** (folders that are not git repositories still work, in a reduced `partial` mode).

**From npm:**

```bash
npm install -g ctx-handover
ctx-handover init
```

Run `init` after a global install, not through `npx`: hooks store the absolute path of the CLI, and `npx` runs from a temporary cache that gets cleaned up (`init` refuses to run from one).

**From source:**

```bash
git clone https://github.com/vedanshmdev/ctx-handover.git
cd ctx-handover
npm install            # installs dependencies and builds dist/ (via the prepare script)
npm link               # optional: puts `ctx-handover` on your PATH
```

Then, from inside the project you want to use it in:

```bash
ctx-handover init        # or: node /path/to/ctx-handover/dist/cli/index.js init
```

That is all. Work as usual:

| Agent | Saves the handoff | Loads the handoff |
|---|---|---|
| **Claude Code** | automatically, through hooks (`Stop`, `StopFailure`, `Interrupt`, `PreCompact`) | automatically at `SessionStart`, plus the MCP tools |
| **Codex CLI** | through the `checkpoint_state` MCP tool, or `ctx-handover rescue --agent codex` | through the `get_handoff` MCP tool |

> **Keep the clone where it is.** The hooks and MCP entries point at the absolute path of `dist/cli/index.js`. Re-running `init` after moving it refreshes them in place.
>
> **First launch in Claude Code:** it asks you to approve the project's `ctx-handover` MCP server. That is Claude Code's normal check for servers declared in `.mcp.json`.

To register for every project instead of one, use `ctx-handover init --scope user` and run the `claude mcp add --scope user ...` command it prints. Undo everything at any time with `ctx-handover uninstall`.

## How it works

```mermaid
flowchart LR
    G["git<br/>status · diff · HEAD"] --> C
    T["session transcripts<br/>.jsonl"] --> C
    H["Claude Code hooks<br/>Stop · StopFailure · Interrupt · PreCompact"] --> C
    M["MCP checkpoint_state<br/>(Claude Code or Codex)"] --> C
    C{{"compile<br/>merge · redact"}} --> S[".ctx/state.json<br/>Layer 1 + Layer 2"]
    C --> D[".ctx/HANDOFF.md<br/>~1,500 chars"]
    S --> I["SessionStart inject<br/>→ Claude Code"]
    S --> P["MCP tools<br/>→ Claude Code / Codex"]
```

**Source of truth hierarchy.** Git is authoritative for the workspace: branch, `HEAD`, changed files, diffs. Session transcripts supply what git cannot: the original goal, which files the agent edited, and the last failing test. A folder that is not a git repository is explicitly marked `partial` rather than pretending to be verified.

**Two layers keep context cheap.**

| | Layer 1: summary | Layer 2: evidence |
|---|---|---|
| Lives in | `HANDOFF.md` and `state.json` | `state.json` |
| Contains | goal, status, changed files, blocker, rejected approaches, next step | diff snippets, full failing-test output, the last assistant note |
| Size | about 1,500 chars, hard-capped | up to a few KB per item |
| Delivered | injected into the session | fetched on demand with `get_handoff_details` |

**Provenance is never mixed.** A merge may only replace a value with one of equal or higher trust: `git_verified` and `test_output_observed` rank above `agent_recorded`, which ranks above `transcript_inferred`. An agent's own checkpoint therefore survives later automatic captures, and an inference never overwrites a verified fact.

**Freshness is checked on load.** The saved workspace identity (canonical path, branch, `HEAD`, and a content fingerprint of the changed files) is compared with the project as it is now:

| State | Meaning |
|---|---|
| `fresh` | nothing changed since the checkpoint |
| `drifted` | same branch and commit, but files were edited; the exact paths are listed |
| `diverged` | different folder, branch or commit, so the next step may no longer apply |
| `unknown` | not a git repository, so freshness cannot be verified |

## Commands

Global flags: `--cwd <path>`, `--json`, `--quiet`. State always lives at the repository root, even when you run a command from a subdirectory.

| Command | What it does |
|---|---|
| `init` | Register hooks, the MCP server and the git exclude. `--scope project\|user`, `--claude`, `--codex`, `--dry-run` |
| `uninstall` | Remove only ctx-handover's entries. `--purge --yes` also deletes `.ctx/`; `--dry-run` previews |
| `capture` | Compile and write the handoff now. `--from-hook` reads a hook payload on stdin and never fails |
| `inject` | Print the handoff for a `SessionStart` hook, with freshness warnings |
| `status` | Show freshness, age, branch and confidence. `--check` exits `2` unless the state is fresh |
| `inspect` | Print Layer 1, or Layer 2 with `--layer 2` (`--file <path>`, `--raw`) |
| `rescue` | Capture from an on-disk session when hooks never fired. `--list`, `--session <id>`, `--latest`, `--transcript <path>`, `--agent claude-code\|codex`, `--dry-run` |
| `clear` | Delete `state.json` and `HANDOFF.md` (`--yes` to skip the prompt) |
| `mcp` | Run the stdio MCP server |

`status --check` is scriptable: exit `0` means the handoff still matches the project.

## MCP tools

`ctx-handover mcp` speaks JSON-RPC over stdio and writes nothing else to stdout. Inputs are validated by schema, and every tool returns structured output.

| Tool | Purpose |
|---|---|
| `get_handoff` | The compact Layer 1 summary, with a `DRIFTED` / `DIVERGED` / `STALE` / `PARTIAL` warning when the workspace has moved on |
| `get_handoff_details` | Layer 2 on demand: `section` of `diffs`, `failing_test`, `last_note` or `all`, optionally one `file`, with a character budget |
| `checkpoint_state` | Record what git cannot know: goal, status, next step, blocker, rejected approaches, a note. Stored as `agent_recorded`; git facts are re-read |
| `clear_handoff` | Delete the saved state. Requires `confirm: true` |

## Safety and privacy

- **Local only.** No network calls, no database, no daemon. Runtime dependencies are `commander` and `@modelcontextprotocol/sdk`, nothing else.
- **Secrets are redacted before anything touches disk.** Known token shapes (cloud keys, GitHub and Slack tokens, JWTs, PEM blocks, credentials in URLs), `password=` style assignments, and a Shannon-entropy fallback. Redaction runs before truncation, so a cut can never leave half a secret behind. Diffs of sensitive files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`) are never captured at all.
- **Writes are atomic and lock-protected.** State is written to a temp file and renamed into place under a lock file, with retries for Windows file-locking. A corrupt `state.json` is quarantined, not trusted.
- **Hooks never get in the way.** Capture hooks are silent, always exit `0`, and stop after an 8-second deadline. Problems go to `.ctx/capture.log`.
- **Config edits are idempotent and reversible.** `init` merges into `.claude/settings.json`, `.mcp.json` and `~/.codex/config.toml` without disturbing anything else, and `uninstall` removes only its own entries. A pre-existing file in standard JSON formatting comes back byte-for-byte; a non-standard layout is normalised once, with a `.ctx-handover.bak` backup beside it.
- **`.ctx/` stays out of your commits** through `.git/info/exclude` (local, never committed).

### What `init` touches

| File | Change |
|---|---|
| `.claude/settings.json` (or `~/.claude/settings.json` with `--scope user`) | Hook entries for `Stop`, `StopFailure`, `Interrupt`, `PreCompact`, `SessionStart` |
| `.mcp.json` | A `ctx-handover` server entry, project scope |
| `~/.codex/config.toml` | A fenced `[mcp_servers.ctx-handover]` block (skipped if Codex is not installed, unless you pass `--codex`) |
| `.git/info/exclude` | A fenced `.ctx/` entry |

The paths written are absolute and machine-specific. If your team commits `.claude/settings.json` or `.mcp.json`, prefer `--scope user`.

## Project layout

```text
src/
├── cli/        commander CLI: capture, inject, status, inspect, clear, rescue, mcp, init, uninstall
├── mcp/        stdio MCP server and its four tools
├── core/       schema · redactor · render · store · git · workspace
│               transcript (Claude) · codex (rollouts) · compile · sessions · hook · inject
└── config/     idempotent edits for Claude settings, .mcp.json, Codex TOML and git exclude
tests/          node:test suites, including an end-to-end scenario against the built CLI
```

## Development

```bash
npm install        # also builds
npm run typecheck  # strict TypeScript
npm test           # builds, then runs every suite with node:test
```

The suite covers each module, plus tests that spawn the built CLI as a separate process, drive it as Claude Code would (real hook commands over stdin), and speak to it over a real stdio MCP connection. `SPEC.md` is the implementation contract and `CLAUDE.md` holds the hard constraints.

## Status and limitations

Honest notes, so nothing surprises you:

- **The Codex adapter is experimental.** The rollout parser was written from published schema descriptions and has been exercised against fixtures, not yet against a broad range of real Codex sessions. It is deliberately tolerant and never throws; please report rollouts it misreads.
- **Codex has no hook integration here.** Codex sessions are saved through `checkpoint_state` or `rescue --agent codex`, not automatically.
- **Compressed Codex rollouts (`.jsonl.zst`) are not supported** on Node 20.
- **Developed and tested on Windows 11 with Node 20.** Path and file handling are written to be cross-platform.

## License

MIT. See [LICENSE](LICENSE).
