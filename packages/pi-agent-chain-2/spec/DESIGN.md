# pi-agent-chain-2 — Design

## Package

- Directory `packages/pi-agent-chain-2`, npm name `@dsshap/pi-agent-chain-2`, ESM.
- Targets the current Pi extension API only (`pi` 1.10.0+): no backward-compatibility shims or feature detection for older versions.
- Entry `extensions/index.ts`, plus pure/testable modules under `src/`:
  - `chain-config.ts` — YAML/agent loading, strict validation, errors (`ChainConfigError`/`configError`), discovery, path resolution, and `flags` splitting (`splitShellWords`/`parseFlags`).
  - `run-state.ts` — run/step state and result types (`StepStatus`/`StepState`/`StepDetails`/`RunChainDetails`), usage types/helpers, and output composition.
  - `step-events.ts` — child session event application and output selection.
  - `step-runner.ts` — step subprocess lifecycle, JSONL stream parsing (`createJsonLineParser`), and result collection.
  - `presentation.ts` — compact widget rendering, `run_chain` call/result renderers, and system-prompt block construction.
  - `format.ts` — shared text/elapsed/token formatting and model-output truncation.
  - `spawn-args.ts` — spawn argv construction, model/reasoning resolution, and invocation resolution.
  - `child-supervisor.ts` — child process supervision and termination (SIGTERM → grace → SIGKILL).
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
  - agent: planner               # required: bare name = bundled agent; local .md path resolved relative to this YAML's directory (absolute allowed)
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
- Agent resolution: bare name (no path) → extension bundled `agents/<name>.md`; a path (resolved relative to the selected YAML file's directory, or absolute) → local `.md` path. Failure to find/load (including invalid frontmatter/missing name/body) → hard load error.
- Config discovery: (1) `--agent-chain <path>` flag (resolved against cwd), (2) project `join(cwd, CONFIG_DIR_NAME, "agents", "agent-chain.yaml")` (use Pi's `CONFIG_DIR_NAME`, not a hardcoded `.pi`), (3) global user config `join(agentDir, "extensions", "agent-chain.yaml")` where `agentDir` comes from `getAgentDir()` at config-load time (normal path `~/.pi/agent/extensions/agent-chain.yaml`; honors `PI_CODING_AGENT_DIR`/`--agent-dir`), (4) bundled `agents/agent-chain.yaml`. Project/global/flag YAML fully replaces bundled (no merging). Missing flag path or parse error → load error; a missing global falls through to bundled, while an existing malformed/unreadable global throws like project/flag. The project-local YAML is honored only when `ctx.isProjectTrusted()` is true; if untrusted and present, warn and fall through to the global config if present, else bundled (warning names the fallback; the CLI flag is user-supplied and always honored). Global config is user-owned and has no trust gate. Relative agent paths (and relative extensions/prompt-templates) resolve against the selected YAML file's directory, so global configs can reference sibling agents under `<agentDir>/extensions/agents/`; bare agent names still resolve to bundled agents. `loadChainConfig` returns `LoadedChainConfig` (`ParsedChain` plus `sourcePath` and typed `source: "flag" | "project" | "global" | "bundled"`) reflecting the file actually selected; an untrusted project file that is ignored never yields `source: "project"`.

## Runtime behavior

- Only `run_chain` tool is registered. No `/chain`, `/chain-list`, or `/chain-send` commands.
- Tool best practices: `promptSnippet`, `promptGuidelines` (each naming `run_chain`), TypeBox parameters, `executionMode: "sequential"`, `renderCall`/`renderResult`. Tool takes `task: string` and returns chain output with status/elapsed details. Delegation/verification rules live in `promptGuidelines`; per-step failure/abort results return `isError: true` (with content + details preserved). `details` has one consistent type across partial and final results, with per-step `contextTokens` included unconditionally (pending steps `0`). The `run_chain` chat row is an expandable initial prompt: collapsed is a `run_chain <chainName> — <60-char preview>` line plus right-aligned `ctrl+o full prompt`; expanded shows title, right-aligned `ctrl+o collapse`, `Task prompt:`, blank line, and full prompt. On successful completion, `renderResult` shows a timed success header `✓ <chainName> <seconds>s` (success icon/name, dim elapsed, `0s` when elapsed is absent/invalid), a dim `Final output:` label, and the trimmed `fullOutput` as Markdown through `getMarkdownTheme()`/`Markdown` with muted content color and panel limits of 8,000 characters collapsed and 30,000 characters expanded. When collapsed, truncation appends `… [truncated in panel; expand for more output]` to the bounded Markdown source and collapsed truncated output appends `ctrl+o show more output`; when expanded, truncation appends `… [truncated; showing first <maxChars> characters]` (e.g., `30000`) with no collapse-only hint. Header, label, every rendered Markdown line, and hint are width-truncated. Running/partial results, non-error missing-details results, and non-done statuses return empty components, and empty completed output shows only the header (never serialize or render `details.steps`). Error precedence is preserved (`result.isError`, host `context.isError`, or `details.status === "error"`) and errors render compactly using `details.error`, with model result text as fallback when details are absent or incomplete, never step lists, `fullOutput`, or Markdown.
- Stateless subagents: each step spawns the current Pi runtime with `--mode json -p --no-session --session-id <parent-session-id> ...`; no session files, no session-dir/namespace logic, no `-c` resume, no context growth across retries. Passing the parent session id explicitly (allowed with `--no-session`) keeps LangSmith `thread_id` grouping consistent with the orchestrator.
- Spawn invocation/argv: resolve the `pi` invocation using the current-runtime pattern (reuse `process.execPath` + `process.argv[1]` when it is a real script, handle Bun virtual entry, else fall back to `pi`), spawn with `cwd: ctx.cwd`, `shell: false`, inherited env. Argv: `--mode json -p --no-session [--session-id <parent-session-id>] --no-extensions --no-prompt-templates --no-skills --no-mcp`, plus `--system-prompt <path>` when step `system-prompt: replace` or `--append-system-prompt <path>` when `append` (default), plus optional `--model`, `--thinking`, `--tools`, `--exclude-tools`, `--no-builtin-tools`, repeated `--extension` (chain extensions then step extensions) / `--prompt-template`, then step `flags` verbatim, then `--`, then resolved prompt with `$INPUT`/`$ORIGINAL` interpolation. Agent system prompt body is written to a per-spawn temp file (mode 0600) and cleaned up in `finally` (matches current Pi examples; CLI accepts text or path).
- Subprocess output parsing: strict JSONL over stdout by buffering UTF-8 and splitting on LF only (strip optional trailing CR; do not use `node:readline`, which splits on Unicode line separators). Use Pi's exported `JsonAgentSessionEvent` type. Authoritative output/usage come from `message_end` assistant messages (content text blocks, `usage`, `provider`, `model`, `stopReason`, `errorMessage`). Streamed `message_update` (`text_delta`/`text_end`) text is kept only as output fallback when no authoritative assistant `message_end` text exists, and is never current-work widget content; `tool_execution_start` is ignored.
- Usage accounting: after each step, call `pi.appendUsage({ kind: "subagent", provider, model, usage, note })` with the step's aggregated (summed across all assistant messages) usage so session stats and per-model breakdowns include subagent usage (current Pi best practice for subagents in their own sessions). Separately, each step's `contextTokens` is overwritten on every assistant `message_end` with that latest message's `input + cacheRead + cacheWrite` (or `0` when it has no usable usage), never accumulated; pending steps start at `0`.
- Subprocesses inherit the environment, so LangSmith tracing env vars (`TRACE_TO_LANGSMITH`, `LANGSMITH_PI_API_KEY`, etc.) flow through. Tool `details` includes per-step metadata (agent, model, status, elapsed, `contextTokens`, output summary/usage) so the parent's `run_chain` trace already shows the chain breakdown even when child extensions are not loaded.
- Model resolution: step `model` (unless `*/*`) → orchestrator `ctx.model.provider/ctx.model.id` → omit `--model`.
- Reasoning resolution: step `reasoning` → orchestrator `ctx.thinkingLevel` → omit `--thinking`.
- Compact widget: exactly two lines. Line 1 is a truncated header `<name> (<source>) <totalElapsed>`. Line 2 is one horizontal steps row of cells in chain order joined with ` │ `: each cell has the status bullet and agent display name; running/done/error cells also show `formatTokenPair(contextTokens, parentContextWindow)` and elapsed time, while pending cells remain `◇ <name>`. The steps row is built directly as one string and `truncateToWidth`-applied; it never wraps into extra step rows, and every line fits the width even at narrow widths. `parentContextWindow` is captured at run start from `(ctx.model as { contextWindow?: number } | undefined)?.contextWindow` as a finite positive value else `0` (formatted as `?`) and reset during session lifecycle cleanup. The source label comes from retained loaded config state; the widget render cache key includes chain name, source, total elapsed, `parentContextWindow`, and each step's status/identity/live or frozen elapsed/`contextTokens`, so header or token changes invalidate cached lines. Widget component is mounted only when `ctx.mode === "tui"` (component factories are ignored in RPC and no-ops in print/json); it returns a component with cached lines by width, `render(width)`, `invalidate()`, optional `dispose()`, calls `invalidate()` + `tui.requestRender()` after status transitions, elapsed ticks, and assistant `message_end` context/model updates, uses `visibleWidth`/`truncateToWidth`, and returns a fresh lines array when content changes. 1 Hz tick only while a chain is running; stopped on completion/shutdown; widget cleared on shutdown. There is no chain footer status entry (no `ctx.ui.setStatus` calls); the chain remains visible in system context and the source-aware widget header. Streamed text, tool names, work snippets, and final responses are never rendered in the widget; final responses appear only in the `run_chain` tool result box.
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
  - agent resolution (bare name → bundled, path → local relative to config YAML, missing → error)
  - extensions/prompt-templates path resolution rules and `flags` splitting
  - config discovery precedence (flag → trusted project → global → bundled), untrusted fallback warnings to global/bundled, global parse error, and global-relative agent/extension/prompt-template resolution
  - spawn argv construction for all optional flags, append vs replace, model/reasoning fallbacks
  - child supervisor behavior (natural exit, abort, shutdown, SIGTERM→SIGKILL, idempotency)
