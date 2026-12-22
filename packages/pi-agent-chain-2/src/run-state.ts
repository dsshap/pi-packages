import type { ChainDef } from "./chain-config.js";
import { displayAgentName, truncateModelOutput } from "./format.js";
import { type ModelRef, resolveModel } from "./spawn-args.js";

export interface StepUsage {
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

export function createEmptyUsage(): StepUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function cloneUsage(usage: StepUsage): StepUsage {
	return { ...usage, cost: { ...usage.cost } };
}

export function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function addOptionalUsageNumber(acc: StepUsage, key: "cacheWrite1h" | "reasoning" | "imageOutput", value: unknown): void {
	if (typeof value === "number" && Number.isFinite(value)) {
		acc[key] = (acc[key] ?? 0) + value;
	}
}

export function addUsage(acc: StepUsage, usage: unknown): StepUsage {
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

export function contextTokensFromUsage(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const record = usage as Record<string, unknown>;
	return finiteNumber(record.input) + finiteNumber(record.cacheRead) + finiteNumber(record.cacheWrite);
}

export type StepStatus = "pending" | "running" | "done" | "error";

export interface StepState {
	agent: string;
	displayName: string;
	model?: string;
	status: StepStatus;
	elapsedMs: number;
	startedAt?: number;
	contextTokens: number;
	output?: string;
	error?: string;
	usage?: StepUsage;
}

export interface StepDetails {
	agent: string;
	model?: string;
	status: StepStatus;
	elapsedMs: number;
	contextTokens: number;
	output?: string;
	error?: string;
	usage?: StepUsage;
}

export interface RunChainDetails {
	chain?: string;
	task?: string;
	status: "running" | "done" | "error";
	elapsedMs?: number;
	fullOutput?: string;
	error?: string;
	steps: StepDetails[];
}

export interface ComposeChainOutputInput {
	chainName: string;
	status: "done" | "error";
	aborted: boolean;
	elapsedMs: number;
	lastOutput: string;
	steps: StepState[];
	failureMessage?: string;
	failureEvidence: string;
}

export function createStepStates(chain: ChainDef, ctxModel?: ModelRef): StepState[] {
	return chain.steps.map((step): StepState => {
		const state: StepState = {
			agent: step.agentDef.name,
			displayName: displayAgentName(step.agentDef.name),
			status: "pending",
			elapsedMs: 0,
			contextTokens: 0,
		};
		const model = resolveModel(step.model, ctxModel);
		if (model !== undefined) state.model = model;
		return state;
	});
}

export function snapshotDetails(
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
				contextTokens: step.contextTokens,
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

export function composeChainOutput(input: ComposeChainOutputInput): string {
	const abortedSuffix = input.aborted ? " (aborted)" : "";
	const summary = `[chain:${input.chainName}] ${input.status}${abortedSuffix} in ${Math.round(input.elapsedMs / 1000)}s`;
	let composed = summary;
	if (input.status === "done") {
		composed = `${summary}\n\n${input.lastOutput}`;
	} else {
		const failingIndex = input.steps.findIndex((state) => state.status === "error");
		const failing = failingIndex >= 0 ? input.steps[failingIndex] : undefined;
		if (failing) composed += `\n\nFailed at step: ${failing.displayName} (${failing.agent})`;
		if (input.failureMessage) composed += `\nError: ${truncateModelOutput(input.failureMessage)}`;
		const evidence = input.failureEvidence.trim();
		if (evidence && evidence !== (input.failureMessage ?? "").trim() && !(input.failureMessage ?? "").includes(evidence)) {
			composed += `\n\n${truncateModelOutput(evidence)}`;
		}
	}
	return truncateModelOutput(composed);
}
