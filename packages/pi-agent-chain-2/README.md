# @dsshap/pi-agent-chain-2

Pi Agent Chain 2 — a stateless, single-chain, YAML-driven sequential pipeline orchestrator for [Pi](https://github.com/badlogic/pi-mono).

- Registers only the `run_chain` tool (no `/chain`, `/chain-list`, or `/chain-send` commands).
- Each step spawns a fresh, stateless `pi` subagent session; previous step output feeds the next.
- Optional per-step system-prompt handling: `append` (default) or `replace`.
- Compact TUI widget and footer status: mounted/initialized on `session_start`, updated live during runs, and final state remains visible until `session_shutdown` (widget is TUI-only).
- Configuration warnings and errors are surfaced through Pi UI notifications when `ctx.hasUI` is true (TUI/RPC).

## Requirements

- Current Pi only: `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` `^1.10.0`.
- No backward-compatibility shims or feature detection for older Pi versions.

## Install

```bash
pi install npm:@dsshap/pi-agent-chain-2
```

Or run locally from this repository:

```bash
pi -e ./packages/pi-agent-chain-2
```

## Configuration discovery

1. `--agent-chain <path>` flag (resolved against `cwd`). Always honored; a missing file or parse error fails.
2. Trusted project config at `join(cwd, CONFIG_DIR_NAME, "agents", "agent-chain.yaml")` — normally `.pi/agents/agent-chain.yaml`. Honored only when `ctx.isProjectTrusted()` is true. An untrusted project config is ignored with a warning and the bundled config is used.
3. Bundled `agents/agent-chain.yaml`.

A flag or project YAML fully replaces the bundled config (no merging). Load errors are stored, reported via `ctx.ui.notify(..., "error")` only when `ctx.hasUI` is true, and thrown by `run_chain`; in print/json modes there is no notification (load errors are still stored and thrown by `run_chain`). Config warnings (for example unsupported agent frontmatter keys) likewise route only to Pi UI notifications when `ctx.hasUI` is true (never `console.warn`). The untrusted-project warning occurs only when the project file exists and no flag overrides it.

## Bundled assets

- Default chain `plan-build-review` (`planner` → `builder` → `code-reviewer`) with matching per-step `tools`.
- Eight bundled agents in `agents/`: `planner`, `builder`, `code-reviewer`, `plan-reviewer`, `scout`, `documenter`, `red-team`, and `bowser`.

Note: child processes run with `--no-skills --no-extensions`, so ambient/installed skills are not auto-loaded into the child. The `bowser` body references the `/playwright-bowser` skill; users can pass an explicit `--skill <path>` via a step's `flags` if needed.

## YAML schema

One YAML file defines exactly one chain:

```yaml
name: plan-build-review          # optional; defaults to file basename (without .yaml/.yml)
description: "Plan, implement, and review — the standard development cycle"
orchestrator: planner            # optional agent name-or-path; body is injected into system prompt

extensions:                      # optional; inherited by every step
  - npm:@langchain/langsmith-pi-extension

steps:                           # required, non-empty
  - agent: planner               # required; bare name = bundled agent, path = project .md
    prompt: "Plan the implementation for: $INPUT"   # required
    system-prompt: append        # optional: append (default) | replace
    model: anthropic/claude-opus-4-7  # optional; empty/*/* falls back to orchestrator model
    reasoning: high              # optional: off|minimal|low|medium|high|xhigh|max
    tools: read,grep,find,ls     # optional
    exclude-tools: bash,write    # optional
    no-builtin-tools: true       # optional
    extensions:                  # optional → repeated --extension
      - npm:foo
      - ./local-ext
    prompt-templates:            # optional → repeated --prompt-template
      - ./prompts
    flags: "--o-tag research"    # optional extra CLI args
```

### Root fields

- `name` — optional string; trimmed, must be non-empty; defaults to the YAML basename.
- `description` — optional string, default `""`.
- `orchestrator` — optional non-empty agent reference. Its `.md` body is appended as the orchestrator context in the injected system prompt.
- `extensions` — optional comma-separated string or YAML list. Inherited by every step; chain extensions come before step extensions and duplicates are removed preserving order.
- `steps` — required non-empty list of mappings.

### Per-step fields

- `agent` — required non-empty agent reference.
- `prompt` — required non-empty prompt template.
- `system-prompt` — optional `append` (default) or `replace`.
- `model` — optional string; trimmed. When set to a value other than empty or `*/*`, that value is used verbatim. Otherwise (unset, empty, or `*/*`), the orchestrator model (`ctx.model.provider/ctx.model.id`) is used; if the orchestrator has no model, `--model` is omitted.
- `reasoning` — optional `off | minimal | low | medium | high | xhigh | max`. When unset, falls back to the orchestrator's thinking level, else omits `--thinking`.
- `tools` / `exclude-tools` — optional comma-separated string or YAML list; entries are trimmed, empties dropped, and joined with `,`.
- `no-builtin-tools` — optional boolean.
- `extensions` — optional comma-separated string or YAML list.
- `prompt-templates` — optional comma-separated string or YAML list.
- `flags` — optional shell-like string (supports whitespace splitting, single quotes, double quotes with `\"`/`\\` escapes, and backslash escapes) or YAML string list passed verbatim.

Unknown root/step keys, invalid enum values, non-boolean `no-builtin-tools`, and missing required fields are hard load errors. Errors include the YAML path and `step[i]` context where applicable.

### Placeholders

- `$INPUT` — previous step output, or the original task for step 1.
- `$ORIGINAL` — the original task for every step.

Interpolation is single-pass, so substituted values are never re-expanded. Placeholder names are boundary-safe (`$INPUT_X` is left intact).

### Agent resolution and frontmatter

- Bare name (no `/` or `\`, and not ending in `.md`) → bundled `agents/<name>.md`.
- A path (relative to the YAML file's directory, or absolute) → project `.md` file.
- Agent files use slim frontmatter with only:
  ```markdown
  ---
  name: planner
  description: Architecture and implementation planning
  ---
  <system prompt body>
  ```
  `name` is required; `description` is optional (default `""`). Any other frontmatter key produces a warning and is ignored. The body is the system prompt and must be non-empty. All spawn configuration lives in the YAML step.

### Path resolution rules

- `extensions`: values starting with `npm:`, `git:`, `builtin:`, or absolute paths pass through verbatim without existence checks. Relative values resolve against the YAML file's directory and must exist (file or directory).
- `prompt-templates`: `npm:`, `git:`, and absolute paths pass through verbatim. `builtin:` is not special. Relative values resolve against the YAML file's directory and must exist.
- No cwd fallback, no walk-up lookup, and no bare-name probing for extensions or prompt templates.

## Runtime / spawn behavior

Each step spawns `pi` with:

```text
--mode json -p --no-session
[--session-id <parent-session-id>]
--no-extensions --no-prompt-templates --no-skills --no-mcp
--system-prompt <temp-file> | --append-system-prompt <temp-file>
[--model <resolved-model>]
[--thinking <resolved-reasoning>]
[--tools <tools>] [--exclude-tools <exclude-tools>] [--no-builtin-tools]
[--extension <value>]... [--prompt-template <value>]...
<step flags verbatim>
-- <interpolated prompt>
```

- The agent system prompt body is written to a per-spawn temp file with mode `0600` and removed in cleanup.
- Spawn runs with `cwd: ctx.cwd`, `shell: false`, inherited environment, and captures JSONL stdout.
- Child output/usage come from assistant `message_end` events; live progress comes from `message_update` and `tool_execution_start`.
- Model and reasoning fall back to the orchestrator context as described above.
- After each step that reports assistant usage/provider/model, subagent usage is recorded via `pi.appendUsage({ kind: "subagent", ... })`.
- The widget is mounted only in TUI (`ctx.mode === "tui"`). On `session_start` it shows the chain header/status before any run; during runs it updates live with step status, elapsed time, and current work. After completion it keeps the final step states and frozen total elapsed visible until `session_shutdown`. Footer status is set on `session_start`, updated live during the run and at completion, and cleared on `session_shutdown`.
- `before_agent_start` mutates `event.systemPromptOptions.sections["agent-chain"]` to include the chain name/description, flow, numbered step agent descriptions, and orchestrator body when configured. It does not replace the full system prompt.
- Tool `promptGuidelines` prefer `run_chain` for file-changing work unless the user explicitly permits direct edits, and instruct the orchestrator to verify the chain's output and call `run_chain` again with corrective feedback until the desired outcome is achieved.
- Step failures/aborts stop the chain. The failing step returns `isError: true` with its output and details preserved; there is no automatic retry inside the extension.

## Observability and LangSmith

Add the LangSmith extension at chain level so every step receives it:

```yaml
extensions:
  - npm:@langchain/langsmith-pi-extension
```

- Child processes inherit the environment, so variables such as `TRACE_TO_LANGSMITH` and `LANGSMITH_PI_API_KEY` flow through.
- Parent `run_chain` tool `details` include a per-step breakdown (agent, model, status, elapsed, output, error, usage) even when child extensions are not loaded.
- Child processes run as separate Pi processes and receive the parent session id via `--session-id`, keeping `thread_id` grouping consistent. The stock LangSmith extension creates a separate root trace per process, so child traces are not nested under the parent `run_chain` tool span by default.

## Limitations

- No `/chain*` commands or interactive chain switching.
- No hot-swap of chains or agents at runtime.
- No persistent subagent sessions or `-c` resume.
- No forking, branching, or orchestration tree.
- No `@dsshap/pi-subagent-flags` integration.

## License and attribution

MIT. Derived from IndyDevDan's [`pi-vs-claude-code`](https://github.com/disler/pi-vs-claude-code) (`extensions/agent-chain.ts` and bundled agents). See [LICENSE](./LICENSE) for combined copyright notices.
