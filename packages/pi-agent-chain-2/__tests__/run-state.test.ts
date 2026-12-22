import { describe, expect, it } from "vitest";
import type { ChainDef, ChainStep } from "../src/chain-config.js";
import { truncateModelOutput } from "../src/format.js";
import {
	addOptionalUsageNumber,
	addUsage,
	cloneUsage,
	composeChainOutput,
	contextTokensFromUsage,
	createEmptyUsage,
	createStepStates,
	finiteNumber,
	type StepState,
	snapshotDetails,
} from "../src/run-state.js";

function makeStep(name: string, overrides: Partial<ChainStep> = {}): ChainStep {
	return {
		agent: `./${name}.md`,
		agentDef: {
			name,
			description: `${name} description`,
			body: `${name} body`,
			sourcePath: `/agents/${name}.md`,
		},
		prompt: "Do $INPUT",
		systemPrompt: "append",
		extensions: [],
		promptTemplates: [],
		flags: [],
		...overrides,
	};
}

function makeChain(steps: ChainStep[], name = "test-chain"): ChainDef {
	return {
		name,
		description: "test chain",
		extensions: [],
		steps,
		sourcePath: "/agents/agent-chain.yaml",
	};
}

function makeState(overrides: Partial<StepState> = {}): StepState {
	return {
		agent: "planner",
		displayName: "Planner",
		status: "done",
		elapsedMs: 1000,
		contextTokens: 10,
		...overrides,
	};
}

describe("createStepStates", () => {
	it("creates the exact initial pending state shape without extra fields", () => {
		const states = createStepStates(makeChain([makeStep("plan-reviewer")]), {
			provider: "anthropic",
			id: "claude-test",
		});
		expect(states).toEqual([
			{
				agent: "plan-reviewer",
				displayName: "Plan Reviewer",
				model: "anthropic/claude-test",
				status: "pending",
				elapsedMs: 0,
				contextTokens: 0,
			},
		]);
		expect(Object.keys(states[0]).sort()).toEqual(
			["agent", "contextTokens", "displayName", "elapsedMs", "model", "status"].sort(),
		);
		for (const key of ["startedAt", "output", "error", "usage"]) {
			expect(Object.hasOwn(states[0], key)).toBe(false);
		}
	});

	it("prefers explicit step models over inherited models", () => {
		const states = createStepStates(makeChain([makeStep("planner", { model: "openai/gpt-explicit" })]), {
			provider: "anthropic",
			id: "claude-test",
		});
		expect(states[0].model).toBe("openai/gpt-explicit");
	});

	it("resolves inherited models and omits model when unavailable", () => {
		const chain = makeChain([makeStep("planner", { model: "*/*" }), makeStep("builder")]);
		const inherited = createStepStates(chain, { provider: "anthropic", id: "claude-test" });
		expect(inherited[0].model).toBe("anthropic/claude-test");
		expect(inherited[1].model).toBe("anthropic/claude-test");

		const missing = createStepStates(chain);
		expect(Object.hasOwn(missing[0], "model")).toBe(false);
		expect(Object.hasOwn(missing[1], "model")).toBe(false);
	});
});

describe("snapshotDetails", () => {
	it("conditionally omits absent fields and includes provided chain/task data", () => {
		const chain = makeChain([], "snap-chain");
		const details = snapshotDetails(chain, "task text", "running", undefined, undefined, undefined, [
			makeState({ status: "pending", elapsedMs: 0, contextTokens: 0 }),
		]);
		expect(details).toEqual({
			status: "running",
			chain: "snap-chain",
			task: "task text",
			steps: [{ agent: "planner", status: "pending", elapsedMs: 0, contextTokens: 0 }],
		});
		expect(Object.hasOwn(details, "elapsedMs")).toBe(false);
		expect(Object.hasOwn(details, "fullOutput")).toBe(false);
		expect(Object.hasOwn(details, "error")).toBe(false);
		const stepDetails = details.steps[0];
		for (const key of ["model", "output", "error", "usage"]) {
			expect(Object.hasOwn(stepDetails, key)).toBe(false);
		}
	});

	it("omits chain when null and includes bounded errors and cloned usage", () => {
		const usage = {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
		};
		const states = [
			makeState({
				model: "anthropic/claude-test",
				output: "step output",
				error: "E".repeat(9000),
				usage,
			}),
		];
		const details = snapshotDetails(null, "task", "error", 1500, "full", "F".repeat(9000), states);
		expect(Object.hasOwn(details, "chain")).toBe(false);
		expect(details.elapsedMs).toBe(1500);
		expect(details.fullOutput).toBe("full");
		expect(details.error).toBe(truncateModelOutput("F".repeat(9000)));
		expect(details.error?.length).toBeLessThanOrEqual(8000);
		expect(details.steps[0].error).toBe(truncateModelOutput("E".repeat(9000)));
		expect(details.steps[0].usage).toEqual(usage);
		expect(details.steps[0].usage).not.toBe(usage);
		expect(details.steps[0].usage?.cost).not.toBe(usage.cost);

		usage.cost.total = 99;
		expect(details.steps[0].usage?.cost.total).toBe(0.3);
		expect(details.steps[0]).not.toBe(states[0]);
	});
});

describe("composeChainOutput", () => {
	it("composes exact success output including empty output", () => {
		expect(
			composeChainOutput({
				chainName: "chain",
				status: "done",
				aborted: false,
				elapsedMs: 1500,
				lastOutput: "final",
				steps: [],
				failureEvidence: "",
			}),
		).toBe("[chain:chain] done in 2s\n\nfinal");
		expect(
			composeChainOutput({
				chainName: "chain",
				status: "done",
				aborted: false,
				elapsedMs: 0,
				lastOutput: "",
				steps: [],
				failureEvidence: "",
			}),
		).toBe("[chain:chain] done in 0s\n\n");
	});

	it("rounds elapsed seconds using Math.round", () => {
		const cases: Array<[number, string]> = [
			[499, "0s"],
			[500, "1s"],
			[1499, "1s"],
			[1500, "2s"],
		];
		for (const [elapsedMs, expected] of cases) {
			expect(
				composeChainOutput({
					chainName: "c",
					status: "done",
					aborted: false,
					elapsedMs,
					lastOutput: "x",
					steps: [],
					failureEvidence: "",
				}),
			).toBe(`[chain:c] done in ${expected}\n\nx`);
		}
	});

	it("composes failure output with the first failing step and optional error", () => {
		const states = [
			makeState({ agent: "planner", displayName: "Planner", status: "done" }),
			makeState({ agent: "builder", displayName: "Builder", status: "error" }),
			makeState({ agent: "other", displayName: "Other", status: "error" }),
		];
		expect(
			composeChainOutput({
				chainName: "fail-chain",
				status: "error",
				aborted: false,
				elapsedMs: 2500,
				lastOutput: "ignored",
				steps: states,
				failureMessage: "boom",
				failureEvidence: "",
			}),
		).toBe("[chain:fail-chain] error in 3s\n\nFailed at step: Builder (builder)\nError: boom");

		expect(
			composeChainOutput({
				chainName: "fail-chain",
				status: "error",
				aborted: true,
				elapsedMs: 1000,
				lastOutput: "ignored",
				steps: states,
				failureMessage: "boom",
				failureEvidence: "   ",
			}),
		).toBe("[chain:fail-chain] error (aborted) in 1s\n\nFailed at step: Builder (builder)\nError: boom");
	});

	it("handles failure with no failing state or failure message", () => {
		expect(
			composeChainOutput({
				chainName: "fail-chain",
				status: "error",
				aborted: false,
				elapsedMs: 1000,
				lastOutput: "",
				steps: [makeState({ status: "pending" })],
				failureEvidence: "",
			}),
		).toBe("[chain:fail-chain] error in 1s");
	});

	it("deduplicates evidence that matches or is contained in the failure message", () => {
		const steps = [makeState({ status: "error" })];
		expect(
			composeChainOutput({
				chainName: "c",
				status: "error",
				aborted: false,
				elapsedMs: 1000,
				lastOutput: "",
				steps,
				failureMessage: "boom",
				failureEvidence: " boom ",
			}),
		).toBe("[chain:c] error in 1s\n\nFailed at step: Planner (planner)\nError: boom");

		expect(
			composeChainOutput({
				chainName: "c",
				status: "error",
				aborted: false,
				elapsedMs: 1000,
				lastOutput: "",
				steps,
				failureMessage: "wrapped boom detail",
				failureEvidence: "boom",
			}),
		).toBe("[chain:c] error in 1s\n\nFailed at step: Planner (planner)\nError: wrapped boom detail");

		expect(
			composeChainOutput({
				chainName: "c",
				status: "error",
				aborted: false,
				elapsedMs: 1000,
				lastOutput: "",
				steps,
				failureMessage: "boom",
				failureEvidence: "  separate evidence  ",
			}),
		).toBe("[chain:c] error in 1s\n\nFailed at step: Planner (planner)\nError: boom\n\nseparate evidence");
	});

	it("truncates individual failure/evidence pieces and the final composed text", () => {
		const steps = [makeState({ status: "error" })];
		const longMessage = "M".repeat(9000);
		const longEvidence = "V".repeat(9000);
		const failure = composeChainOutput({
			chainName: "c",
			status: "error",
			aborted: false,
			elapsedMs: 1000,
			lastOutput: "",
			steps,
			failureMessage: longMessage,
			failureEvidence: longEvidence,
		});
		expect(failure.length).toBeLessThanOrEqual(8000);
		expect(failure).toBe(
			truncateModelOutput(
				`[chain:c] error in 1s\n\nFailed at step: Planner (planner)\nError: ${truncateModelOutput(longMessage)}\n\n${truncateModelOutput(longEvidence)}`,
			),
		);

		const longSuccess = composeChainOutput({
			chainName: "c",
			status: "done",
			aborted: false,
			elapsedMs: 1000,
			lastOutput: "X".repeat(9000),
			steps: [],
			failureEvidence: "",
		});
		expect(longSuccess).toBe(truncateModelOutput(`[chain:c] done in 1s\n\n${"X".repeat(9000)}`));
		expect(longSuccess.length).toBe(8000);
	});
});

describe("usage helpers", () => {
	it("creates the exact empty usage shape with independent cost objects", () => {
		const first = createEmptyUsage();
		const second = createEmptyUsage();
		expect(first).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		expect(first.cost).not.toBe(second.cost);
		first.cost.input = 5;
		expect(second.cost.input).toBe(0);
	});

	it("deep clones the nested cost object", () => {
		const original = createEmptyUsage();
		original.input = 10;
		original.cost.input = 0.5;
		original.cost.total = 0.75;
		original.cost.totalFromProvider = true;

		const cloned = cloneUsage(original);
		expect(cloned).toEqual(original);
		expect(cloned).not.toBe(original);
		expect(cloned.cost).not.toBe(original.cost);

		cloned.cost.input = 2;
		cloned.cost.total = 3;
		cloned.cost.totalFromProvider = false;
		expect(original.cost.input).toBe(0.5);
		expect(original.cost.total).toBe(0.75);
		expect(original.cost.totalFromProvider).toBe(true);
	});

	it("filters non-finite values and accumulates optional numeric fields", () => {
		expect(finiteNumber(3)).toBe(3);
		expect(finiteNumber(-2)).toBe(-2);
		expect(finiteNumber(Number.NaN)).toBe(0);
		expect(finiteNumber(Number.POSITIVE_INFINITY)).toBe(0);
		expect(finiteNumber(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(finiteNumber("4")).toBe(0);
		expect(finiteNumber(null)).toBe(0);
		expect(finiteNumber(undefined)).toBe(0);

		const acc = createEmptyUsage();
		addOptionalUsageNumber(acc, "reasoning", 2);
		addOptionalUsageNumber(acc, "reasoning", 3);
		addOptionalUsageNumber(acc, "reasoning", Number.NaN);
		addOptionalUsageNumber(acc, "reasoning", "5");
		addOptionalUsageNumber(acc, "cacheWrite1h", 4);
		expect(acc.reasoning).toBe(5);
		expect(acc.cacheWrite1h).toBe(4);
		expect(acc.imageOutput).toBeUndefined();
	});

	it("aggregates required usage and cost fields while returning the same accumulator", () => {
		const acc = createEmptyUsage();
		const returned = addUsage(acc, {
			input: 10,
			output: 20,
			cacheRead: 5,
			cacheWrite: 3,
			cacheWrite1h: 2,
			reasoning: 4,
			imageOutput: 1,
			totalTokens: 30,
			cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 },
		});
		expect(returned).toBe(acc);
		const second = addUsage(acc, {
			input: 7,
			output: 8,
			cacheRead: 1,
			cacheWrite: 4,
			cacheWrite1h: 1,
			reasoning: 2,
			imageOutput: 3,
			totalTokens: 15,
			cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 },
		});
		expect(second).toBe(acc);
		expect(acc).toMatchObject({
			input: 17,
			output: 28,
			cacheRead: 6,
			cacheWrite: 7,
			cacheWrite1h: 3,
			reasoning: 6,
			imageOutput: 4,
			totalTokens: 45,
			cost: {
				input: 1,
				output: 0.5,
				cacheRead: 0.25,
				cacheWrite: 0.125,
				total: 1.875,
			},
		});

		expect(addUsage(acc, null)).toBe(acc);
		expect(addUsage(acc, "bad")).toBe(acc);
		const malformed = addUsage(createEmptyUsage(), {
			input: Number.NaN,
			output: Number.POSITIVE_INFINITY,
			cacheRead: "3",
			cost: { input: Number.NaN, total: "4" },
		});
		expect(malformed.input).toBe(0);
		expect(malformed.output).toBe(0);
		expect(malformed.cacheRead).toBe(0);
		expect(malformed.cost.input).toBe(0);
		expect(malformed.cost.total).toBe(0);
	});

	it("conjoins totalFromProvider across true, false, and missing values", () => {
		const bothTrue = createEmptyUsage();
		addUsage(bothTrue, { cost: { totalFromProvider: true } });
		expect(bothTrue.cost.totalFromProvider).toBe(true);
		addUsage(bothTrue, { cost: { totalFromProvider: true } });
		expect(bothTrue.cost.totalFromProvider).toBe(true);

		const laterFalse = createEmptyUsage();
		addUsage(laterFalse, { cost: { totalFromProvider: true } });
		addUsage(laterFalse, { cost: { totalFromProvider: false } });
		expect(laterFalse.cost.totalFromProvider).toBe(false);

		const missingLater = createEmptyUsage();
		addUsage(missingLater, { cost: { totalFromProvider: true } });
		addUsage(missingLater, { cost: {} });
		expect(missingLater.cost.totalFromProvider).toBe(false);

		const missingFirst = createEmptyUsage();
		addUsage(missingFirst, { cost: {} });
		expect(missingFirst.cost.totalFromProvider).toBe(false);
	});

	it("reports latest-message context tokens rather than aggregate totals and handles malformed records", () => {
		const aggregated = createEmptyUsage();
		addUsage(aggregated, {
			input: 10,
			output: 20,
			cacheRead: 5,
			cacheWrite: 3,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		addUsage(aggregated, {
			input: 7,
			output: 8,
			cacheRead: 1,
			cacheWrite: 4,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		expect(aggregated.totalTokens).toBe(45);
		expect(aggregated.input).toBe(17);
		expect(
			contextTokensFromUsage({
				input: 7,
				output: 8,
				cacheRead: 1,
				cacheWrite: 4,
				totalTokens: 15,
			}),
		).toBe(12);

		expect(contextTokensFromUsage(null)).toBe(0);
		expect(contextTokensFromUsage(undefined)).toBe(0);
		expect(contextTokensFromUsage("usage")).toBe(0);
		expect(contextTokensFromUsage(42)).toBe(0);
		expect(contextTokensFromUsage([])).toBe(0);
		expect(contextTokensFromUsage({})).toBe(0);
		expect(
			contextTokensFromUsage({
				input: Number.NaN,
				cacheRead: Number.POSITIVE_INFINITY,
				cacheWrite: 3,
				totalTokens: 100,
			}),
		).toBe(3);
		expect(contextTokensFromUsage({ input: -5, cacheRead: 2, cacheWrite: 1 })).toBe(-2);
	});
});
