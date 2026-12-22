import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type ChainDef, type ChainStep, type LoadedChainConfig, loadChainConfig } from "../src/chain-config.js";
import type { ChildSupervisor } from "../src/child-supervisor.js";
import { truncateModelOutput } from "../src/format.js";
import {
	buildChainSystemPrompt,
	buildWidgetLines as buildPureWidgetLines,
	renderChainCall,
	renderChainResult,
} from "../src/presentation.js";
import {
	cloneUsage,
	composeChainOutput,
	createStepStates,
	type RunChainDetails,
	type StepState,
	snapshotDetails,
} from "../src/run-state.js";
import { resolveModel } from "../src/spawn-args.js";
import { runStep } from "../src/step-runner.js";

const BUNDLED_AGENTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "agents");
const TOOL_NAME = "run_chain";
const WIDGET_KEY = "agent-chain";
const PROMPT_SECTION_KEY = "agent-chain";
const TICK_INTERVAL_MS = 1000;

type ConfigState =
	| { status: "unloaded" }
	| { status: "loaded"; config: LoadedChainConfig; cwd: string }
	| { status: "error"; message: string; cwd: string };

const CHAIN_TOOL_PARAMETERS = Type.Object({
	task: Type.String({ description: "Task to run through the configured agent chain." }),
});

export default function extension(pi: ExtensionAPI) {
	let configState: ConfigState = { status: "unloaded" };
	let widgetCtx: ExtensionContext | null = null;
	let pushUpdate: (() => void) | null = null;
	let activeChain: ChainDef | null = null;
	let stepStates: StepState[] = [];
	let chainStartTime: number | null = null;
	let chainElapsedMs: number | null = null;
	let chainTickTimer: ReturnType<typeof setInterval> | null = null;
	let parentContextWindow = 0;
	const activeSupervisors = new Set<ChildSupervisor>();
	let shuttingDown = false;
	let sessionGeneration = 0;

	function currentTotalElapsed(): number {
		if (chainStartTime === null) return chainElapsedMs ?? 0;
		if (chainElapsedMs !== null) return chainElapsedMs;
		return Math.max(0, Date.now() - chainStartTime);
	}

	function stopTick(): void {
		if (chainTickTimer !== null) {
			clearInterval(chainTickTimer);
			chainTickTimer = null;
		}
	}

	function startTick(): void {
		stopTick();
		chainTickTimer = setInterval(() => {
			if (shuttingDown) return;
			const running = stepStates.find((state) => state.status === "running");
			if (running?.startedAt !== undefined) {
				running.elapsedMs = Math.max(0, Date.now() - running.startedAt);
				updateWidget();
			}
		}, TICK_INTERVAL_MS);
	}

	function updateWidget(generation?: number): void {
		if (shuttingDown || !widgetCtx) return;
		if (generation !== undefined && sessionGeneration !== generation) return;
		pushUpdate?.();
	}

	function readSessionId(ctx: ExtensionContext): string | undefined {
		try {
			const id = ctx.sessionManager?.getSessionId?.();
			return typeof id === "string" && id.length > 0 ? id : undefined;
		} catch {
			return undefined;
		}
	}

	function loadConfigForContext(ctx: ExtensionContext, opts: { force: boolean }): LoadedChainConfig {
		if (!opts.force && configState.status !== "unloaded" && configState.cwd === ctx.cwd) {
			if (configState.status === "loaded") return configState.config;
			throw new Error(configState.message);
		}
		const rawFlag = pi.getFlag("agent-chain");
		const flagValue = typeof rawFlag === "string" ? rawFlag : undefined;
		try {
			const config = loadChainConfig({
				cwd: ctx.cwd,
				flagValue,
				bundledDir: BUNDLED_AGENTS_DIR,
				configDirName: CONFIG_DIR_NAME,
				agentDir: getAgentDir(),
				isProjectTrusted: ctx.isProjectTrusted(),
			});
			configState = { status: "loaded", config, cwd: ctx.cwd };
			if (ctx.hasUI) {
				for (const warning of config.warnings) ctx.ui.notify(warning, "warning");
			}
			return config;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			configState = { status: "error", message, cwd: ctx.cwd };
			if (ctx.hasUI) ctx.ui.notify(message, "error");
			throw error instanceof Error ? error : new Error(message);
		}
	}

	function widgetKey(): string {
		const loadedConfig = configState.status === "loaded" ? configState.config : null;
		const chain = activeChain ?? loadedConfig?.chain ?? null;
		const parts = [chain?.name ?? "", loadedConfig?.source ?? "", `window:${parentContextWindow}`];
		if (chainElapsedMs !== null) {
			parts.push(`frozen:${chainElapsedMs}`);
		} else if (chainStartTime !== null) {
			parts.push(`live:${currentTotalElapsed()}`);
		}
		for (const state of stepStates) {
			const liveElapsed =
				state.status === "running" && state.startedAt !== undefined ? Math.max(0, Date.now() - state.startedAt) : state.elapsedMs;
			parts.push(`${state.status}:${state.agent}:${state.displayName}:${liveElapsed}:${state.contextTokens}`);
		}
		return parts.join("|");
	}

	function buildWidgetLines(width: number, theme: Theme): string[] {
		const loadedConfig = configState.status === "loaded" ? configState.config : null;
		const chain = loadedConfig?.chain ?? activeChain;
		return buildPureWidgetLines({
			chain,
			source: loadedConfig?.source,
			totalElapsedMs: currentTotalElapsed(),
			stepStates: stepStates.map((state) => ({
				status: state.status,
				displayName: state.displayName,
				contextTokens: state.contextTokens,
				elapsedMs:
					state.status === "running" && state.startedAt !== undefined
						? Math.max(0, Date.now() - state.startedAt)
						: state.elapsedMs,
			})),
			parentContextWindow,
			width,
			theme,
		});
	}

	function createWidgetComponent(tui: TUI, theme: Theme): Component & { dispose?: () => void } {
		let lastWidth = -1;
		let lastKey = "";
		let cachedLines: string[] = [];
		function invalidateAndRender(): void {
			component.invalidate();
			tui.requestRender();
		}
		const component: Component & { dispose?: () => void } = {
			invalidate() {
				lastWidth = -1;
				lastKey = "";
				cachedLines = [];
			},
			render(width: number): readonly string[] {
				const key = widgetKey();
				if (width !== lastWidth || key !== lastKey) {
					lastWidth = width;
					lastKey = key;
					cachedLines = buildWidgetLines(width, theme);
				}
				return [...cachedLines];
			},
			dispose() {
				if (pushUpdate === invalidateAndRender) pushUpdate = null;
			},
		};
		pushUpdate = invalidateAndRender;
		return component;
	}

	pi.registerFlag("agent-chain", {
		description: "Path to an agent chain YAML config file",
		type: "string",
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionGeneration++;
		shuttingDown = false;
		stopTick();
		stepStates = [];
		activeChain = null;
		chainStartTime = null;
		chainElapsedMs = null;
		parentContextWindow = 0;
		pushUpdate = null;
		widgetCtx = ctx;
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		try {
			loadConfigForContext(ctx, { force: true });
			if (ctx.mode === "tui") {
				ctx.ui.setWidget(WIDGET_KEY, (tui: TUI, theme: Theme) => createWidgetComponent(tui, theme));
			}
		} catch {
			// Error already stored and reported by loadConfigForContext.
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (shuttingDown) return;
		shuttingDown = true;
		sessionGeneration++;
		stopTick();
		const supervisors = [...activeSupervisors];
		for (const supervisor of supervisors) supervisor.terminate("shutdown");
		await Promise.all(supervisors.map((supervisor) => supervisor.waitForExit()));
		activeSupervisors.clear();
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		pushUpdate = null;
		widgetCtx = null;
		activeChain = null;
		stepStates = [];
		chainStartTime = null;
		chainElapsedMs = null;
		parentContextWindow = 0;
		configState = { status: "unloaded" };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (configState.status !== "loaded" || configState.cwd !== ctx.cwd) return;
		const block = buildChainSystemPrompt(configState.config.chain);
		event.systemPromptOptions.sections[PROMPT_SECTION_KEY] = block;
	});

	const tool: ToolDefinition<typeof CHAIN_TOOL_PARAMETERS, RunChainDetails> = {
		name: TOOL_NAME,
		label: "Run Chain",
		description: "Run the configured agent chain sequentially, feeding each step's output into the next step.",
		promptSnippet: "Run the configured multi-agent chain sequentially with run_chain.",
		promptGuidelines: [
			"Prefer run_chain for file-changing work unless the user explicitly permits you to do the work directly.",
			"After run_chain finishes, verify its output for correctness. If the output is inadequate, call run_chain again with corrective feedback and repeat until the desired outcome is achieved.",
		],
		parameters: CHAIN_TOOL_PARAMETERS,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const task = params.task;
			const config = loadConfigForContext(ctx, { force: false });
			const chain = config.chain;
			const generation = sessionGeneration;
			const startedAt = Date.now();
			const modelContextWindow = (ctx.model as { contextWindow?: number } | undefined)?.contextWindow;
			parentContextWindow =
				typeof modelContextWindow === "number" && Number.isFinite(modelContextWindow) && modelContextWindow > 0
					? modelContextWindow
					: 0;

			activeChain = chain;
			stepStates = createStepStates(chain, ctx.model);
			chainStartTime = startedAt;
			chainElapsedMs = null;
			startTick();

			const emitPartial = () => {
				if (!onUpdate) return;
				onUpdate({
					content: [{ type: "text", text: `Running chain: ${chain.name}` }],
					details: snapshotDetails(chain, task, "running", Date.now() - startedAt, undefined, undefined, stepStates),
				});
			};

			let previousOutput = "";
			let lastOutput = "";
			let failed = false;
			let aborted = false;
			let failureMessage: string | undefined;
			let failureEvidence = "";
			let failureFullOutput: string | undefined;
			let elapsedMs = 0;
			let finalStatus: "done" | "error" = "done";
			let finalDetails: RunChainDetails;
			let text = "";

			try {
				updateWidget(generation);
				emitPartial();

				for (let index = 0; index < chain.steps.length; index++) {
					const step: ChainStep = chain.steps[index];
					const state = stepStates[index];

					if (signal?.aborted) {
						state.status = "error";
						state.error = "Aborted before step started";
						state.startedAt = undefined;
						state.elapsedMs = 0;
						failed = true;
						aborted = true;
						failureMessage = state.error;
						updateWidget(generation);
						emitPartial();
						break;
					}

					const input = index === 0 ? task : previousOutput;
					const original = task;
					const resolvedModel = resolveModel(step.model, ctx.model);
					if (resolvedModel !== undefined) state.model = resolvedModel;
					state.status = "running";
					state.startedAt = Date.now();
					state.elapsedMs = 0;
					state.contextTokens = 0;
					state.output = undefined;
					state.error = undefined;

					updateWidget(generation);
					emitPartial();

					const result = await runStep({
						step,
						state,
						input,
						original,
						cwd: ctx.cwd,
						ctxModel: ctx.model,
						ctxThinking: ctx.thinkingLevel,
						signal,
						readSessionId: () => readSessionId(ctx),
						activeSupervisors,
						onWidgetUpdate: () => updateWidget(generation),
					});

					state.elapsedMs = Math.max(0, Date.now() - (state.startedAt ?? Date.now()));
					state.startedAt = undefined;
					state.output = result.output;

					if (result.usage !== undefined) {
						state.usage = cloneUsage(result.usage);
						if (result.provider && result.model) {
							try {
								pi.appendUsage({
									kind: "subagent",
									provider: result.provider,
									model: result.model,
									usage: cloneUsage(result.usage),
									note: `${chain.name}:${step.agent}`,
								});
							} catch {
								// Usage accounting must never fail the chain.
							}
						}
					}

					if (result.error) {
						const boundedError = truncateModelOutput(result.error);
						state.status = "error";
						state.error = boundedError;
						state.startedAt = undefined;
						failed = true;
						aborted = aborted || result.aborted || Boolean(signal?.aborted);
						failureMessage = boundedError;
						failureEvidence = result.output.trim();
						failureFullOutput = failureEvidence || result.stderr.trim() || undefined;
						updateWidget(generation);
						emitPartial();
						break;
					}

					state.status = "done";
					state.startedAt = undefined;
					previousOutput = result.output;
					lastOutput = result.output;
					updateWidget(generation);
					emitPartial();
				}
			} catch (error) {
				failed = true;
				const boundedError = truncateModelOutput(error instanceof Error ? error.message : String(error));
				failureMessage = boundedError;
				failureEvidence = "";
				failureFullOutput = boundedError;
				const runningState = stepStates.find((candidate) => candidate.status === "running");
				if (runningState) {
					runningState.status = "error";
					runningState.error = boundedError;
					runningState.startedAt = undefined;
				}
			} finally {
				elapsedMs = Math.max(0, Date.now() - startedAt);
				chainElapsedMs = elapsedMs;
				chainStartTime = null;
				stopTick();
				finalStatus = failed ? "error" : "done";
				finalDetails = snapshotDetails(
					chain,
					task,
					finalStatus,
					elapsedMs,
					failed ? failureFullOutput : lastOutput,
					failureMessage,
					stepStates,
				);

				text = composeChainOutput({
					chainName: chain.name,
					status: finalStatus,
					aborted,
					elapsedMs,
					lastOutput,
					steps: stepStates,
					failureMessage,
					failureEvidence,
				});

				if (sessionGeneration === generation && !shuttingDown) {
					updateWidget(generation);
				}
			}

			return {
				content: [{ type: "text", text }],
				details: finalDetails,
				...(failed ? { isError: true } : {}),
			};
		},
		renderCall(args, theme, context) {
			const task = typeof args?.task === "string" ? args.task : "";
			const chainName = activeChain?.name ?? (configState.status === "loaded" ? configState.config.chain.name : "?");
			return renderChainCall({ task, toolName: TOOL_NAME, chainName, expanded: context.expanded, theme });
		},
		renderResult(result, options, theme, context) {
			const chainName = activeChain?.name ?? (configState.status === "loaded" ? configState.config.chain.name : undefined);
			return renderChainResult({
				result,
				chainName,
				isError: context?.isError === true,
				expanded: options.expanded,
				isPartial: options.isPartial,
				theme,
			});
		},
	};

	pi.registerTool(tool);
}
