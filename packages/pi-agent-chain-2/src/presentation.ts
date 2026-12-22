import { type AgentToolResult, getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ChainConfigSource, ChainDef } from "./chain-config.js";
import { ctrlOHint, displayAgentName, formatElapsed, formatTokenPair, truncateModelOutput } from "./format.js";
import type { RunChainDetails, StepStatus } from "./run-state.js";

export interface WidgetStepState {
	status: StepStatus;
	displayName: string;
	contextTokens: number;
	elapsedMs: number;
}

export interface BuildWidgetLinesInput {
	chain: ChainDef | null;
	source?: ChainConfigSource;
	totalElapsedMs: number;
	stepStates: readonly WidgetStepState[];
	parentContextWindow: number;
	width: number;
	theme: Theme;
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

export function buildWidgetLines(input: BuildWidgetLinesInput): string[] {
	const { chain, source, totalElapsedMs, stepStates, parentContextWindow, width, theme } = input;
	if (!chain) return [truncateToWidth(theme.fg("dim", "No active chain"), width)];
	const headerName = source !== undefined ? `${chain.name} (${source})` : chain.name;
	const header = `${theme.fg("accent", theme.bold(headerName))} ${theme.fg("dim", formatElapsed(totalElapsedMs))}`;
	const lines = [truncateToWidth(header, width)];
	const cells =
		stepStates.length === 0
			? chain.steps.map((step) => `${statusBullet("pending", theme)} ${displayAgentName(step.agentDef.name)}`)
			: stepStates.map((state) => {
					const bullet = statusBullet(state.status, theme);
					const label = `${bullet} ${state.displayName}`;
					if (state.status === "pending") return label;
					const tokens = theme.fg("dim", formatTokenPair(state.contextTokens, parentContextWindow));
					const elapsed = theme.fg("dim", formatElapsed(state.elapsedMs));
					return `${label} ${tokens} ${elapsed}`;
				});
	if (cells.length > 0) {
		lines.push(truncateToWidth(cells.join(theme.fg("muted", " │ ")), width));
	}
	return lines;
}

const COLLAPSED_RESULT_CHARS = 8000;
const EXPANDED_RESULT_CHARS = 30000;

function truncatePanelOutput(output: string, maxChars: number, expanded: boolean): { text: string; truncated: boolean } {
	if (output.length <= maxChars) return { text: output, truncated: false };
	const notice = expanded
		? `… [truncated; showing first ${maxChars} characters]`
		: "… [truncated in panel; expand for more output]";
	return {
		text: `${output.slice(0, maxChars)}\n\n${notice}`,
		truncated: true,
	};
}

export interface ChainCallRenderInput {
	task: string;
	toolName: string;
	chainName: string;
	expanded: boolean;
	theme: Theme;
}

export interface ChainResultRenderInput {
	result: AgentToolResult<RunChainDetails>;
	chainName: string | undefined;
	isError: boolean;
	expanded: boolean;
	isPartial: boolean;
	theme: Theme;
}

export function getResultText(result: AgentToolResult<RunChainDetails> | undefined): string {
	if (!result || !Array.isArray(result.content)) return "";
	const parts: string[] = [];
	for (const item of result.content) {
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

export function renderChainCall(input: ChainCallRenderInput): Component {
	const { task, toolName, chainName, expanded, theme } = input;
	const title = `${theme.fg("toolTitle", theme.bold(`${toolName} `))}${theme.fg("accent", chainName)}`;
	const hint = ctrlOHint(theme, expanded ? "collapse" : "full prompt");
	return {
		invalidate() {},
		render(width: number): readonly string[] {
			const hintWidth = visibleWidth(hint);
			const hintLine = `${" ".repeat(Math.max(0, width - hintWidth))}${truncateToWidth(hint, width)}`;
			if (expanded) {
				const prompt = new Text(theme.fg("muted", task || "(empty)"), 0, 0);
				return [
					truncateToWidth(title, width),
					hintLine,
					truncateToWidth(theme.fg("dim", "Task prompt:"), width),
					"",
					...prompt.render(width).map((line) => truncateToWidth(line, width)),
				];
			}
			const previewTask = task.replace(/\s+/g, " ");
			const preview = previewTask.length > 60 ? `${previewTask.slice(0, 57)}...` : previewTask;
			const header = `${title}${theme.fg("dim", " — ")}${theme.fg("muted", preview)}`;
			return [truncateToWidth(header, width), hintLine];
		},
	};
}

export function renderChainResult(input: ChainResultRenderInput): Component {
	const { result, isError: hostIsError, expanded, isPartial, theme } = input;
	const details = result.details as RunChainDetails | undefined;
	const isError = result.isError === true || hostIsError === true || details?.status === "error";
	if (isError) {
		const chainName = details?.chain ?? input.chainName ?? "chain";
		const header = `${theme.fg("error", `✗ ${chainName}`)}${theme.fg("dim", " error")}`;
		const errorMessage = (details?.error ?? "").trim();
		const fallbackText = getResultText(result).trim();
		const message = errorMessage || fallbackText;
		return {
			invalidate() {},
			render(width: number): readonly string[] {
				const lines = [truncateToWidth(header, width)];
				if (message) {
					const bounded = truncateModelOutput(message);
					const errorText = bounded.startsWith("Error:") ? bounded : `Error: ${bounded}`;
					const errorComponent = new Text(theme.fg("error", errorText), 0, 0);
					for (const line of errorComponent.render(width)) lines.push(truncateToWidth(line, width));
				}
				return lines;
			},
		};
	}
	if (!details || isPartial || details.status !== "done") {
		return {
			invalidate() {},
			render(): readonly string[] {
				return [];
			},
		};
	}
	const chainName = details.chain ?? input.chainName ?? "chain";
	const elapsedSeconds =
		typeof details.elapsedMs === "number" && Number.isFinite(details.elapsedMs) && details.elapsedMs >= 0
			? Math.round(details.elapsedMs / 1000)
			: 0;
	const header = `${theme.fg("success", `✓ ${chainName}`)}${theme.fg("dim", ` ${elapsedSeconds}s`)}`;
	const output = (details.fullOutput ?? "").trim();
	return {
		invalidate() {},
		render(width: number): readonly string[] {
			const lines = [truncateToWidth(header, width)];
			if (!output) return lines;

			const maxChars = expanded ? EXPANDED_RESULT_CHARS : COLLAPSED_RESULT_CHARS;
			const { text, truncated } = truncatePanelOutput(output, maxChars, expanded);
			const markdown = new Markdown(text, 0, 0, getMarkdownTheme(), {
				color: (content: string) => theme.fg("muted", content),
			});

			lines.push(truncateToWidth(theme.fg("dim", "Final output:"), width));
			for (const line of markdown.render(width)) lines.push(truncateToWidth(line, width));
			if (!expanded && truncated) {
				lines.push(truncateToWidth(ctrlOHint(theme, "show more output"), width));
			}
			return lines;
		},
	};
}

export function buildChainSystemPrompt(chain: ChainDef): string {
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
