import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../extensions/index.js";
import {
	createSandbox,
	FAKE_THEME,
	type makeFakeCtx,
	makeRenderContext,
	renderPiResult,
	setupLoadedProject as setupLoadedProjectWithExtension,
	writeCustomProject,
} from "./helpers.js";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn() };
});

const spawnMock = vi.mocked(spawn);

const sandbox = createSandbox("pi-chain-ext-");
let root: string;

function setupLoadedProject(projectDir: string, overrides: Partial<Parameters<typeof makeFakeCtx>[0]> = {}) {
	return setupLoadedProjectWithExtension(extension, projectDir, overrides);
}

beforeEach(() => {
	sandbox.setup();
	root = sandbox.root;
	spawnMock.mockReset();
});

afterEach(() => {
	sandbox.cleanup();
});

describe("tool renderers", () => {
	function expectLinesWithinWidth(lines: readonly string[], width: number): void {
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	}

	it("renders renderCall as a prompt-only row with ctrl+o hints and right alignment", async () => {
		const projectDir = join(root, "render-call-project");
		writeCustomProject(
			projectDir,
			["name: render-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool } = await setupLoadedProject(projectDir);
		const longTask = `First line of the task ${"x".repeat(120)}`;

		const collapsed = tool.renderCall({ task: longTask }, FAKE_THEME, { expanded: false });
		expect(typeof collapsed.invalidate).toBe("function");
		const collapsedWidth = 120;
		const collapsedLines = collapsed.render(collapsedWidth);
		expect(collapsedLines).toHaveLength(2);
		expect(collapsedLines[0]).toContain("run_chain");
		expect(collapsedLines[0]).toContain("render-chain");
		expect(collapsedLines[0]).toContain(" — ");
		expect(collapsedLines[0]).toContain(`${longTask.slice(0, 57)}...`);
		expect(collapsedLines[0]).not.toContain(longTask);
		expect(collapsedLines.join("\n")).toContain("ctrl+o full prompt");
		expect(collapsedLines[1].endsWith("ctrl+o full prompt")).toBe(true);
		expect(collapsedLines[1].startsWith(" ")).toBe(true);
		expect(visibleWidth(collapsedLines[1])).toBe(collapsedWidth);
		expectLinesWithinWidth(collapsedLines, collapsedWidth);
		const narrowCollapsed = collapsed.render(40);
		expect(narrowCollapsed).toHaveLength(2);
		expectLinesWithinWidth(narrowCollapsed, 40);

		const expanded = tool.renderCall({ task: longTask }, FAKE_THEME, { expanded: true });
		const expandedWidth = 40;
		const expandedLines = expanded.render(expandedWidth);
		expect(expandedLines.length).toBeGreaterThan(4);
		expect(expandedLines[0]).toContain("run_chain");
		expect(expandedLines[0]).toContain("render-chain");
		expect(expandedLines[1].endsWith("ctrl+o collapse")).toBe(true);
		expect(expandedLines[1].startsWith(" ")).toBe(true);
		expect(visibleWidth(expandedLines[1])).toBe(expandedWidth);
		expect(expandedLines[2]).toBe("Task prompt:");
		expect(expandedLines[3]).toBe("");
		const promptBody = expandedLines.slice(4).join("\n");
		expect(promptBody).toContain("First line of the task");
		expect(expandedLines.join("\n")).not.toContain("ctrl+o full prompt");
		expectLinesWithinWidth(expandedLines, expandedWidth);
	});

	it("keeps expanded renderCall lines within a width narrower than the Task prompt label", async () => {
		const projectDir = join(root, "render-call-narrow-project");
		writeCustomProject(
			projectDir,
			["name: narrow-render-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool } = await setupLoadedProject(projectDir);
		const expanded = tool.renderCall({ task: "A task prompt that wraps across narrow lines" }, FAKE_THEME, {
			expanded: true,
		});
		const width = 8;
		const lines = expanded.render(width);
		expect(lines.length).toBeGreaterThan(4);
		expect(lines[2]).not.toBe("Task prompt:");
		expect(lines.join("\n")).toContain("Task");
		expect(lines.join("\n")).toContain("A task");
		expectLinesWithinWidth(lines, width);
	});

	it("renders completed success responses, keeps partial and missing-details empty, and keeps errors compact", async () => {
		const projectDir = join(root, "render-result-project");
		writeCustomProject(
			projectDir,
			["name: result-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool } = await setupLoadedProject(projectDir);

		const missing = tool.renderResult(
			{ content: [{ type: "text", text: "successful output text" }], details: undefined },
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		expect(missing.render(80)).toEqual([]);

		const partialDetails = {
			chain: "result-chain",
			task: "do work",
			status: "running",
			elapsedMs: 1500,
			steps: [
				{ agent: "planner", status: "running", elapsedMs: 1500, contextTokens: 10 },
				{ agent: "builder", status: "pending", elapsedMs: 0, contextTokens: 0 },
			],
		};
		const partial = tool.renderResult(
			{ content: [{ type: "text", text: "Running chain: result-chain" }], details: partialDetails },
			{ expanded: false, isPartial: true },
			FAKE_THEME,
			makeRenderContext({ isPartial: true }),
		);
		expect(partial.render(70)).toEqual([]);

		const doneDetails = {
			chain: "result-chain",
			task: "do work",
			status: "done",
			elapsedMs: 2500,
			fullOutput: "Final result output",
			steps: [
				{ agent: "planner", status: "done", elapsedMs: 1000, contextTokens: 10, output: "Plan" },
				{ agent: "builder", status: "done", elapsedMs: 1500, contextTokens: 20, output: "Final result output" },
			],
		};
		const done = tool.renderResult(
			{ content: [{ type: "text", text: "summary\n\nFinal result output" }], details: doneDetails },
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		const doneLines = done.render(80);
		expect(doneLines[0]).toBe("✓ result-chain 3s");
		expect(doneLines).toContain("Final output:");
		expect(doneLines.join("\n")).toContain("Final result output");
		expect(doneLines.join("\n")).not.toContain("Plan");
		expectLinesWithinWidth(doneLines, 80);

		const errorDetails = {
			chain: "result-chain",
			task: "do work",
			status: "error",
			elapsedMs: 500,
			fullOutput: "partial failure evidence",
			error: "Agent exited with code 1",
			steps: [
				{
					agent: "planner",
					status: "error",
					elapsedMs: 500,
					contextTokens: 10,
					error: "Agent exited with code 1",
					output: "partial failure evidence",
				},
			],
		};
		const failed = tool.renderResult(
			{ content: [{ type: "text", text: "summary\n\nFailed" }], details: errorDetails },
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		const failedLines = failed.render(80);
		const failedText = failedLines.join("\n");
		expect(failedText).toContain("result-chain");
		expect(failedText).toContain("error");
		expect(failedText).toContain("Agent exited with code 1");
		expect(failedText).not.toContain("partial failure evidence");
		expect(failedText).not.toContain("Planner");
		expect(failedText).not.toContain("Final output:");
		expectLinesWithinWidth(failedLines, 80);

		const duplicateDetails = {
			chain: "result-chain",
			task: "do work",
			status: "error",
			elapsedMs: 500,
			fullOutput: "same failure message",
			error: "Error: same failure message",
			steps: [
				{
					agent: "planner",
					status: "error",
					elapsedMs: 500,
					contextTokens: 10,
					error: "Error: same failure message",
					output: "same failure message",
				},
			],
		};
		const duplicate = tool.renderResult(
			{ content: [{ type: "text", text: "summary" }], details: duplicateDetails },
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		const duplicateText = duplicate.render(80).join("\n");
		expect(duplicateText.match(/same failure message/g)?.length).toBe(1);
		expect(duplicateText).not.toContain("Final output:");

		const missingDetailsError = tool.renderResult(
			{ content: [{ type: "text", text: "model fallback failure" }], details: undefined, isError: true },
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		const missingErrorLines = missingDetailsError.render(50);
		expect(missingErrorLines.join("\n")).toContain("model fallback failure");
		expect(missingErrorLines.join("\n")).toContain("result-chain");
		expectLinesWithinWidth(missingErrorLines, 50);

		const incompleteError = tool.renderResult(
			{ content: [{ type: "text", text: "incomplete details failure" }], details: { status: "error" }, isError: true },
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		expect(incompleteError.render(80).join("\n")).toContain("incomplete details failure");

		const isErrorFlag = tool.renderResult(
			{
				content: [{ type: "text", text: "flagged error" }],
				details: doneDetails,
				isError: true,
			},
			{ expanded: false, isPartial: false },
			FAKE_THEME,
			makeRenderContext(),
		);
		expect(isErrorFlag.render(80).join("\n")).toContain("flagged error");

		const hostMarkedError = renderPiResult(
			tool,
			{ content: [{ type: "text", text: "host marked fallback text" }], details: {} },
			{ isError: true },
		);
		expect(hostMarkedError.length).toBeGreaterThan(0);
		const hostMarkedText = hostMarkedError.join("\n");
		expect(hostMarkedText).toContain("✗ result-chain error");
		expect(hostMarkedText).toContain("host marked fallback text");
	});

	it("forwards expanded and partial renderer options for long successful output", async () => {
		const projectDir = join(root, "render-expanded-result-project");
		writeCustomProject(
			projectDir,
			["name: expanded-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool } = await setupLoadedProject(projectDir);
		const longOutput = `HEAD_MARKER\n\n${"x".repeat(12_000)}\n\nTAIL_MARKER`;
		const result = {
			content: [{ type: "text", text: "summary" }],
			details: {
				chain: "expanded-chain",
				task: "do work",
				status: "done",
				elapsedMs: 3000,
				fullOutput: longOutput,
				steps: [],
			},
		};

		const collapsed = tool.renderResult(result, { expanded: false, isPartial: false }, FAKE_THEME, makeRenderContext());
		const collapsedLines = collapsed.render(120);
		const collapsedText = collapsedLines.join("\n");
		expect(collapsedLines[0]).toBe("✓ expanded-chain 3s");
		expect(collapsedText).toContain("HEAD_MARKER");
		expect(collapsedText).toContain("ctrl+o show more output");
		expect(collapsedText).not.toContain("TAIL_MARKER");
		expectLinesWithinWidth(collapsedLines, 120);

		const expanded = tool.renderResult(
			result,
			{ expanded: true, isPartial: false },
			FAKE_THEME,
			makeRenderContext({ expanded: true }),
		);
		const expandedLines = expanded.render(120);
		const expandedText = expandedLines.join("\n");
		expect(expandedLines[0]).toBe("✓ expanded-chain 3s");
		expect(expandedText).toContain("HEAD_MARKER");
		expect(expandedText).toContain("TAIL_MARKER");
		expect(expandedText).not.toContain("show more output");
		expectLinesWithinWidth(expandedLines, 120);

		const partial = tool.renderResult(
			result,
			{ expanded: false, isPartial: true },
			FAKE_THEME,
			makeRenderContext({ isPartial: true }),
		);
		expect(partial.render(80)).toEqual([]);
	});

	it("renders configuration load failures marked by the host as errors", async () => {
		const projectDir = join(root, "render-config-error-project");
		const agentsDir = join(projectDir, CONFIG_DIR_NAME, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(agentsDir, "agent-chain.yaml"), "bogus: true\nsteps:\n  - agent: ./missing.md\n    prompt: hi\n", "utf8");
		const { tool, ctx } = await setupLoadedProject(projectDir);

		let thrown: unknown;
		try {
			await tool.execute("call-config-error", { task: "x" }, undefined, undefined, ctx);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const errorText = thrown instanceof Error ? thrown.message : String(thrown);
		expect(errorText).toContain('unknown root key "bogus"');

		const lines = renderPiResult(tool, { content: [{ type: "text", text: errorText }], details: {} }, { isError: true });
		expect(lines.length).toBeGreaterThan(0);
		const text = lines.join("\n");
		expect(text).toContain("✗ chain error");
		expect(text).toContain('unknown root key "bogus"');
	});
});
