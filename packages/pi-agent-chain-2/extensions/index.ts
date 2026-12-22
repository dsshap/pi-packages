import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentToolResult,
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, Text, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type ChainDef, type ChainStep, loadChainConfig, type ParsedChain } from "../src/chain-config.js";
import { buildSpawnArgs, resolveModel, resolvePiInvocation } from "../src/spawn-args.js";

const BUNDLED_AGENTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "agents");
const TOOL_NAME = "run_chain";
const WIDGET_KEY = "agent-chain";
const GRACE_PERIOD_MS = 2000;
const TICK_INTERVAL_MS = 1000;
const MODEL_OUTPUT_MAX_CHARS = 8000;
const MAX_STDERR_CHARS = 8000;
const STREAM_TAIL_MAX_CHARS = 400;
const WIDGET_THROTTLE_MS = 75;

type LoadedChainConfig = ParsedChain & { sourcePath: string };
type StepStatus = "pending" | "running" | "done" | "error";

interface StepUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean;
	};
}

interface StepState {
	agent: string;
	displayName: string;
	model?: string;
	status: StepStatus;
	elapsedMs: number;
	startedAt?: number;
	lastWork?: string;
	output?: string;
	error?: string;
	usage?: StepUsage;
}

interface StepDetails {
	agent: string;
	model?: string;
	status: StepStatus;
	elapsedMs: number;
	output?: string;
	error?: string;
	usage?: StepUsage;
}

interface RunChainDetails {
	chain?: string;
	task?: string;
	status: "running" | "done" | "error";
	elapsedMs?: number;
	fullOutput?: string;
	error?: string;
	steps: StepDetails[];
}

type ConfigState =
	| { status: "unloaded" }
	| { status: "loaded"; config: LoadedChainConfig; cwd: string }
	| { status: "error"; message: string; cwd: string };

type ChildExitCause = "user" | "shutdown" | "normal" | "spawn_error";

interface ChildExitReason {
	cause: ChildExitCause;
	exitCode: number;
	message?: string;
}

interface ChildSupervisor {
	waitForExit(): Promise<ChildExitReason>;
	terminate(cause: "user" | "shutdown"): void;
	dispose(): void;
}

const CHAIN_TOOL_PARAMETERS = Type.Object({
	task: Type.String({ description: "Task to run through the configured agent chain." }),
});

function displayAgentName(name: string): string {
	return name
		.split(/[-_]+/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}

function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s";
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) return `${seconds}s`;
	return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
}

function truncateModelOutput(text: string): string {
	const notice = "\n\n... [truncated]";
	if (text.length <= MODEL_OUTPUT_MAX_CHARS) return text;
	return text.slice(0, MODEL_OUTPUT_MAX_CHARS - notice.length) + notice;
}

function lastNonEmptyLine(text: string): string {
	let end = text.length;
	while (end > 0) {
		const newlineIndex = text.lastIndexOf("\n", end - 1);
		const start = newlineIndex + 1;
		const line = text.slice(start, end).trim();
		if (line) return line;
		if (newlineIndex < 0) break;
		end = newlineIndex;
	}
	return "";
}

function streamTailFromText(text: string): string {
	const newlineIndex = text.lastIndexOf("\n");
	const segment = newlineIndex >= 0 ? text.slice(newlineIndex + 1) : text;
	return segment.length > STREAM_TAIL_MAX_CHARS ? segment.slice(segment.length - STREAM_TAIL_MAX_CHARS) : segment;
}

function extractAssistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function createEmptyUsage(): StepUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function cloneUsage(usage: StepUsage): StepUsage {
	return { ...usage, cost: { ...usage.cost } };
}

function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addOptionalUsageNumber(acc: StepUsage, key: "cacheWrite1h" | "reasoning" | "imageOutput", value: unknown): void {
	if (typeof value === "number" && Number.isFinite(value)) {
		acc[key] = (acc[key] ?? 0) + value;
	}
}

function addUsage(acc: StepUsage, usage: unknown): StepUsage {
	if (!usage || typeof usage !== "object") return acc;
	const record = usage as Record<string, unknown>;
	acc.input += finiteNumber(record.input);
	acc.output += finiteNumber(record.output);
	acc.cacheRead += finiteNumber(record.cacheRead);
	acc.cacheWrite += finiteNumber(record.cacheWrite);
	acc.totalTokens += finiteNumber(record.totalTokens);
	addOptionalUsageNumber(acc, "cacheWrite1h", record.cacheWrite1h);
	addOptionalUsageNumber(acc, "reasoning", record.reasoning);
	addOptionalUsageNumber(acc, "imageOutput", record.imageOutput);
	const cost = record.cost && typeof record.cost === "object" ? (record.cost as Record<string, unknown>) : {};
	acc.cost.input += finiteNumber(cost.input);
	acc.cost.output += finiteNumber(cost.output);
	acc.cost.cacheRead += finiteNumber(cost.cacheRead);
	acc.cost.cacheWrite += finiteNumber(cost.cacheWrite);
	acc.cost.total += finiteNumber(cost.total);
	const totalFromProvider = typeof cost.totalFromProvider === "boolean" ? cost.totalFromProvider : false;
	acc.cost.totalFromProvider =
		acc.cost.totalFromProvider === undefined ? totalFromProvider : acc.cost.totalFromProvider && totalFromProvider;
	return acc;
}

function snapshotDetails(
	chain: ChainDef | null,
	task: string,
	status: RunChainDetails["status"],
	elapsedMs: number | undefined,
	fullOutput: string | undefined,
	error: string | undefined,
	steps: StepState[],
): RunChainDetails {
	const details: RunChainDetails = {
		status,
		steps: steps.map((step) => {
			const stepDetails: StepDetails = {
				agent: step.agent,
				status: step.status,
				elapsedMs: step.elapsedMs,
			};
			if (step.model !== undefined) stepDetails.model = step.model;
			if (step.output !== undefined) stepDetails.output = step.output;
			if (step.error !== undefined) stepDetails.error = truncateModelOutput(step.error);
			if (step.usage !== undefined) stepDetails.usage = cloneUsage(step.usage);
			return stepDetails;
		}),
	};
	if (chain) details.chain = chain.name;
	details.task = task;
	if (elapsedMs !== undefined) details.elapsedMs = elapsedMs;
	if (fullOutput !== undefined) details.fullOutput = fullOutput;
	if (error !== undefined) details.error = truncateModelOutput(error);
	return details;
}

function buildChainSystemPrompt(chain: ChainDef): string {
	const lines: string[] = [`## Agent Chain: ${chain.name}`];
	if (chain.description.trim() !== "") lines.push(chain.description);
	lines.push("");
	const flow = chain.steps.map((step) => displayAgentName(step.agentDef.name)).join(" → ");
	lines.push(`Flow: ${flow}`);
	lines.push("");
	chain.steps.forEach((step, index) => {
		const description = step.agentDef.description.trim();
		const suffix = description ? ` — ${description}` : "";
		lines.push(`${index + 1}. **${displayAgentName(step.agentDef.name)}**${suffix}`);
	});
	const orchestratorBody = chain.orchestratorAgent?.body?.trim();
	if (orchestratorBody) lines.push("", orchestratorBody);
	return lines.join("\n");
}

function statusBullet(status: StepStatus, theme: Theme): string {
	switch (status) {
		case "pending":
			return theme.fg("dim", "◇");
		case "running":
			return theme.fg("accent", "◆");
		case "done":
			return theme.fg("success", "◆");
		case "error":
			return theme.fg("error", "◆");
	}
}

function createJsonLineParser(onEvent: (event: JsonAgentSessionEvent) => void): { push(chunk: string): void; flush(): void } {
	let buffer = "";
	const parseLine = (line: string) => {
		const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (normalized.trim() === "") return;
		try {
			onEvent(JSON.parse(normalized) as JsonAgentSessionEvent);
		} catch {
			// Ignore malformed lines from the child stdout stream.
		}
	};
	return {
		push(chunk: string) {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) parseLine(line);
		},
		flush() {
			if (buffer.length > 0) {
				const remaining = buffer;
				buffer = "";
				parseLine(remaining);
			}
		},
	};
}

function createCachedLinesComponent(key: string, build: (width: number) => string[]): Component {
	let lastWidth = -1;
	let lastKey = "";
	let cachedLines: string[] = [];
	return {
		invalidate() {
			lastWidth = -1;
			lastKey = "";
			cachedLines = [];
		},
		render(width: number): readonly string[] {
			if (width !== lastWidth || key !== lastKey) {
				lastWidth = width;
				lastKey = key;
				cachedLines = build(width);
			}
			return [...cachedLines];
		},
	};
}

function getResultText(result: AgentToolResult<RunChainDetails>): string {
	if (!result || !Array.isArray(result.content)) return "";
	const parts: string[] = [];
	for (const item of result.content) {
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

function renderMarkdownOutput(text: string, width: number, theme: Theme): readonly string[] {
	try {
		const markdown = new Markdown(text, 0, 0, getMarkdownTheme(), {
			color: (content: string) => theme.fg("muted", content),
		});
		return markdown.render(width);
	} catch {
		return new Text(text, 0, 0).render(width);
	}
}

// ── Child supervisor ─────────────────────────────────────────

function superviseChild(proc: ChildProcess, opts: { gracePeriodMs: number; signal?: AbortSignal | undefined }): ChildSupervisor {
	let triggeredCause: ChildExitCause | null = null;
	let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
	let resolved = false;
	const detachers: Array<() => void> = [];

	let resolveExit!: (reason: ChildExitReason) => void;
	const exitPromise = new Promise<ChildExitReason>((resolvePromise) => {
		resolveExit = resolvePromise;
	});

	const runDetachers = () => {
		while (detachers.length > 0) {
			const detach = detachers.pop();
			try {
				detach?.();
			} catch {
				// Best-effort cleanup.
			}
		}
	};

	const terminate = (cause: "user" | "shutdown"): void => {
		if (resolved || triggeredCause !== null) return;
		triggeredCause = cause;
		try {
			proc.kill("SIGTERM");
		} catch {
			// Child may already be gone.
		}
		sigkillTimer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Child may already be gone.
			}
		}, opts.gracePeriodMs);
	};

	const finalize = (reason: ChildExitReason): void => {
		if (resolved) return;
		resolved = true;
		if (sigkillTimer !== undefined) {
			clearTimeout(sigkillTimer);
			sigkillTimer = undefined;
		}
		runDetachers();
		resolveExit(reason);
	};

	const onClose = (code: number | null) => {
		finalize({ cause: triggeredCause ?? "normal", exitCode: code ?? 1 });
	};
	const onError = (err: Error) => {
		finalize({ cause: "spawn_error", exitCode: 1, message: err.message });
	};

	proc.on("close", onClose);
	proc.on("error", onError);
	detachers.push(() => proc.off("close", onClose));
	detachers.push(() => proc.off("error", onError));

	if (opts.signal) {
		const signal = opts.signal;
		if (signal.aborted) {
			terminate("user");
		} else {
			const onAbort = () => terminate("user");
			signal.addEventListener("abort", onAbort, { once: true });
			detachers.push(() => signal.removeEventListener("abort", onAbort));
		}
	}

	return {
		waitForExit: () => exitPromise,
		terminate,
		dispose: () => {
			if (sigkillTimer !== undefined) {
				clearTimeout(sigkillTimer);
				sigkillTimer = undefined;
			}
			runDetachers();
		},
	};
}

// Exported for unit tests — NOT public API.
export const _supervisorInternals = { superviseChild };

export default function extension(pi: ExtensionAPI) {
	let configState: ConfigState = { status: "unloaded" };
	let widgetCtx: ExtensionContext | null = null;
	let pushUpdate: (() => void) | null = null;
	let activeChain: ChainDef | null = null;
	let stepStates: StepState[] = [];
	let chainStartTime: number | null = null;
	let chainElapsedMs: number | null = null;
	let chainTickTimer: ReturnType<typeof setInterval> | null = null;
	let pendingWidgetTimer: ReturnType<typeof setTimeout> | null = null;
	const activeSupervisors = new Set<ChildSupervisor>();
	let shuttingDown = false;
	let sessionGeneration = 0;

	function currentTotalElapsed(): number {
		if (chainStartTime === null) return chainElapsedMs ?? 0;
		if (chainElapsedMs !== null) return chainElapsedMs;
		return Math.max(0, Date.now() - chainStartTime);
	}

	function clearPendingWidgetUpdate(): void {
		if (pendingWidgetTimer !== null) {
			clearTimeout(pendingWidgetTimer);
			pendingWidgetTimer = null;
		}
	}

	function stopTick(): void {
		if (chainTickTimer !== null) {
			clearInterval(chainTickTimer);
			chainTickTimer = null;
		}
		clearPendingWidgetUpdate();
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

	function scheduleWidgetUpdate(generation?: number): void {
		if (shuttingDown || !widgetCtx) return;
		if (generation !== undefined && sessionGeneration !== generation) return;
		if (pendingWidgetTimer !== null) return;
		pendingWidgetTimer = setTimeout(() => {
			pendingWidgetTimer = null;
			updateWidget(generation);
		}, WIDGET_THROTTLE_MS);
	}
	function setChainStatus(text: string, generation?: number): void {
		if (shuttingDown || !widgetCtx) return;
		if (generation !== undefined && sessionGeneration !== generation) return;
		widgetCtx.ui.setStatus(WIDGET_KEY, text);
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
		const chain = activeChain ?? (configState.status === "loaded" ? configState.config.chain : null);
		const parts = [chain?.name ?? ""];
		if (chainElapsedMs !== null) {
			parts.push(`frozen:${chainElapsedMs}`);
		} else if (chainStartTime !== null) {
			parts.push(`live:${currentTotalElapsed()}`);
		}
		for (const state of stepStates) {
			const liveElapsed =
				state.status === "running" && state.startedAt !== undefined ? Math.max(0, Date.now() - state.startedAt) : state.elapsedMs;
			parts.push(`${state.status}:${state.agent}:${state.displayName}:${liveElapsed}:${state.lastWork ?? ""}`);
		}
		return parts.join("|");
	}

	function buildWidgetLines(width: number, theme: Theme): string[] {
		const chain = activeChain ?? (configState.status === "loaded" ? configState.config.chain : null);
		if (!chain) return [truncateToWidth(theme.fg("dim", "No active chain"), width)];
		const totalElapsed = currentTotalElapsed();
		const header = `${theme.fg("accent", theme.bold(chain.name))} ${theme.fg("dim", formatElapsed(totalElapsed))}`;
		const lines = [truncateToWidth(header, width)];
		for (const state of stepStates) {
			const bullet = statusBullet(state.status, theme);
			const liveElapsed =
				state.status === "running" && state.startedAt !== undefined ? Math.max(0, Date.now() - state.startedAt) : state.elapsedMs;
			const elapsed = state.status === "pending" ? "" : formatElapsed(liveElapsed);
			const label = `${bullet} ${state.displayName}`;
			const elapsedStyled = theme.fg("dim", elapsed);
			const elapsedWidth = visibleWidth(elapsedStyled);
			const maxWorkWidth = width - visibleWidth(label) - elapsedWidth - 3;
			let line = label;
			if (state.lastWork && maxWorkWidth >= 8) {
				const work = truncateToWidth(state.lastWork.replace(/\s+/g, " ").trim(), maxWorkWidth);
				line = `${label} ${theme.fg("dim", work)}`;
			}
			const padding = Math.max(1, width - visibleWidth(line) - elapsedWidth);
			line = `${line}${" ".repeat(padding)}${elapsedStyled}`;
			lines.push(truncateToWidth(line, width));
		}
		return lines;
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
		pushUpdate = null;
		widgetCtx = ctx;
		ctx.ui.setStatus(WIDGET_KEY, undefined);
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		try {
			const config = loadConfigForContext(ctx, { force: true });
			ctx.ui.setStatus(WIDGET_KEY, `Chain: ${config.chain.name} (${config.chain.steps.length} steps)`);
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
		ctx.ui.setStatus(WIDGET_KEY, undefined);
		pushUpdate = null;
		widgetCtx = null;
		activeChain = null;
		stepStates = [];
		chainStartTime = null;
		chainElapsedMs = null;
		configState = { status: "unloaded" };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (configState.status !== "loaded" || configState.cwd !== ctx.cwd) return;
		const block = buildChainSystemPrompt(configState.config.chain);
		event.systemPromptOptions.sections[WIDGET_KEY] = block;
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

			activeChain = chain;
			stepStates = chain.steps.map((step): StepState => {
				const state: StepState = {
					agent: step.agentDef.name,
					displayName: displayAgentName(step.agentDef.name),
					status: "pending",
					elapsedMs: 0,
				};
				const model = resolveModel(step.model, ctx.model);
				if (model !== undefined) state.model = model;
				return state;
			});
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
				setChainStatus(`Chain: ${chain.name} — 0/${stepStates.length}`, generation);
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
					state.lastWork = undefined;
					state.output = undefined;
					state.error = undefined;

					updateWidget(generation);
					setChainStatus(`Chain: ${chain.name} — step ${index + 1}/${chain.steps.length}: ${state.displayName}`, generation);
					emitPartial();

					let stepError: string | undefined;
					let stepAborted = false;
					let stepOutput = "";
					let stderr = "";
					let lastAssistantText = "";
					const streamedChunks: string[] = [];
					let streamedTail = "";
					let latestProvider: string | undefined;
					let latestModel: string | undefined;
					let latestStopReason: string | undefined;
					let latestErrorMessage: string | undefined;
					let hasUsage = false;
					const aggregatedUsage = createEmptyUsage();

					const updateLastWorkFromTail = () => {
						const candidate = lastNonEmptyLine(streamedTail);
						if (candidate && candidate !== state.lastWork) {
							state.lastWork = candidate;
							scheduleWidgetUpdate(generation);
						}
					};

					const handleEvent = (event: JsonAgentSessionEvent) => {
						switch (event.type) {
							case "message_start": {
								const message = event.message as { role?: string };
								if (message.role === "assistant") {
									streamedChunks.length = 0;
									streamedTail = "";
									state.lastWork = undefined;
									updateWidget(generation);
								}
								break;
							}
							case "message_update": {
								const assistantEvent = event.assistantMessageEvent;
								if (assistantEvent.type === "text_delta") {
									const delta = assistantEvent.delta ?? "";
									if (delta) {
										streamedChunks.push(delta);
										const lastNewline = delta.lastIndexOf("\n");
										streamedTail = lastNewline >= 0 ? delta.slice(lastNewline + 1) : streamedTail + delta;
										if (streamedTail.length > STREAM_TAIL_MAX_CHARS) {
											streamedTail = streamedTail.slice(streamedTail.length - STREAM_TAIL_MAX_CHARS);
										}
										updateLastWorkFromTail();
									}
								} else if (assistantEvent.type === "text_end") {
									const content = assistantEvent.content ?? "";
									streamedChunks.length = 0;
									if (content) streamedChunks.push(content);
									streamedTail = streamTailFromText(content);
									const candidate = lastNonEmptyLine(content);
									if (candidate && candidate !== state.lastWork) {
										state.lastWork = candidate;
										scheduleWidgetUpdate(generation);
									}
								}
								break;
							}
							case "tool_execution_start": {
								if (typeof event.toolName === "string" && event.toolName.length > 0 && state.lastWork !== event.toolName) {
									state.lastWork = event.toolName;
									scheduleWidgetUpdate(generation);
								}
								break;
							}
							case "message_end": {
								const message = event.message as {
									role?: string;
									content?: unknown;
									usage?: unknown;
									provider?: unknown;
									model?: unknown;
									stopReason?: unknown;
									errorMessage?: unknown;
								};
								if (message.role === "assistant") {
									const messageText = extractAssistantText(message);
									if (messageText) lastAssistantText = messageText;
									if (message.usage && typeof message.usage === "object") {
										addUsage(aggregatedUsage, message.usage);
										hasUsage = true;
									}
									if (typeof message.provider === "string" && message.provider.length > 0) {
										latestProvider = message.provider;
									}
									if (typeof message.model === "string" && message.model.length > 0) {
										latestModel = message.model;
									}
									if (state.model === undefined && latestProvider && latestModel) {
										state.model = `${latestProvider}/${latestModel}`;
									}
									if (typeof message.stopReason === "string") latestStopReason = message.stopReason;
									if (typeof message.errorMessage === "string") latestErrorMessage = message.errorMessage;
									updateWidget(generation);
								}
								break;
							}
						}
					};

					let supervisor: ChildSupervisor | null = null;
					let tempDir: string | null = null;
					try {
						tempDir = mkdtempSync(join(tmpdir(), "pi-agent-chain-2-"));
						const promptFilePath = join(tempDir, "system-prompt.md");
						writeFileSync(promptFilePath, step.agentDef.body, { encoding: "utf8", mode: 0o600 });
						const args = buildSpawnArgs({
							step,
							promptFilePath,
							input,
							original,
							sessionId: readSessionId(ctx),
							ctxModel: ctx.model,
							ctxThinking: ctx.thinkingLevel,
						});
						const invocation = resolvePiInvocation(args);
						const proc = spawn(invocation.command, invocation.args, {
							cwd: ctx.cwd,
							shell: false,
							stdio: ["ignore", "pipe", "pipe"],
							env: { ...process.env },
						});
						supervisor = superviseChild(proc, { gracePeriodMs: GRACE_PERIOD_MS, signal });
						activeSupervisors.add(supervisor);

						const parser = createJsonLineParser(handleEvent);
						if (proc.stdout) {
							proc.stdout.setEncoding("utf8");
							proc.stdout.on("data", (chunk: string | Buffer) => {
								const chunkText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
								parser.push(chunkText);
							});
							proc.stdout.on("end", () => parser.flush());
						}
						if (proc.stderr) {
							proc.stderr.setEncoding("utf8");
							proc.stderr.on("data", (chunk: string | Buffer) => {
								const chunkText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
								if (stderr.length < MAX_STDERR_CHARS) {
									stderr += chunkText.slice(0, MAX_STDERR_CHARS - stderr.length);
								}
							});
						}

						const exit = await supervisor.waitForExit();
						parser.flush();
						stepOutput = lastAssistantText || streamedChunks.join("");

						if (exit.cause === "spawn_error") {
							stepError = truncateModelOutput(`Error spawning agent: ${exit.message ?? "unknown"}`);
						} else if (exit.cause === "user" || exit.cause === "shutdown") {
							stepAborted = true;
							stepError = exit.cause === "user" ? "Aborted by user" : "Aborted due to session shutdown";
						} else if (exit.exitCode !== 0) {
							const stderrText = stderr.trim();
							stepError = `Agent exited with code ${exit.exitCode}${stderrText ? `: ${truncateModelOutput(stderrText)}` : ""}`;
						} else if (latestStopReason === "error" || latestStopReason === "aborted") {
							stepAborted = latestStopReason === "aborted";
							stepError = truncateModelOutput(
								latestErrorMessage || (latestStopReason === "aborted" ? "Agent aborted" : "Agent reported an error"),
							);
						}
					} catch (error) {
						stepError = truncateModelOutput(error instanceof Error ? error.message : String(error));
					} finally {
						if (supervisor) {
							activeSupervisors.delete(supervisor);
							supervisor.dispose();
						}
						if (tempDir) {
							try {
								rmSync(tempDir, { recursive: true, force: true });
							} catch {
								// Best-effort cleanup.
							}
						}
					}

					state.elapsedMs = Math.max(0, Date.now() - (state.startedAt ?? Date.now()));
					state.startedAt = undefined;
					state.output = stepOutput;

					if (hasUsage) {
						state.usage = cloneUsage(aggregatedUsage);
						if (latestProvider && latestModel) {
							try {
								pi.appendUsage({
									kind: "subagent",
									provider: latestProvider,
									model: latestModel,
									usage: cloneUsage(aggregatedUsage),
									note: `${chain.name}:${step.agent}`,
								});
							} catch {
								// Usage accounting must never fail the chain.
							}
						}
					}

					if (stepError) {
						const boundedError = truncateModelOutput(stepError);
						state.status = "error";
						state.error = boundedError;
						state.startedAt = undefined;
						failed = true;
						aborted = aborted || stepAborted || Boolean(signal?.aborted);
						failureMessage = boundedError;
						failureEvidence = stepOutput.trim();
						failureFullOutput = failureEvidence || stderr.trim() || undefined;
						updateWidget(generation);
						emitPartial();
						break;
					}

					state.status = "done";
					state.startedAt = undefined;
					previousOutput = stepOutput;
					lastOutput = stepOutput;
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

				const abortedSuffix = aborted ? " (aborted)" : "";
				const summary = `[chain:${chain.name}] ${finalStatus}${abortedSuffix} in ${Math.round(elapsedMs / 1000)}s`;
				let composed = summary;
				if (finalStatus === "done") {
					composed = `${summary}\n\n${lastOutput}`;
				} else {
					const failingIndex = stepStates.findIndex((state) => state.status === "error");
					const failing = failingIndex >= 0 ? stepStates[failingIndex] : undefined;
					if (failing) composed += `\n\nFailed at step: ${failing.displayName} (${failing.agent})`;
					if (failureMessage) composed += `\nError: ${truncateModelOutput(failureMessage)}`;
					const evidence = failureEvidence.trim();
					if (evidence && evidence !== (failureMessage ?? "").trim() && !(failureMessage ?? "").includes(evidence)) {
						composed += `\n\n${truncateModelOutput(evidence)}`;
					}
				}
				text = truncateModelOutput(composed);

				if (sessionGeneration === generation && !shuttingDown) {
					updateWidget(generation);
					if (widgetCtx) {
						widgetCtx.ui.setStatus(WIDGET_KEY, `Chain: ${chain.name} — ${finalStatus} in ${formatElapsed(elapsedMs)}`);
					}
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
			const title = `${theme.fg("toolTitle", theme.bold(TOOL_NAME))} ${theme.fg("accent", chainName)}`;
			return {
				invalidate() {},
				render(width: number): readonly string[] {
					if (context.expanded) {
						const lines = [truncateToWidth(title, width)];
						const taskText = new Text(theme.fg("muted", task || "(empty)"), 0, 0);
						for (const line of taskText.render(width)) lines.push(truncateToWidth(line, width));
						return lines;
					}
					const preview = task.length > 60 ? `${task.slice(0, 57)}...` : task;
					return [truncateToWidth(`${title}${theme.fg("dim", " — ")}${theme.fg("muted", preview)}`, width)];
				},
			};
		},
		renderResult(result, options, theme) {
			const details = result.details as RunChainDetails | undefined;
			const fallbackText = getResultText(result);
			if (!details) return new Text(fallbackText, 0, 0);

			if (options.isPartial || details.status === "running") {
				const key = `partial|${details.chain ?? ""}|${details.elapsedMs ?? ""}|${JSON.stringify(details.steps ?? [])}`;
				return createCachedLinesComponent(key, (width) => {
					const chainName = details.chain ?? "chain";
					const elapsed = details.elapsedMs !== undefined ? ` ${formatElapsed(details.elapsedMs)}` : "";
					const header = `${theme.fg("accent", `◆ ${chainName}`)}${theme.fg("dim", ` running${elapsed}`)}`;
					const lines = [truncateToWidth(header, width)];
					const steps = Array.isArray(details.steps) ? details.steps : [];
					for (const step of steps) {
						const bullet = statusBullet(step.status, theme);
						const label = `${bullet} ${displayAgentName(step.agent)}`;
						const elapsedText = step.status === "pending" ? "" : formatElapsed(step.elapsedMs);
						const elapsedStyled = theme.fg("dim", elapsedText);
						const padding = Math.max(1, width - visibleWidth(label) - visibleWidth(elapsedStyled));
						lines.push(truncateToWidth(`${label}${" ".repeat(padding)}${elapsedStyled}`, width));
					}
					return lines;
				});
			}

			const key = `final|${details.status}|${details.chain ?? ""}|${details.elapsedMs ?? ""}|${details.error ?? ""}|${details.fullOutput ?? ""}|${options.expanded ? "1" : "0"}`;
			return createCachedLinesComponent(key, (width) => {
				const done = details.status === "done";
				const color = done ? "success" : "error";
				const icon = done ? "✓" : "✗";
				const statusLabel = done ? "done" : "error";
				const chainName = details.chain ?? "chain";
				const header = `${theme.fg(color, `${icon} ${chainName}`)}${theme.fg("dim", ` ${statusLabel} ${formatElapsed(details.elapsedMs ?? 0)}`)}`;
				const lines = [truncateToWidth(header, width)];
				if (options.expanded && Array.isArray(details.steps) && details.steps.length > 0) {
					for (const step of details.steps) {
						const bullet = statusBullet(step.status, theme);
						const label = `${bullet} ${displayAgentName(step.agent)} ${theme.fg("dim", formatElapsed(step.elapsedMs))}`;
						lines.push(truncateToWidth(label, width));
					}
				}
				const errorText = (details.error ?? "").trim();
				if (errorText) {
					const boundedError = truncateModelOutput(errorText);
					const errorComponent = new Text(theme.fg("error", `Error: ${boundedError}`), 0, 0);
					for (const line of errorComponent.render(width)) lines.push(truncateToWidth(line, width));
				}
				const output = (details.fullOutput ?? "").trim();
				if (output && output !== errorText && !errorText.includes(output)) {
					lines.push(truncateToWidth(theme.fg("dim", "Final output:"), width));
					const truncated = truncateModelOutput(output);
					const rendered =
						truncated.length <= 500 ? new Text(truncated, 0, 0).render(width) : renderMarkdownOutput(truncated, width, theme);
					for (const line of rendered) lines.push(truncateToWidth(line, width));
				}
				return lines;
			});
		},
	};

	pi.registerTool(tool);
}
