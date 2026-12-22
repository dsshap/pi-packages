import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	ctrlOHint,
	displayAgentName,
	formatElapsed,
	formatTokenPair,
	formatTokens,
	MODEL_OUTPUT_MAX_CHARS,
	truncateModelOutput,
} from "../src/format.js";

describe("format helpers", () => {
	it("formats agent names by splitting separators and capitalizing words", () => {
		expect(displayAgentName("planner")).toBe("Planner");
		expect(displayAgentName("plan-reviewer")).toBe("Plan Reviewer");
		expect(displayAgentName("code_reviewer")).toBe("Code Reviewer");
		expect(displayAgentName("--scout__agent--")).toBe("Scout Agent");
		expect(displayAgentName("builder")).toBe("Builder");
	});

	it("formats elapsed times with rounding, minute padding, and safe fallbacks", () => {
		expect(formatElapsed(0)).toBe("0s");
		expect(formatElapsed(-100)).toBe("0s");
		expect(formatElapsed(Number.NaN)).toBe("0s");
		expect(formatElapsed(Number.POSITIVE_INFINITY)).toBe("0s");
		expect(formatElapsed(Number.NEGATIVE_INFINITY)).toBe("0s");
		expect(formatElapsed(499)).toBe("0s");
		expect(formatElapsed(500)).toBe("1s");
		expect(formatElapsed(1499)).toBe("1s");
		expect(formatElapsed(1500)).toBe("2s");
		expect(formatElapsed(59_499)).toBe("59s");
		expect(formatElapsed(59_500)).toBe("1m 00s");
		expect(formatElapsed(60_000)).toBe("1m 00s");
		expect(formatElapsed(65_000)).toBe("1m 05s");
		expect(formatElapsed(125_000)).toBe("2m 05s");
		expect(formatElapsed(3_600_000)).toBe("60m 00s");
	});

	it("formats token thresholds and unknown context windows", () => {
		expect(formatTokens(0)).toBe("0");
		expect(formatTokens(-5)).toBe("0");
		expect(formatTokens(Number.NaN)).toBe("0");
		expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("0");
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1000)).toBe("1k");
		expect(formatTokens(1499)).toBe("1k");
		expect(formatTokens(1500)).toBe("2k");
		expect(formatTokens(12_000)).toBe("12k");
		expect(formatTokens(999_999)).toBe("1000k");
		expect(formatTokens(1_000_000)).toBe("1.0M");
		expect(formatTokens(1_250_000)).toBe("1.3M");

		expect(formatTokenPair(0, 0)).toBe("0/?");
		expect(formatTokenPair(0, -1)).toBe("0/?");
		expect(formatTokenPair(12_000, 1_000_000)).toBe("12k/1.0M");
		expect(formatTokenPair(500, Number.NaN)).toBe("500/?");
	});

	it("truncates model output below, at, and above 8000 characters", () => {
		expect(MODEL_OUTPUT_MAX_CHARS).toBe(8000);
		const below = "a".repeat(7999);
		const at = "b".repeat(8000);
		expect(truncateModelOutput(below)).toBe(below);
		expect(truncateModelOutput(at)).toBe(at);

		const above = "c".repeat(8001);
		const truncated = truncateModelOutput(above);
		const notice = "\n\n... [truncated]";
		expect(truncated.length).toBe(8000);
		expect(truncated.endsWith(notice)).toBe(true);
		expect(truncated).toBe(`${"c".repeat(8000 - notice.length)}${notice}`);
		expect(truncateModelOutput("d".repeat(20_000)).length).toBe(8000);
	});

	it("composes the exact ctrl+o hint", () => {
		const fg = vi.fn((color: string, text: string) => `<${color}>${text}</${color}>`);
		const theme = { fg } as unknown as Theme;
		expect(ctrlOHint(theme, "collapse")).toBe("<dim>ctrl+o</dim> <muted>collapse</muted>");
		expect(fg).toHaveBeenCalledWith("dim", "ctrl+o");
		expect(fg).toHaveBeenCalledWith("muted", "collapse");
	});
});
