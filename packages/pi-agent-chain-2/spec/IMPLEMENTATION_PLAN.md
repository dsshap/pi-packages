# Implementation Plan — pi-agent-chain-2

## 1. Scaffold package

- Create `packages/pi-agent-chain-2/package.json`:
  - `name`: `@dsshap/pi-agent-chain-2`, `version`: `1.0.0`, `type`: `module`.
  - Targets latest Pi only (current `1.10.0` API); no compatibility shims for older Pi versions.
  - `pi.extensions`: `[ "./extensions/index.ts" ]`; `files`: `extensions/`, `src/`, `agents/`, `README.md`, `LICENSE`, `spec/`.
  - `dependencies`: `js-yaml` (runtime dep, resolved under jiti; do not list host-provided packages in dependencies).
  - `peerDependencies`: `@earendil-works/pi-coding-agent`: `^1.10.0`, `@earendil-works/pi-tui`: `^1.10.0`. `typebox` is host-provided (not a dependency/peer).
  - No `@dsshap/pi-subagent-flags`.
- Copy `LICENSE` from old package.
- Add `@types/js-yaml` as a root devDependency (or package devDependency) and run `npm install` to update `package-lock.json`.
- Add row to root `README.md` packages table. Do **not** touch root `package.json` `pi.extensions` or `packages/pi-agent-chain`.
- Update `biome.json` `files.includes` and `tsconfig.json` `include` to cover `packages/*/src/**/*.ts` (new `src/` modules otherwise escape Biome).

## 2. `src/chain-config.ts` — pure config layer (including config errors and flags parsing)

- Owns `ChainConfigError`, `ChainConfigErrorInit`, `contextPrefix`, `configError`, `splitShellWords`, and `parseFlags` alongside chain/agent parsing.

- Types: `ChainStep`, `ChainDef`, `AgentDef`.
- `parseChainYaml(raw, yamlPath)` using `js-yaml`:
  - Strict root/step allowlists → throw `ChainConfigError` with path + step context on unknown keys.
  - Root: optional `name` (default basename), `description`, `orchestrator`, `extensions`; required non-empty `steps`.
  - Step: required `agent`, `prompt`; validate `system-prompt: append|replace` (default append), `model` (trim, `*/*` → undefined), `reasoning` against `off|minimal|low|medium|high|xhigh|max`, `tools`/`exclude-tools` (comma-string or list), `no-builtin-tools` boolean, `extensions`, `prompt-templates`, `flags`.
  - Normalize `flags`: shell-like string splitter (port quote/escape logic from family-office) or YAML string list; throw on malformed quotes.
- Path resolution:
  - Agent: bare name → bundled `agents/<name>.md`; value with path/`.md` → resolve relative to YAML dir (absolute allowed), must exist.
  - Parse agent `.md`: slim frontmatter `name` + `description` (warn-and-ignore all other keys), body = system prompt; missing name/body or unreadable file → hard error. Validate every referenced step agent + `orchestrator` at load.
  - `extensions`/`prompt-templates`: `npm:`/`git:`/`builtin:` (extensions only)/absolute pass through; else resolve relative to YAML dir and require existence.
  - Merge chain-level `extensions` before step extensions, dedupe preserving order.
- `loadChainConfig({ cwd, flagValue, bundledDir, configDirName, agentDir, isProjectTrusted })`: flag path → trusted project `join(cwd, CONFIG_DIR_NAME, "agents", "agent-chain.yaml")` (import `CONFIG_DIR_NAME` from `@earendil-works/pi-coding-agent`, never hardcode `.pi`) → global `join(agentDir, "extensions", "agent-chain.yaml")` → bundled `agents/agent-chain.yaml`; whole file replaces bundled (no merging). Missing global falls through to bundled; missing selected file or parse failures throw. Honor the project-local YAML only when `isProjectTrusted` is true; otherwise warn and fall through to global if present, else bundled (flag is user-supplied and always honored).

## 3. `src/spawn-args.ts` — pure spawn/argv layer

- `interpolatePrompt(template, { input, original })`: single-pass replacement of `$INPUT`/`$ORIGINAL` so substituted output isn't re-expanded.
- `resolveModel(stepModel, ctxModel)` → step model unless `*/*`, else `provider/id` from `ctx.model`, else `undefined`.
- `resolveReasoning(stepReasoning, ctxThinking)` → step value else orchestrator level else `undefined`.
- `buildSpawnArgs(...)` producing:
  `--mode json -p --no-session [--session-id <parent-session-id>] --no-extensions --no-prompt-templates --no-skills --no-mcp`,
  `--system-prompt <prompt-file-path>` or `--append-system-prompt <prompt-file-path>`,
  optional `--model`, `--thinking`, `--tools`, `--exclude-tools`, `--no-builtin-tools`,
  repeated `--extension` (chain then step) and `--prompt-template`,
  step `flags` verbatim, `--`, then resolved prompt.
- `resolvePiInvocation(args)` helper matching current Pi examples: use `process.execPath` + `process.argv[1]` when real script, handle Bun virtual script path, else fall back to `pi`.

## 4. `extensions/index.ts` — extension entry

- `src/run-state.ts` owns run/step types (`StepStatus`, `StepState`, `StepDetails`, `RunChainDetails`), usage types and helpers (`StepUsage`, `createEmptyUsage`, `cloneUsage`, `addUsage`, `contextTokensFromUsage`, etc.), and state/output helpers (`createStepStates`, `snapshotDetails`, `composeChainOutput`).
- `src/step-runner.ts` owns step process execution and JSONL parsing (`JsonLineParser`, `createJsonLineParser`); `src/step-events.ts` applies parsed events to step state.
- `src/presentation.ts` owns widget rendering (`buildWidgetLines`), tool rendering (`renderChainCall`, `renderChainResult`, `getResultText`), and `buildChainSystemPrompt`.

- Register `--agent-chain` string flag. Do not read `pi.getFlag()` in the factory (it returns only the default there); read it in `session_start` and lazily in `run_chain`.
- No factory-time background resources; register tool/events synchronously. Load config in `session_start` and lazily before `run_chain`; pass `ctx.isProjectTrusted()` and `agentDir: getAgentDir()` (evaluated at config-load time, not module load) into the loader. Store load error.
- Register single `run_chain` tool:
  - `task: string` TypeBox schema, `promptSnippet` + `promptGuidelines` (each bullet names `run_chain`; include prefer-chain-unless-user-permits-direct-work and verify-output/retry-with-feedback guidance), `executionMode: "sequential"`, `renderCall`/`renderResult`.
  - Execute steps sequentially, spawning via `resolvePiInvocation(...)` with `{ cwd: ctx.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] }` and inherited env.
  - Write each agent system prompt to a per-spawn temp file (mode 0600) and pass the path to `--system-prompt` / `--append-system-prompt`; clean up in `finally`.
  - Parse stdout JSONL strictly: buffer UTF-8, split on LF only (strip optional CR), never `node:readline`; use exported `JsonAgentSessionEvent` type. Use `message_end` assistant messages for authoritative content/usage/provider/model/stopReason/errorMessage; use `message_update` (`text_delta`/`text_end`) and `tool_execution_start` for live progress. Flush remaining buffer on close.
  - Step 1 input = `task`; later input = previous step output; `$ORIGINAL` = `task`.
  - After each step, call `pi.appendUsage({ kind: "subagent", provider, model, usage, note })` with aggregated step usage so session totals/per-model stats include subagent usage.
  - On step failure/abort: stop, return failing step + output with `isError: true` (content + details preserved), no auto-retry. Load error throws from execute.
  - Return rich `details`: per-step agent/model/status/elapsed/usage/output summary + full output; truncate model-facing text (~8k). Keep `details` type consistent across partial (`onUpdate`) and final results.
- Child supervision: port `superviseChild` (SIGTERM → grace → SIGKILL, abort signal, idempotent), track active supervisors, terminate all and await on `session_shutdown`; make handler idempotent.
- UI: mount compact widget only when `ctx.mode === "tui"` (component factories ignored in RPC, no-op in print/json). Widget component caches lines by width, implements `render(width)`, `invalidate()`, optional `dispose()`, calls `invalidate()` + `tui.requestRender()` after state changes, uses `visibleWidth`/`truncateToWidth`, and returns a fresh lines array when content changes. There is no chain footer status entry (no `ctx.ui.setStatus` calls); the chain remains visible in system context and the source-aware widget header. Clear the widget and stop the 1 Hz tick on completion/shutdown (tick only during active run). Final responses are excluded from the widget and shown in the `run_chain` tool result box as timed success header + expandable Markdown output.
- `before_agent_start`: do not return `systemPrompt` (replaces full prompt → cache miss); mutate `event.systemPromptOptions`: set `event.systemPromptOptions.sections["agent-chain"]` to the slim dynamic chain block (name/description, flow, numbered steps with agent descriptions, plus `orchestrator` body when configured). Static delegation/verification rules live in the tool's `promptGuidelines`. Skip injection when load failed.
- Load failure: store error, `ctx.ui.notify(..., "error")` (no-op outside TUI/RPC), `run_chain` throws the clear error.

## 5. Bundled assets + docs

- Copy the 8 agent `.md` files from `packages/pi-agent-chain/agents/` into `packages/pi-agent-chain-2/agents/`, stripping all frontmatter keys except `name`/`description` (bodies unchanged).
- Write bundled `agents/agent-chain.yaml`: single `plan-build-review` chain with per-step `tools` matching old agents (planner `read,grep,find,ls`; builder `read,write,edit,bash,grep,find,ls`; code-reviewer `read,bash,grep,find,ls`), no chain-level LangSmith extension.
- Write `README.md`: install, `--agent-chain`, config schema, overrides/fallback, LangSmith note (chain-level `extensions: [npm:@langchain/langsmith-pi-extension]`), attribution. Keep `spec/DESIGN.md`.

## 6. Unit tests (`packages/pi-agent-chain-2/__tests__/`)

- `chain-config.test.ts`: valid full parse, defaults, strict validation errors (unknown keys/enums/missing fields/malformed YAML), chain+step extension merge/dedupe, agent resolution (bundled/path/missing, slim frontmatter warn-ignore), extension/prompt-template path rules, flags splitting, discovery precedence (temp dirs: flag → trusted project → global → bundled), untrusted project fallback to global with warning / to bundled when no global, global parse error, global-relative agent/extension/prompt-template resolution, and `isProjectTrusted` gating. Index tests isolate `PI_CODING_AGENT_DIR` and cover global discovery end-to-end.
- `spawn-args.test.ts`: argv for minimal + all options (`--no-mcp`, `--`, `--session-id`), append vs replace, model/reasoning fallbacks, chain extensions before step, flags verbatim, `$INPUT`/`$ORIGINAL` single-pass interpolation, `resolvePiInvocation` branches.
- `child-supervisor.test.ts`: port existing supervisor tests (natural exit, abort, shutdown, SIGTERM→SIGKILL, idempotency, listener cleanup).
- `run-state.test.ts`: step state creation/snapshot/output composition plus usage helper tests.
- `step-runner.test.ts`: JSONL parser tests (`createJsonLineParser`).
- `presentation.test.ts`: widget, tool-renderer, and system-prompt tests.
- Optional `index.test.ts`: package layout/package.json assertions + fake-API registration check (flag, tool fields, before_agent_start mutates `systemPromptOptions.sections` and does not return `systemPrompt`).

## 7. Verify

- Run `npm run check` (Biome + `tsc`) and `npm run test` from repo root; fix all issues.
- Optional manual smoke: `pi -e ./packages/pi-agent-chain-2` with a temp project config.

## Latest Pi documentation findings applied (target Pi 1.10.0)

- `before_agent_start`: use `event.systemPromptOptions` mutations (`sections`, `promptGuidelines`) instead of returning `systemPrompt` (whole-prompt replacement causes cache miss).
- Tool errors: return `isError: true` for failed/aborted chain steps; throw for load failures.
- `pi.appendUsage()` is the current best practice for subagent usage accounting.
- Spawn `pi` via `process.execPath` + `process.argv[1]` (handling Bun virtual entry) rather than bare `pi`; `cwd: ctx.cwd`; agent system prompts passed as temp files (`--system-prompt <path>` / `--append-system-prompt <path>`); `--no-mcp` for child isolation.
- JSON mode framing: strict LF split with UTF-8 buffering (no `node:readline`); authoritative `message_end`, live `message_update`; use exported `JsonAgentSessionEvent` type.
- Widget: mount only in `ctx.mode === "tui"`, component contract with width cache + `invalidate()` + `tui.requestRender()`.
- Config discovery: use `CONFIG_DIR_NAME`; gate project-local YAML on `ctx.isProjectTrusted()`; don't read `pi.getFlag()` in the factory.
- Host-provided packages (`@earendil-works/*`, `typebox`) stay out of runtime `dependencies`; peer deps pinned to `^1.10.0` (latest-only, no backward compatibility).
- No background resources started in the extension factory; idempotent `session_shutdown` cleanup; handle session replacement lifecycle (`session_shutdown` → reload/rebind → `session_start`).

## Risks / watch-outs

- `js-yaml` + `@types/js-yaml` must be installed so runtime resolution works under jiti; lockfile will change.
- Biome/tsconfig currently ignore `packages/*/src/**` — must update or lint/typecheck silently skips the new modules.
- JSON event stream parsing must handle partial lines, Unicode content inside strings, and error/aborted events robustly.
- Widget lifecycle (`pushUpdate`/stale ctx across `/new`) is the fiddliest UI bit — keep it minimal and ensure tick timers are stopped on all exits.
