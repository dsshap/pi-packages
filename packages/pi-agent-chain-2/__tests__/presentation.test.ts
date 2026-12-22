import { type AgentToolResult, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentDef, ChainDef, ChainStep } from "../src/chain-config.js";
import {
	buildChainSystemPrompt,
	buildWidgetLines,
	getResultText,
	renderChainCall,
	renderChainResult,
} from "../src/presentation.js";
import type { RunChainDetails } from "../src/run-state.js";

initTheme();

function makeWidgetStep(name: string): ChainStep {
	return {
		agent: `./${name}.md`,
		agentDef: {
			name,
			description: `${name} description`,
			body: `${name} body`,
			sourcePath: `/tmp/${name}.md`,
		},
		prompt: "Do $INPUT",
		systemPrompt: "append",
		extensions: [],
		promptTemplates: [],
		flags: [],
	};
}

function makeWidgetChain(name: string, stepNames: string[]): ChainDef {
	return {
		name,
		description: "Test chain",
		extensions: [],
		steps: stepNames.map(makeWidgetStep),
		sourcePath: "/tmp/agent-chain.yaml",
	};
}

function makeTheme(): Theme & { fg: ReturnType<typeof vi.fn> } {
	return {
		fg: vi.fn((_color: string, text: string) => text),
		bold: (text: string) => text,
	} as unknown as Theme & { fg: ReturnType<typeof vi.fn> };
}

describe("buildWidgetLines", () => {
	it("renders the no-active-chain fallback", () => {
		const theme = makeTheme();
		expect(
			buildWidgetLines({
				chain: null,
				totalElapsedMs: 0,
				stepStates: [],
				parentContextWindow: 0,
				width: 80,
				theme,
			}),
		).toEqual(["No active chain"]);
		expect(theme.fg).toHaveBeenCalledWith("dim", "No active chain");
	});

	it("renders configured pending fallback cells from chain steps with source labeling", () => {
		const theme = makeTheme();
		const lines = buildWidgetLines({
			chain: makeWidgetChain("pending-chain", ["plan-reviewer", "builder"]),
			source: "project",
			totalElapsedMs: 1000,
			stepStates: [],
			parentContextWindow: 1_000_000,
			width: 80,
			theme,
		});
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe("pending-chain (project) 1s");
		expect(lines[1]).toBe("◇ Plan Reviewer │ ◇ Builder");
		expect(lines[1]).not.toContain("/");
		expect(lines[1]).not.toMatch(/\d+s/);
	});

	it("omits the source label when no loaded config source is provided", () => {
		const lines = buildWidgetLines({
			chain: makeWidgetChain("bare-chain", ["planner"]),
			totalElapsedMs: 0,
			stepStates: [],
			parentContextWindow: 0,
			width: 80,
			theme: makeTheme(),
		});
		expect(lines[0]).toBe("bare-chain 0s");
		expect(lines[1]).toBe("◇ Planner");
	});

	it("renders all statuses with explicit elapsed and token inputs", () => {
		const theme = makeTheme();
		const lines = buildWidgetLines({
			chain: makeWidgetChain("status-chain", ["planner", "builder"]),
			source: "global",
			totalElapsedMs: 65_000,
			stepStates: [
				{ status: "pending", displayName: "Planner", contextTokens: 999, elapsedMs: 5000 },
				{ status: "running", displayName: "Scout", contextTokens: 12_000, elapsedMs: 2000 },
				{ status: "done", displayName: "Builder", contextTokens: 500, elapsedMs: 3000 },
				{ status: "error", displayName: "Reviewer", contextTokens: 0, elapsedMs: 0 },
			],
			parentContextWindow: 1_000_000,
			width: 120,
			theme,
		});
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe("status-chain (global) 1m 05s");
		expect(lines[1]).toBe("◇ Planner │ ◆ Scout 12k/1.0M 2s │ ◆ Builder 500/1.0M 3s │ ◆ Reviewer 0/1.0M 0s");
		expect(theme.fg).toHaveBeenCalledWith("dim", "◇");
		expect(theme.fg).toHaveBeenCalledWith("accent", "◆");
		expect(theme.fg).toHaveBeenCalledWith("success", "◆");
		expect(theme.fg).toHaveBeenCalledWith("error", "◆");
		expect(theme.fg).toHaveBeenCalledWith("muted", " │ ");
		expect(lines[1].split(" │ ")).toHaveLength(4);
	});

	it("formats unknown context windows in non-pending cells", () => {
		const lines = buildWidgetLines({
			chain: makeWidgetChain("window-chain", ["planner"]),
			totalElapsedMs: 0,
			stepStates: [{ status: "running", displayName: "Planner", contextTokens: 7, elapsedMs: 0 }],
			parentContextWindow: 0,
			width: 80,
			theme: makeTheme(),
		});
		expect(lines[1]).toBe("◆ Planner 7/? 0s");
	});

	it("truncates lines to narrow widths while preserving line order", () => {
		const chain = makeWidgetChain("very-long-chain-name", ["plan-reviewer", "builder", "documenter"]);
		const lines = buildWidgetLines({
			chain,
			source: "project",
			totalElapsedMs: 125_000,
			stepStates: [
				{ status: "done", displayName: "Plan Reviewer", contextTokens: 12_000, elapsedMs: 1000 },
				{ status: "running", displayName: "Builder", contextTokens: 1000, elapsedMs: 2000 },
				{ status: "pending", displayName: "Documenter", contextTokens: 0, elapsedMs: 0 },
			],
			parentContextWindow: 1_000_000,
			width: 20,
			theme: makeTheme(),
		});
		expect(lines).toHaveLength(2);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(20);

		const narrowNoChain = buildWidgetLines({
			chain: null,
			totalElapsedMs: 0,
			stepStates: [],
			parentContextWindow: 0,
			width: 5,
			theme: makeTheme(),
		});
		expect(narrowNoChain).toHaveLength(1);
		expect(narrowNoChain[0]).not.toBe("No active chain");
		expect(visibleWidth(narrowNoChain[0])).toBeLessThanOrEqual(5);
	});
});

const IDENTITY_THEME = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

interface ResultOverrides {
	content?: Array<{ type: string; text?: unknown }>;
	details?: unknown;
	isError?: boolean;
}

function renderResultLines(
	overrides: ResultOverrides,
	options: { chainName?: string; isError?: boolean; width?: number; expanded?: boolean; isPartial?: boolean } = {},
): readonly string[] {
	const result = {
		content: [],
		details: undefined,
		...overrides,
	} as unknown as AgentToolResult<RunChainDetails>;
	return renderChainResult({
		result,
		chainName: options.chainName,
		isError: options.isError ?? false,
		expanded: options.expanded ?? false,
		isPartial: options.isPartial ?? false,
		theme: IDENTITY_THEME,
	}).render(options.width ?? 80);
}

function renderCallLines(options: {
	task: string;
	toolName?: string;
	chainName?: string;
	expanded?: boolean;
	width?: number;
}): readonly string[] {
	return renderChainCall({
		task: options.task,
		toolName: options.toolName ?? "run_chain",
		chainName: options.chainName ?? "render-chain",
		expanded: options.expanded ?? false,
		theme: IDENTITY_THEME,
	}).render(options.width ?? 80);
}

function expectLinesWithinWidth(lines: readonly string[], width: number): void {
	for (const line of lines) {
		expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	}
}

function stripAnsi(text: string): string {
	const esc = String.fromCharCode(27);
	return text.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "");
}

describe("renderChainCall", () => {
	it("renders exact collapsed lines with title, preview, and right-aligned hint", () => {
		const width = 50;
		const lines = renderCallLines({ task: "Do work", width });
		expect(lines).toEqual(["run_chain render-chain — Do work", `${" ".repeat(width - 18)}ctrl+o full prompt`]);
	});

	it("renders exact expanded lines with prompt body", () => {
		const width = 50;
		const lines = renderCallLines({ task: "Do work", expanded: true, width });
		expect(lines).toEqual([
			"run_chain render-chain",
			`${" ".repeat(width - 15)}ctrl+o collapse`,
			"Task prompt:",
			"",
			`Do work${" ".repeat(width - "Do work".length)}`,
		]);
	});

	it("renders (empty) for an empty expanded prompt", () => {
		const width = 50;
		const lines = renderCallLines({ task: "", expanded: true, width });
		expect(lines[0]).toBe("run_chain render-chain");
		expect(lines[1]).toBe(`${" ".repeat(width - 15)}ctrl+o collapse`);
		expect(lines[2]).toBe("Task prompt:");
		expect(lines[3]).toBe("");
		expect(lines[4]).toBe(`(empty)${" ".repeat(width - "(empty)".length)}`);
	});

	it("truncates previews longer than 60 characters and keeps 60-character tasks intact", () => {
		const exact = "a".repeat(60);
		const exactLines = renderCallLines({ task: exact, width: 120 });
		expect(exactLines[0]).toBe(`run_chain render-chain — ${exact}`);

		const long = "b".repeat(61);
		const longLines = renderCallLines({ task: long, width: 120 });
		expect(longLines[0]).toBe(`run_chain render-chain — ${"b".repeat(57)}...`);
		expect(longLines[0]).not.toContain(long);
	});

	it("collapses multiline task previews into two single-line rows", () => {
		const task = "line one\nline two\r\nline three\rline four";
		const lines = renderCallLines({ task, width: 200 });
		expect(lines).toHaveLength(2);
		for (const line of lines) {
			expect(line).not.toContain("\n");
			expect(line).not.toContain("\r");
		}
		expect(lines[0]).toContain("line one line two line three line four");
	});

	it("right-aligns and truncates hints at narrow widths", () => {
		const wide = renderCallLines({ task: "Do work", width: 120 });
		expect(wide[1].endsWith("ctrl+o full prompt")).toBe(true);
		expect(wide[1].startsWith(" ")).toBe(true);
		expect(visibleWidth(wide[1])).toBe(120);

		const narrow = renderCallLines({ task: "Do work", width: 10 });
		expect(stripAnsi(narrow[1])).toBe("ctrl+o ...");
		expect(visibleWidth(narrow[1])).toBeLessThanOrEqual(10);
		expectLinesWithinWidth(narrow, 10);
	});

	it("wraps expanded prompt text within a narrow width", () => {
		const width = 8;
		const lines = renderCallLines({
			task: "A task prompt that wraps across narrow lines",
			expanded: true,
			width,
		});
		expect(lines.map(stripAnsi)).toEqual([
			"run_c...",
			"ctrl+...",
			"Task ...",
			"",
			"A task  ",
			"prompt  ",
			"that    ",
			"wraps   ",
			"across  ",
			"narrow  ",
			"lines   ",
		]);
		expectLinesWithinWidth(lines, width);
	});
});

describe("renderChainResult", () => {
	it("renders a success header, Final output label, and completed response text", () => {
		const lines = renderResultLines({
			content: [{ type: "text", text: "summary\n\nFinal result output" }],
			details: { chain: "done-chain", status: "done", elapsedMs: 2500, fullOutput: "Final result output", steps: [] },
		});
		expect(lines[0]).toBe("✓ done-chain 3s");
		expect(lines).toContain("Final output:");
		expect(lines.join("\n")).toContain("Final result output");
	});

	it("resolves the completed chain name from details, fallback chain name, then 'chain'", () => {
		const detailsName = renderResultLines({
			details: { chain: "details-chain", status: "done", elapsedMs: 0, fullOutput: "out", steps: [] },
		});
		expect(detailsName[0]).toBe("✓ details-chain 0s");

		const fallbackName = renderResultLines(
			{ details: { status: "done", elapsedMs: 0, fullOutput: "out", steps: [] } },
			{ chainName: "fallback-chain" },
		);
		expect(fallbackName[0]).toBe("✓ fallback-chain 0s");

		const defaultName = renderResultLines({
			details: { status: "done", elapsedMs: 0, fullOutput: "out", steps: [] },
		});
		expect(defaultName[0]).toBe("✓ chain 0s");
	});

	it("renders Markdown content from trimmed fullOutput", () => {
		const lines = renderResultLines({
			details: {
				chain: "md-chain",
				status: "done",
				elapsedMs: 1000,
				fullOutput: "  ## Heading\n\n- first item\n- second item  ",
				steps: [],
			},
		});
		const text = lines.join("\n");
		expect(lines[0]).toBe("✓ md-chain 1s");
		expect(text).toContain("Heading");
		expect(text).toContain("first item");
		expect(text).toContain("second item");
		expect(text).not.toContain("## Heading");
	});

	it("rounds elapsed milliseconds and falls back to 0s when elapsed time is absent", () => {
		const rounded = renderResultLines({
			details: { chain: "c", status: "done", elapsedMs: 49_000, fullOutput: "", steps: [] },
		});
		expect(rounded[0]).toBe("✓ c 49s");

		const missing = renderResultLines({
			details: { chain: "c", status: "done", fullOutput: "", steps: [] },
		});
		expect(missing[0]).toBe("✓ c 0s");

		const invalid = renderResultLines({
			details: { chain: "c", status: "done", elapsedMs: Number.NaN, fullOutput: "", steps: [] },
		});
		expect(invalid[0]).toBe("✓ c 0s");
	});

	it("falls back to 0s for negative elapsed times", () => {
		const negative = renderResultLines({
			details: { chain: "c", status: "done", elapsedMs: -1500, fullOutput: "", steps: [] },
		});
		expect(negative[0]).toBe("✓ c 0s");
	});

	it("renders only the header for done results with empty or missing output and never serializes steps", () => {
		const steps = [{ agent: "planner", status: "done", elapsedMs: 100, contextTokens: 1, output: "STEP_SECRET" }];
		const empty = renderResultLines({
			details: { chain: "empty-chain", status: "done", elapsedMs: 2000, fullOutput: "   ", steps },
		});
		expect(empty).toEqual(["✓ empty-chain 2s"]);
		expect(empty.join("\n")).not.toContain("STEP_SECRET");
		expect(empty.join("\n")).not.toContain("Final output:");

		const missing = renderResultLines({
			details: { chain: "empty-chain", status: "done", elapsedMs: 2000, steps },
		});
		expect(missing).toEqual(["✓ empty-chain 2s"]);
		expect(missing.join("\n")).not.toContain("STEP_SECRET");

		const absent = renderResultLines({
			details: { chain: "empty-chain", status: "done", elapsedMs: 2000, fullOutput: "", steps },
		});
		expect(absent).toEqual(["✓ empty-chain 2s"]);
	});

	it("returns empty components for missing details, running details, and partial results", () => {
		expect(renderResultLines({ content: [{ type: "text", text: "success" }], details: undefined })).toEqual([]);
		expect(
			renderResultLines({
				content: [{ type: "text", text: "Running chain: c" }],
				details: { chain: "c", status: "running", steps: [] },
			}),
		).toEqual([]);
		expect(
			renderResultLines(
				{
					content: [{ type: "text", text: "Running chain: c" }],
					details: { chain: "c", status: "done", elapsedMs: 10, fullOutput: "partial output", steps: [] },
				},
				{ isPartial: true },
			),
		).toEqual([]);
		expect(
			renderResultLines(
				{
					content: [{ type: "text", text: "partial" }],
					details: { chain: "c", status: "running", elapsedMs: 10, steps: [] },
				},
				{ isPartial: true },
			),
		).toEqual([]);
	});

	it("bounds collapsed output to 8000 characters and shows the truncation notice and expansion hint", () => {
		const lines = renderResultLines(
			{
				details: { chain: "long-chain", status: "done", elapsedMs: 3000, fullOutput: "Z".repeat(9000), steps: [] },
			},
			{ width: 200 },
		);
		const text = lines.join("\n");
		expect(lines[0]).toBe("✓ long-chain 3s");
		expect(text).not.toContain("Z".repeat(8001));
		expect((text.match(/Z/g) ?? []).length).toBeLessThanOrEqual(8000);
		expect(text).toContain("… [truncated in panel; expand for more output]");
		expect(text).toContain("ctrl+o show more output");
	});

	it("renders complete output at the 30000-character expanded boundary without notices or hints", () => {
		const lines = renderResultLines(
			{
				details: { chain: "expand-chain", status: "done", elapsedMs: 4000, fullOutput: "B".repeat(30_000), steps: [] },
			},
			{ expanded: true, width: 200 },
		);
		const text = lines.join("\n");
		expect((text.match(/B/g) ?? []).length).toBe(30_000);
		expect(text).not.toContain("truncated");
		expect(text).not.toContain("expand for more output");
		expect(text).not.toContain("show more output");
		expect(text).not.toContain("ctrl+o");
	});

	it("bounds expanded output beyond 30000 characters with a notice but no collapse-only hint", () => {
		const lines = renderResultLines(
			{
				details: { chain: "expand-chain", status: "done", elapsedMs: 4000, fullOutput: "C".repeat(31_000), steps: [] },
			},
			{ expanded: true, width: 200 },
		);
		const text = lines.join("\n");
		expect((text.match(/C/g) ?? []).length).toBeLessThanOrEqual(30_000);
		expect(text).toContain("… [truncated; showing first 30000 characters]");
		expect(text).not.toContain("expand for more output");
		expect(text).not.toContain("show more output");
		expect(text).not.toContain("ctrl+o");
	});

	it("keeps success headers, Markdown, truncation notices, and hints within narrow widths", () => {
		const width = 10;
		const lines = renderResultLines(
			{
				details: {
					chain: "narrow-success-chain",
					status: "done",
					elapsedMs: 12_000,
					fullOutput: `## Heading\n\n${("word ").repeat(3000)}`,
					steps: [],
				},
			},
			{ width },
		);
		expect(lines.length).toBeGreaterThan(1);
		expectLinesWithinWidth(lines, width);
	});

	it("detects all three error signals", () => {
		const fromResult = renderResultLines({
			content: [{ type: "text", text: "flagged error" }],
			details: { chain: "result-chain", status: "done", steps: [] },
			isError: true,
		});
		expect(fromResult.join("\n")).toContain("flagged error");

		const fromHost = renderResultLines(
			{ content: [{ type: "text", text: "host marked error" }], details: {} },
			{ isError: true, chainName: "host-chain" },
		);
		expect(fromHost.join("\n")).toContain("✗ host-chain error");
		expect(fromHost.join("\n")).toContain("host marked error");

		const fromDetails = renderResultLines({
			details: { chain: "details-chain", status: "error", error: "step failed", steps: [] },
		});
		expect(fromDetails.join("\n")).toContain("✗ details-chain error");
		expect(fromDetails.join("\n")).toContain("Error: step failed");
	});

	it("resolves chain-name precedence: details.chain, fallback chain name, then 'chain'", () => {
		const detailsChain = renderResultLines(
			{ details: { chain: "details-chain", status: "error", error: "boom", steps: [] } },
			{ chainName: "fallback-chain" },
		);
		expect(detailsChain[0]).toBe("✗ details-chain error");

		const fallbackChain = renderResultLines(
			{ details: { status: "error", error: "boom", steps: [] } },
			{ chainName: "fallback-chain" },
		);
		expect(fallbackChain[0]).toBe("✗ fallback-chain error");

		const defaultChain = renderResultLines({ details: { status: "error", error: "boom", steps: [] } });
		expect(defaultChain[0]).toBe("✗ chain error");
	});

	it("prefers trimmed details.error over result text and falls back when empty", () => {
		const preferred = renderResultLines({
			content: [{ type: "text", text: "result fallback text" }],
			details: { chain: "c", status: "error", error: "  trimmed details error  ", steps: [] },
		});
		const preferredText = preferred.join("\n");
		expect(preferredText).toContain("Error: trimmed details error");
		expect(preferredText).not.toContain("result fallback text");
		expect(preferredText).not.toContain("     trimmed");

		const fallback = renderResultLines({
			content: [
				{ type: "text", text: "first block" },
				{ type: "text", text: "second block" },
			],
			details: { chain: "c", status: "error", error: "   ", steps: [] },
		});
		const fallbackText = fallback.join("\n");
		expect(fallbackText).toContain("Error: first block");
		expect(fallbackText).toContain("second block");
		expect(fallbackText).not.toContain("trimmed details error");

		const missingError = renderResultLines({
			content: [{ type: "text", text: "  content fallback  " }],
			details: { chain: "c", status: "error", steps: [] },
		});
		expect(missingError.join("\n")).toContain("Error: content fallback");
	});

	it("preserves an existing Error: prefix without duplicating it", () => {
		const lines = renderResultLines({
			details: { chain: "c", status: "error", error: "Error: already prefixed", steps: [] },
		});
		const text = lines.join("\n");
		expect(text).toContain("Error: already prefixed");
		expect(text).not.toContain("Error: Error:");
	});

	it("renders only the header when no message is available", () => {
		const lines = renderResultLines({ isError: true }, { chainName: "header-only" });
		expect(lines).toEqual(["✗ header-only error"]);
	});

	it("truncates model output and respects render width limits", () => {
		const huge = "X".repeat(20_000);
		const lines = renderResultLines({ details: { chain: "c", status: "error", error: huge, steps: [] } }, { width: 80 });
		const text = lines.join("\n");
		expect(text).toContain("[truncated]");
		expect((text.match(/X/g) ?? []).length).toBeLessThan(8000);
		expectLinesWithinWidth(lines, 80);

		const narrow = renderResultLines(
			{ details: { chain: "narrow-chain", status: "error", error: "a long error message for narrow output", steps: [] } },
			{ width: 10 },
		);
		expect(narrow.length).toBeGreaterThan(1);
		expectLinesWithinWidth(narrow, 10);
	});
});

describe("getResultText", () => {
	it("joins multiple text blocks with newlines", () => {
		const result = {
			content: [
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
			],
		} as unknown as AgentToolResult<RunChainDetails>;
		expect(getResultText(result)).toBe("first\nsecond");
	});

	it("ignores non-text and non-string content", () => {
		const result = {
			content: [{ type: "text", text: "keep" }, { type: "image", data: "base64" }, { type: "text", text: 42 }, { type: "text" }],
		} as unknown as AgentToolResult<RunChainDetails>;
		expect(getResultText(result)).toBe("keep");
	});

	it("returns an empty string for absent or invalid content", () => {
		expect(getResultText(undefined)).toBe("");
		expect(getResultText({} as unknown as AgentToolResult<RunChainDetails>)).toBe("");
		expect(getResultText({ content: "not-an-array" } as unknown as AgentToolResult<RunChainDetails>)).toBe("");
	});
});

function makeAgent(name: string, description = "", body = ""): AgentDef {
	return { name, description, body, sourcePath: `/agents/${name}.md` };
}

function makePromptStep(name: string, description = ""): ChainStep {
	return {
		agent: `./${name}.md`,
		agentDef: makeAgent(name, description),
		prompt: `Do $INPUT`,
		systemPrompt: "append",
		extensions: [],
		promptTemplates: [],
		flags: [],
	};
}

function makePromptChain(overrides: Partial<ChainDef> & { name: string }): ChainDef {
	return {
		description: "",
		extensions: [],
		steps: [],
		sourcePath: "/agents/agent-chain.yaml",
		...overrides,
	};
}

describe("buildChainSystemPrompt", () => {
	it("renders the full chain block with orchestrator body and no trailing newline", () => {
		const chain = makePromptChain({
			name: "plan-build-review",
			description: "Plan, implement, and review",
			steps: [
				makePromptStep("planner", "Plans the work"),
				makePromptStep("builder", "Builds the work"),
				makePromptStep("code-reviewer", "Reviews the work"),
			],
			orchestratorAgent: makeAgent("orchestrator", "Orchestrates", "\n  Orchestrate the work.  \n"),
		});

		expect(buildChainSystemPrompt(chain)).toBe(
			[
				"## Agent Chain: plan-build-review",
				"Plan, implement, and review",
				"",
				"Flow: Planner → Builder → Code Reviewer",
				"",
				"1. **Planner** — Plans the work",
				"2. **Builder** — Builds the work",
				"3. **Code Reviewer** — Reviews the work",
				"",
				"Orchestrate the work.",
			].join("\n"),
		);
		expect(buildChainSystemPrompt(chain).endsWith("\n")).toBe(false);
	});

	it("renders minimal output with blank descriptions and no orchestrator", () => {
		const chain = makePromptChain({
			name: "minimal",
			description: "   ",
			steps: [makePromptStep("scout", "  "), makePromptStep("red-team", "")],
			orchestratorAgent: makeAgent("orchestrator", "Orchestrates", "   \n"),
		});

		expect(buildChainSystemPrompt(chain)).toBe(
			["## Agent Chain: minimal", "", "Flow: Scout → Red Team", "", "1. **Scout**", "2. **Red Team**"].join("\n"),
		);
		expect(buildChainSystemPrompt(chain).endsWith("\n")).toBe(false);
	});

	it("preserves original chain description text while trimming step descriptions", () => {
		const chain = makePromptChain({
			name: "trim-chain",
			description: "  Keep surrounding spaces  ",
			steps: [makePromptStep("plan_reviewer", "  Trimmed step description  ")],
		});

		expect(buildChainSystemPrompt(chain)).toBe(
			[
				"## Agent Chain: trim-chain",
				"  Keep surrounding spaces  ",
				"",
				"Flow: Plan Reviewer",
				"",
				"1. **Plan Reviewer** — Trimmed step description",
			].join("\n"),
		);
	});
});
