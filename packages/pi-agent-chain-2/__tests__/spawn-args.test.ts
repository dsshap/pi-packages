import { describe, expect, it } from "vitest";
import type { ChainStep } from "../src/chain-config.js";
import { buildSpawnArgs, interpolatePrompt, resolveModel, resolvePiInvocation, resolveReasoning } from "../src/spawn-args.js";

function makeStep(overrides: Partial<ChainStep> = {}): ChainStep {
	return {
		agent: "planner",
		agentDef: {
			name: "planner",
			description: "Plans the work",
			body: "You are the planner.",
			sourcePath: "/bundled/planner.md",
		},
		prompt: "Do $INPUT for $ORIGINAL",
		systemPrompt: "append",
		extensions: [],
		promptTemplates: [],
		flags: [],
		...overrides,
	};
}

function captureError(fn: () => unknown): Error {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(Error);
		return error as Error;
	}
	throw new Error("Expected an error to be thrown");
}

function collectFlagValues(args: string[], flag: string): string[] {
	const values: string[] = [];
	for (let i = 0; i < args.length - 1; i++) {
		if (args[i] === flag) values.push(args[i + 1]);
	}
	return values;
}

describe("interpolatePrompt", () => {
	it("replaces all $INPUT and $ORIGINAL occurrences", () => {
		expect(interpolatePrompt("A $INPUT B $ORIGINAL C $INPUT", { input: "in", original: "orig" })).toBe("A in B orig C in");
	});

	it("preserves multiline substituted values", () => {
		expect(
			interpolatePrompt("before\n$INPUT\nafter $ORIGINAL\nend", {
				input: "line1\nline2",
				original: "orig1\norig2",
			}),
		).toBe("before\nline1\nline2\nafter orig1\norig2\nend");
	});

	it("replaces before punctuation and at end of string", () => {
		expect(interpolatePrompt("($INPUT), $INPUT. $INPUT!", { input: "IN", original: "OR" })).toBe("(IN), IN. IN!");
		expect(interpolatePrompt("$INPUT", { input: "IN", original: "OR" })).toBe("IN");
	});

	it("does not replace identifier-suffixed or unknown placeholders", () => {
		expect(
			interpolatePrompt("$INPUT_X $INPUTS $INPUT2 $ORIGINALS $INPU $ORIGINAL", {
				input: "IN",
				original: "OR",
			}),
		).toBe("$INPUT_X $INPUTS $INPUT2 $ORIGINALS $INPU OR");
	});

	it("is single-pass and does not re-expand substituted values", () => {
		expect(interpolatePrompt("$INPUT / $ORIGINAL", { input: "$ORIGINAL", original: "$INPUT" })).toBe("$ORIGINAL / $INPUT");
	});
});

describe("resolveModel", () => {
	it("returns an explicit step model verbatim", () => {
		expect(resolveModel("anthropic/claude-opus-4-7", { provider: "openai", id: "gpt-4" })).toBe("anthropic/claude-opus-4-7");
		expect(resolveModel(" anthropic/claude ", { provider: "openai", id: "gpt-4" })).toBe(" anthropic/claude ");
	});

	it("falls back to the orchestrator model for wildcard, empty, or whitespace step models", () => {
		const ctx = { provider: "openai", id: "gpt-4" };
		expect(resolveModel("*/*", ctx)).toBe("openai/gpt-4");
		expect(resolveModel("", ctx)).toBe("openai/gpt-4");
		expect(resolveModel("   ", ctx)).toBe("openai/gpt-4");
	});

	it("uses the orchestrator provider/id when no step model is set", () => {
		expect(resolveModel(undefined, { provider: "anthropic", id: "claude" })).toBe("anthropic/claude");
	});

	it("returns undefined when step and orchestrator model are unavailable or incomplete", () => {
		expect(resolveModel()).toBeUndefined();
		expect(resolveModel(undefined, undefined)).toBeUndefined();
		expect(resolveModel(undefined, null)).toBeUndefined();
		expect(resolveModel(undefined, { provider: "openai" })).toBeUndefined();
		expect(resolveModel(undefined, { id: "gpt-4" })).toBeUndefined();
		expect(resolveModel(undefined, { provider: "  ", id: "gpt-4" })).toBeUndefined();
		expect(resolveModel(undefined, { provider: "openai", id: "" })).toBeUndefined();
	});
});

describe("resolveReasoning", () => {
	it("prefers the step reasoning level over orchestrator thinking", () => {
		expect(resolveReasoning("high", "low")).toBe("high");
		expect(resolveReasoning("off", "high")).toBe("off");
	});

	it("falls back to non-empty orchestrator thinking", () => {
		expect(resolveReasoning(undefined, "medium")).toBe("medium");
		expect(resolveReasoning(undefined, " high ")).toBe("high");
	});

	it("returns undefined for missing, empty, or whitespace-only values", () => {
		expect(resolveReasoning()).toBeUndefined();
		expect(resolveReasoning(undefined, undefined)).toBeUndefined();
		expect(resolveReasoning(undefined, null)).toBeUndefined();
		expect(resolveReasoning(undefined, "")).toBeUndefined();
		expect(resolveReasoning(undefined, "   ")).toBeUndefined();
	});
});

describe("buildSpawnArgs", () => {
	it("builds minimal argv with base flags, append prompt, and interpolated prompt", () => {
		const step = makeStep({ prompt: "Task: $INPUT / $ORIGINAL" });
		const args = buildSpawnArgs({
			step,
			promptFilePath: "/tmp/prompt.md",
			input: "prev output",
			original: "task",
		});
		expect(args).toEqual([
			"--mode",
			"json",
			"-p",
			"--no-session",
			"--no-extensions",
			"--no-prompt-templates",
			"--no-skills",
			"--no-mcp",
			"--append-system-prompt",
			"/tmp/prompt.md",
			"--",
			"Task: prev output / task",
		]);
	});

	it("builds full argv with every optional field in order", () => {
		const step = makeStep({
			prompt: "Build $INPUT (orig $ORIGINAL)",
			systemPrompt: "replace",
			model: "anthropic/claude-opus-4-7",
			reasoning: "high",
			tools: "read,grep",
			excludeTools: "bash,write",
			noBuiltinTools: true,
			extensions: ["npm:chain-ext", "/abs/step-ext"],
			promptTemplates: ["/prompts/a.md", "/prompts/b.md"],
			flags: ["--tag", "research lab", ""],
		});
		const args = buildSpawnArgs({
			step,
			promptFilePath: "/tmp/system.md",
			input: "prev-output",
			original: "orig-task",
			sessionId: "sess-123",
			ctxModel: { provider: "openai", id: "gpt" },
			ctxThinking: "low",
		});
		expect(args).toEqual([
			"--mode",
			"json",
			"-p",
			"--no-session",
			"--session-id",
			"sess-123",
			"--no-extensions",
			"--no-prompt-templates",
			"--no-skills",
			"--no-mcp",
			"--system-prompt",
			"/tmp/system.md",
			"--model",
			"anthropic/claude-opus-4-7",
			"--thinking",
			"high",
			"--tools",
			"read,grep",
			"--exclude-tools",
			"bash,write",
			"--no-builtin-tools",
			"--extension",
			"npm:chain-ext",
			"--extension",
			"/abs/step-ext",
			"--prompt-template",
			"/prompts/a.md",
			"--prompt-template",
			"/prompts/b.md",
			"--tag",
			"research lab",
			"",
			"--",
			"Build prev-output (orig orig-task)",
		]);
	});

	it("falls back to orchestrator model and thinking level in argv", () => {
		const step = makeStep({ model: undefined, reasoning: undefined });
		const args = buildSpawnArgs({
			step,
			promptFilePath: "/tmp/prompt.md",
			input: "in",
			original: "orig",
			ctxModel: { provider: "openai", id: "gpt-4" },
			ctxThinking: "medium",
		});
		expect(args).toContain("--model");
		expect(args[args.indexOf("--model") + 1]).toBe("openai/gpt-4");
		expect(args).toContain("--thinking");
		expect(args[args.indexOf("--thinking") + 1]).toBe("medium");
	});

	it("emits append by default and replace when configured", () => {
		const appendArgs = buildSpawnArgs({
			step: makeStep({ systemPrompt: "append" }),
			promptFilePath: "/tmp/append.md",
			input: "in",
			original: "orig",
		});
		expect(appendArgs).toContain("--append-system-prompt");
		expect(appendArgs).not.toContain("--system-prompt");
		expect(appendArgs[appendArgs.indexOf("--append-system-prompt") + 1]).toBe("/tmp/append.md");

		const replaceArgs = buildSpawnArgs({
			step: makeStep({ systemPrompt: "replace" }),
			promptFilePath: "/tmp/replace.md",
			input: "in",
			original: "orig",
		});
		expect(replaceArgs).toContain("--system-prompt");
		expect(replaceArgs).not.toContain("--append-system-prompt");
		expect(replaceArgs[replaceArgs.indexOf("--system-prompt") + 1]).toBe("/tmp/replace.md");
	});

	it("emits --no-builtin-tools only when noBuiltinTools is true", () => {
		const base = { promptFilePath: "/tmp/prompt.md", input: "in", original: "orig" };
		expect(buildSpawnArgs({ ...base, step: makeStep({ noBuiltinTools: false }) })).not.toContain("--no-builtin-tools");
		expect(buildSpawnArgs({ ...base, step: makeStep({ noBuiltinTools: undefined }) })).not.toContain("--no-builtin-tools");
		expect(buildSpawnArgs({ ...base, step: makeStep({ noBuiltinTools: true }) })).toContain("--no-builtin-tools");
	});

	it("omits --session-id when sessionId is undefined, null, or empty", () => {
		const step = makeStep();
		const omitted: Array<string | null | undefined> = [undefined, null, ""];
		for (const sessionId of omitted) {
			const args = buildSpawnArgs({
				step,
				promptFilePath: "/tmp/prompt.md",
				input: "in",
				original: "orig",
				sessionId,
			});
			expect(args).not.toContain("--session-id");
			expect(args.slice(0, 5)).toEqual(["--mode", "json", "-p", "--no-session", "--no-extensions"]);
		}
	});

	it("accepts valid session ids", () => {
		const step = makeStep();
		for (const sessionId of ["a", "7", "abc", "A1", "sess-123", "a.b-c_d9"]) {
			const args = buildSpawnArgs({
				step,
				promptFilePath: "/tmp/prompt.md",
				input: "in",
				original: "orig",
				sessionId,
			});
			expect(args.slice(4, 6)).toEqual(["--session-id", sessionId]);
		}
	});

	it("throws a clear error for invalid session ids", () => {
		const step = makeStep();
		const invalidIds = ["-abc", "abc-", "_abc", "abc.", "a b", "a/b", "a\nb", "a\tb", "   ", "a:b"];
		for (const sessionId of invalidIds) {
			const error = captureError(() =>
				buildSpawnArgs({
					step,
					promptFilePath: "/tmp/prompt.md",
					input: "in",
					original: "orig",
					sessionId,
				}),
			);
			expect(error.message).toContain("Invalid session id");
			expect(error.message).toContain(JSON.stringify(sessionId));
		}
	});

	it("rejects an empty promptFilePath", () => {
		const error = captureError(() =>
			buildSpawnArgs({
				step: makeStep(),
				promptFilePath: "   ",
				input: "in",
				original: "orig",
			}),
		);
		expect(error.message).toContain("promptFilePath");
	});

	it("emits effective extensions and prompt templates in order without duplication", () => {
		const step = makeStep({
			extensions: ["npm:chain-ext", "/abs/chain-two", "npm:step-ext"],
			promptTemplates: ["/tpl/a.md", "/tpl/b.md"],
		});
		const args = buildSpawnArgs({
			step,
			promptFilePath: "/tmp/prompt.md",
			input: "in",
			original: "orig",
		});
		expect(args.filter((arg) => arg === "--extension")).toHaveLength(3);
		expect(collectFlagValues(args, "--extension")).toEqual(["npm:chain-ext", "/abs/chain-two", "npm:step-ext"]);
		expect(args.filter((arg) => arg === "--prompt-template")).toHaveLength(2);
		expect(collectFlagValues(args, "--prompt-template")).toEqual(["/tpl/a.md", "/tpl/b.md"]);
	});

	it("passes step flags verbatim before the -- separator and prompt", () => {
		const step = makeStep({
			flags: ["--tag", "research lab", ""],
			prompt: "Prompt $INPUT",
		});
		const args = buildSpawnArgs({
			step,
			promptFilePath: "/tmp/prompt.md",
			input: "in",
			original: "orig",
		});
		const separatorIndex = args.indexOf("--");
		expect(separatorIndex).toBeGreaterThan(0);
		expect(args.slice(separatorIndex - 3, separatorIndex)).toEqual(["--tag", "research lab", ""]);
		expect(args[separatorIndex + 1]).toBe("Prompt in");
		expect(args).toHaveLength(separatorIndex + 2);
	});
});

describe("resolvePiInvocation", () => {
	it("uses execPath + current script when argv1 is a real file", () => {
		const inputArgs = ["--mode", "json"];
		const result = resolvePiInvocation(inputArgs, {
			execPath: "/usr/bin/node",
			argv1: "/path/to/pi.js",
			fileExists: () => true,
		});
		expect(result).toEqual({ command: "/usr/bin/node", args: ["/path/to/pi.js", "--mode", "json"] });
		expect(result.args).not.toBe(inputArgs);
		expect(inputArgs).toEqual(["--mode", "json"]);
	});

	it("falls back to pi for missing scripts when execPath is node or bun", () => {
		const inputArgs = ["--mode", "json"];
		const execPaths = [
			"/usr/bin/node",
			"/usr/local/bin/bun",
			"/usr/bin/node.exe",
			"node",
			"bun.exe",
			"C:\\Program Files\\nodejs\\node.exe",
			"C:\\bun\\bun.exe",
		];
		for (const execPath of execPaths) {
			const result = resolvePiInvocation(inputArgs, {
				execPath,
				argv1: "/missing/pi.js",
				fileExists: () => false,
			});
			expect(result).toEqual({ command: "pi", args: ["--mode", "json"] });
			expect(result.args).not.toBe(inputArgs);
		}
	});

	it("falls back to pi for POSIX and Windows Bun virtual scripts even when fileExists returns true", () => {
		const inputArgs = ["--mode", "json"];
		const virtualScripts = ["/$bunfs/root/pi.js", "B:/~BUN/root/pi.js", "C:\\~BUN\\root\\pi.js"];
		for (const argv1 of virtualScripts) {
			const result = resolvePiInvocation(inputArgs, {
				execPath: "/usr/bin/node",
				argv1,
				fileExists: () => true,
			});
			expect(result).toEqual({ command: "pi", args: ["--mode", "json"] });
		}
	});

	it("uses execPath when script is missing and execPath is not node/bun", () => {
		const inputArgs = ["--mode", "json"];
		const result = resolvePiInvocation(inputArgs, {
			execPath: "/opt/pi/bin/pi",
			argv1: "/missing/pi.js",
			fileExists: () => false,
		});
		expect(result).toEqual({ command: "/opt/pi/bin/pi", args: ["--mode", "json"] });
	});

	it("skips the script branch when argv1 is null", () => {
		const inputArgs = ["--mode", "json"];
		let fileExistsCalls = 0;
		const result = resolvePiInvocation(inputArgs, {
			execPath: "/usr/bin/node",
			argv1: null,
			fileExists: () => {
				fileExistsCalls++;
				return true;
			},
		});
		expect(fileExistsCalls).toBe(0);
		expect(result).toEqual({ command: "pi", args: ["--mode", "json"] });
	});
});
