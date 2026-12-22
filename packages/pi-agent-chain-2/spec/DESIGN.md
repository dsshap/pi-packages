# pi-agent-chain-2 — Design

## Package

- Directory `packages/pi-agent-chain-2`, npm name `@dsshap/pi-agent-chain-2`, ESM.
- Targets the current Pi extension API only (`pi` 1.10.0+): no backward-compatibility shims or feature detection for older versions.
- Entry `extensions/index.ts`, plus pure/testable modules `src/chain-config.ts` and `src/spawn-args.ts`.
- Bundled `agents/` with all 8 existing agent `.md` files (planner, builder, code-reviewer, plan-reviewer, scout, documenter, red-team, bowser) and `agents/agent-chain.yaml` containing a single default chain `plan-build-review` (planner → builder → code-reviewer) with explicit name/description.
- Runtime dependency: `js-yaml`. Peer deps: `@earendil-works/pi-coding-agent` `^1.10.0`, `@earendil-works/pi-tui` `^1.10.0`. `typebox` is host-provided (not a dependency).
- Do NOT depend on `@dsshap/pi-subagent-flags` (dropped).
- Old `packages/pi-agent-chain` stays untouched. Root README gets a table row. Root `package.json` `pi.extensions` is NOT changed (do not swap or add v2 there).

## Configuration: one YAML file = one chain (strict validation)

Flat root schema:

```yaml
name: plan-build-review          # optional, defaults to file basename
description: "Plan, implement, and review"
orchestrator: planner            # optional agent name-or-path; its .md body is appended to the system prompt
extensions:                      # optional; inherited by every step (step extensions are appended)
  - npm:@langchain/langsmith-pi-extension

steps:
  - agent: planner               # required: bare name = bundled agent, path = project .md (relative to this YAML)
    prompt: "Plan: $INPUT"       # required; $INPUT / $ORIGINAL interpolate
    system-prompt: append        # optional: append|replace (default append)
    model: anthropic/claude-opus-4-7  # optional; */* = inherit; else inherits orchestrator model; else omit --model
    reasoning: high              # optional: off|minimal|low|medium|high|xhigh|max; else inherit ctx.thinkingLevel
    tools: read,grep,find,ls     # optional allowlist → --tools
    exclude-tools: bash,write    # optional denylist → --exclude-tools
    no-builtin-tools: true       # optional → --no-builtin-tools
    extensions: [npm:foo, ./ext] # optional → --extension (comma-string or list)
    prompt-templates: ./prompts  # optional → --prompt-template (comma-string or list)
    flags: "--o-tag research"    # optional extra CLI args, shell-split string or list
```

Rules:

- Strict validation: unknown root/step keys, invalid enum values, missing `agent`/`prompt`, empty/missing `steps`, missing local agent/extension/prompt-template paths → hard load error.
- `extensions` and `prompt-templates`: comma-separated string or YAML list. Values starting with `npm:`, `git:`, `builtin:` (extensions only), or absolute paths pass through verbatim. Anything else resolves relative to the YAML file's directory and must exist, else load error. No bare-name probing, no walk-up, no cwd fallback.
- Chain-level `extensions` is the one inherited field: every step receives chain extensions followed by its own step extensions (order preserved, duplicates removed). All other step config remains per-step only. Intended for cross-cutting extensions such as `npm:@langchain/langsmith-pi-extension`.
- `flags`: shell-like string (with basic quote/escape handling) or YAML list; passed verbatim to the subagent.
- Agent `.md` files: slim frontmatter with only `name` and `description`; body is the system prompt. Any other frontmatter key is warn-and-ignore. All spawn config lives in the YAML step.
- Agent resolution: bare name (no path) → extension bundled `agents/<name>.md`; a path (relative to the YAML file directory, or absolute) → project-specific `.md` file. Failure to find/load (including invalid frontmatter/missing name/body) → hard load error.
- Config discovery: (1) `--agent-chain <path>` flag (resolved against cwd), (2) project `join(cwd, CONFIG_DIR_NAME, "agents", "agent-chain.yaml")` (use Pi's `CONFIG_DIR_NAME`, not a hardcoded `.pi`), (3) bundled `agents/agent-chain.yaml`. Project/flag YAML fully replaces bundled (no merging). Missing flag path or parse error → load error. The project-local YAML is honored only when `ctx.isProjectTrusted()` is true; if untrusted, warn and fall back to the bundled/flag config (the CLI flag is user-supplied and always honored).

## Runtime behavior

- Only `run_chain` tool is registered. No `/chain`, `/chain-list`, or `/chain-send` commands.
- Tool best practices: `promptSnippet`, `promptGuidelines` (each naming `run_chain`), TypeBox parameters, `executionMode: "sequential"`, `renderCall`/`renderResult`. Tool takes `task: string` and returns chain output with status/elapsed details. Delegation/verification rules live in `promptGuidelines`; per-step failure/abort results return `isError: true` (with content + details preserved). `details` has one consistent type across partial and final results.
- Stateless subagents: each step spawns the current Pi runtime with `--mode json -p --no-session --session-id <parent-session-id> ...`; no session files, no session-dir/namespace logic, no `-c` resume, no context growth across retries. Passing the parent session id explicitly (allowed with `--no-session`) keeps LangSmith `thread_id` grouping consistent with the orchestrator.
- Spawn invocation/argv: resolve the `pi` invocation using the current-runtime pattern (reuse `process.execPath` + `process.argv[1]` when it is a real script, handle Bun virtual entry, else fall back to `pi`), spawn with `cwd: ctx.cwd`, `shell: false`, inherited env. Argv: `--mode json -p --no-session [--session-id <parent-session-id>] --no-extensions --no-prompt-templates --no-skills --no-mcp`, plus `--system-prompt <path>` when step `system-prompt: replace` or `--append-system-prompt <path>` when `append` (default), plus optional `--model`, `--thinking`, `--tools`, `--exclude-tools`, `--no-builtin-tools`, repeated `--extension` (chain extensions then step extensions) / `--prompt-template`, then step `flags` verbatim, then `--`, then resolved prompt with `$INPUT`/`$ORIGINAL` interpolation. Agent system prompt body is written to a per-spawn temp file (mode 0600) and cleaned up in `finally` (matches current Pi examples; CLI accepts text or path).
- Subprocess output parsing: strict JSONL over stdout by buffering UTF-8 and splitting on LF only (strip optional trailing CR; do not use `node:readline`, which splits on Unicode line separators). Use Pi's exported `JsonAgentSessionEvent` type. Authoritative output/usage come from `message_end` assistant messages (content text blocks, `usage`, `provider`, `model`, `stopReason`, `errorMessage`); live progress comes from `message_update` (`text_delta`/`text_end`) and `tool_execution_start`.
- Usage accounting: after each step, call `pi.appendUsage({ kind: "subagent", provider, model, usage, note })` with the step's aggregated usage so the footer, session stats, and per-model breakdown include subagent usage (current Pi best practice for subagents in their own sessions).
- Subprocesses inherit the environment, so LangSmith tracing env vars (`TRACE_TO_LANGSMITH`, `LANGSMITH_PI_API_KEY`, etc.) flow through. Tool `details` includes per-step metadata (agent, model, status, elapsed, output summary/usage) so the parent's `run_chain` trace already shows the chain breakdown even when child extensions are not loaded.
- Model resolution: step `model` (unless `*/*`) → orchestrator `ctx.model.provider/ctx.model.id` → omit `--model`.
- Reasoning resolution: step `reasoning` → orchestrator `ctx.thinkingLevel` → omit `--thinking`.
- Compact widget: one line per step with status bullet, agent name, elapsed (+ header with chain name/total elapsed). Status updates via `ctx.ui.setStatus`. Widget component is mounted only when `ctx.mode === "tui"` (component factories are ignored in RPC and no-ops in print/json); it returns a component with cached lines by width, `render(width)`, `invalidate()`, optional `dispose()`, calls `invalidate()` + `tui.requestRender()` after state changes, uses `visibleWidth`/`truncateToWidth`, and returns a fresh lines array when content changes. 1 Hz tick only while a chain is running; stopped on completion/shutdown; widget/status cleared on shutdown.
- Child supervision: terminate in-flight children on abort signal and on `session_shutdown` (SIGTERM → grace → SIGKILL). No background resources started in the extension factory (and `pi.getFlag()` is not read there — in the factory it only returns the default). Config loads in `session_start` and lazily before `run_chain`.
- System prompt injection (`before_agent_start`): do **not** return a replacement `systemPrompt` (current Pi replaces the whole prompt and loses prompt cache). Instead mutate `event.systemPromptOptions`: set `sections["agent-chain"]` to the dynamic slim chain block (name/description, flow, numbered steps with agent descriptions, plus the configured `orchestrator` agent body). Static delegation/verification guidance lives in the tool's `promptGuidelines` (each bullet names `run_chain`). The block instructs the orchestrator to:
  - prefer `run_chain` for file-changing work unless the user explicitly permits the agent to do the work directly;
  - verify the chain's output for correctness before continuing, and if inadequate, send corrective feedback back through `run_chain` and repeat until the desired outcome is achieved.
- Error handling: config load failure → store error, notify user with `ctx.ui.notify(..., "error")`, and make `run_chain` throw the clear error. Step failure (non-zero exit / spawn error / abort) → stop chain at failing step and return failing step name + output with `isError: true`; no automatic retry inside the extension.
- Drop the old hardcoded long delegation policy and full agent catalog.

## Testing

- Vitest unit tests only, under `packages/pi-agent-chain-2/__tests__/`. No E2E validator scripts.
- Cover:
  - YAML parsing, strict validation errors, defaults
  - agent resolution (bare name → bundled, path → project, missing → error)
  - extensions/prompt-templates path resolution rules and `flags` splitting
  - spawn argv construction for all optional flags, append vs replace, model/reasoning fallbacks
  - child supervisor behavior (natural exit, abort, shutdown, SIGTERM→SIGKILL, idempotency)
