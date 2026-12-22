import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension, { _supervisorInternals } from "../extensions/index.js";
import { resolvePiInvocation } from "../src/spawn-args.js";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn() };
});

const spawnMock = vi.mocked(spawn);

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface CapturedTool {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: {
		type?: string;
		properties?: Record<string, { type?: string }>;
		required?: string[];
	};
	executionMode?: string;
	execute: (
		toolCallId: string,
		params: { task: string },
		signal: AbortSignal | undefined,
		onUpdate: ((result: unknown) => void) | undefined,
		ctx: ExtensionContext,
	) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean }>;
	renderCall: (args: { task: string }, theme: Theme, context: { expanded: boolean }) => Component;
	renderResult: (
		result: { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean },
		options: { expanded: boolean; isPartial: boolean },
		theme: Theme,
		context: ToolRendererContext,
	) => Component;
}

interface FakePi {
	pi: ExtensionAPI;
	registerFlag: ReturnType<typeof vi.fn>;
	registerTool: ReturnType<typeof vi.fn>;
	registerCommand: ReturnType<typeof vi.fn>;
	getFlag: ReturnType<typeof vi.fn>;
	appendUsage: ReturnType<typeof vi.fn>;
	on: ReturnType<typeof vi.fn>;
	tools: Record<string, unknown>[];
	handlers: Record<string, Handler[]>;
}

interface FakeCtxResult {
	ctx: ExtensionContext;
	notify: ReturnType<typeof vi.fn>;
	setStatus: ReturnType<typeof vi.fn>;
	setWidget: ReturnType<typeof vi.fn>;
}

const FAKE_THEME = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
} as unknown as Theme;

interface ToolRendererContext {
	expanded: boolean;
	isPartial: boolean;
	isError: boolean;
}

function makeRenderContext(overrides: Partial<ToolRendererContext> = {}): ToolRendererContext {
	return {
		expanded: false,
		isPartial: false,
		isError: false,
		...overrides,
	};
}

function renderPiResult(
	tool: CapturedTool,
	payload: { content: Array<{ type: string; text?: string }>; details?: unknown },
	overrides: { expanded?: boolean; isPartial?: boolean; isError?: boolean } = {},
	width = 80,
): readonly string[] {
	const options = { expanded: overrides.expanded ?? false, isPartial: overrides.isPartial ?? false };
	return tool
		.renderResult(
			{ content: payload.content, details: payload.details },
			options,
			FAKE_THEME,
			makeRenderContext({ ...options, isError: overrides.isError ?? false }),
		)
		.render(width);
}

let root: string;
let agentDir: string;
let previousAgentDir: string | undefined;

function makeFakePi(flagValue?: string): FakePi {
	const tools: Record<string, unknown>[] = [];
	const handlers: Record<string, Handler[]> = {};
	const registerFlag = vi.fn();
	const registerTool = vi.fn((tool: unknown) => {
		tools.push(tool as Record<string, unknown>);
	});
	const registerCommand = vi.fn();
	const getFlag = vi.fn(() => flagValue);
	const appendUsage = vi.fn();
	const on = vi.fn((event: string, handler: Handler) => {
		const list = handlers[event] ?? [];
		list.push(handler);
		handlers[event] = list;
		return () => {};
	});
	const pi = {
		registerFlag,
		registerTool,
		registerCommand,
		getFlag,
		appendUsage,
		on,
	} as unknown as ExtensionAPI;
	return { pi, registerFlag, registerTool, registerCommand, getFlag, appendUsage, on, tools, handlers };
}

function makeFakeCtx(options: {
	cwd: string;
	mode?: ExtensionContext["mode"];
	hasUI?: boolean;
	trusted?: boolean;
	model?: { provider: string; id: string; contextWindow?: number };
	thinkingLevel?: string;
	sessionId?: string;
}): FakeCtxResult {
	const notify = vi.fn();
	const setStatus = vi.fn();
	const setWidget = vi.fn();
	const ui = { notify, setStatus, setWidget };
	const ctx = {
		ui,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		cwd: options.cwd,
		sessionManager: {
			getSessionId: () => options.sessionId ?? "sess-123",
		},
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		isProjectTrusted: () => options.trusted ?? true,
	} as unknown as ExtensionContext;
	return { ctx, notify, setStatus, setWidget };
}

function makeFakeTui(): { tui: TUI; requestRender: ReturnType<typeof vi.fn> } {
	const requestRender = vi.fn();
	return { tui: { requestRender } as unknown as TUI, requestRender };
}

function agentMarkdown(name: string, body: string, description: string): string {
	return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

function writeProjectChain(
	projectDir: string,
	chainName = "test-chain",
	description = "Test chain description",
): { agentsDir: string; configPath: string } {
	const agentsDir = join(projectDir, CONFIG_DIR_NAME, "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "planner.md"), agentMarkdown("planner", "Planner body", "Plans the work"), "utf8");
	writeFileSync(join(agentsDir, "builder.md"), agentMarkdown("builder", "Builder body", "Builds the work"), "utf8");
	writeFileSync(
		join(agentsDir, "orchestrator.md"),
		agentMarkdown("orchestrator", "Orchestrator body", "Orchestrates the work"),
		"utf8",
	);
	const configPath = join(agentsDir, "agent-chain.yaml");
	writeFileSync(
		configPath,
		[
			`name: ${chainName}`,
			`description: ${description}`,
			"orchestrator: ./orchestrator.md",
			"steps:",
			"  - agent: ./planner.md",
			'    prompt: "Plan: $INPUT"',
			"  - agent: ./builder.md",
			'    prompt: "Build: $INPUT"',
			"",
		].join("\n"),
		"utf8",
	);
	return { agentsDir, configPath };
}

function writeCustomProject(
	projectDir: string,
	yamlLines: string[],
	agents: Array<{ file?: string; name: string; description: string; body: string }>,
): { agentsDir: string; configPath: string } {
	const agentsDir = join(projectDir, CONFIG_DIR_NAME, "agents");
	mkdirSync(agentsDir, { recursive: true });
	for (const agent of agents) {
		const file = agent.file ?? `${agent.name}.md`;
		writeFileSync(join(agentsDir, file), agentMarkdown(agent.name, agent.body, agent.description), "utf8");
	}
	const configPath = join(agentsDir, "agent-chain.yaml");
	writeFileSync(configPath, `${yamlLines.join("\n")}\n`, "utf8");
	return { agentsDir, configPath };
}

function makeAssistantMessage(
	text: string,
	options: {
		usage?: unknown;
		provider?: string;
		model?: string;
		stopReason?: string;
		errorMessage?: string;
	} = {},
): Record<string, unknown> {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		...(options.usage !== undefined ? { usage: options.usage } : {}),
		provider: options.provider ?? "anthropic",
		model: options.model ?? "claude-test",
		stopReason: options.stopReason ?? "stop",
		...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
	};
}

function messageEndLine(message: unknown): string {
	return `${JSON.stringify({ type: "message_end", message })}\n`;
}

type SpawnScript = (child: FakeChild, argv: string[], options: Record<string, unknown>, callIndex: number) => void;

function mockSpawnScripts(
	scripts: SpawnScript[],
	onSpawn?: (argv: string[], options: Record<string, unknown>, callIndex: number) => void,
): void {
	let callIndex = 0;
	spawnMock.mockImplementation((_command: unknown, args: unknown, options: unknown) => {
		const index = callIndex++;
		const child = new FakeChild();
		const argv = args as string[];
		const opts = options as Record<string, unknown>;
		onSpawn?.(argv, opts, index);
		const script = scripts[index] ?? scripts[scripts.length - 1];
		if (script) {
			setImmediate(() => script(child, argv, opts, index));
		}
		return child as unknown as ChildProcess;
	});
}

function mockSpawnManual(onSpawn?: (argv: string[], options: Record<string, unknown>, callIndex: number) => void): FakeChild[] {
	const children: FakeChild[] = [];
	spawnMock.mockImplementation((_command: unknown, args: unknown, options: unknown) => {
		const index = children.length;
		const child = new FakeChild();
		children.push(child);
		const argv = args as string[];
		const opts = options as Record<string, unknown>;
		onSpawn?.(argv, opts, index);
		return child as unknown as ChildProcess;
	});
	return children;
}

function piArgsFromSpawnArgs(spawnArgs: readonly unknown[]): string[] {
	const args = spawnArgs as string[];
	const prefix = resolvePiInvocation([]).args;
	expect(args.slice(0, prefix.length)).toEqual(prefix);
	return args.slice(prefix.length);
}

function promptPathFromPiArgs(piArgs: string[]): string {
	const flag = piArgs.includes("--system-prompt") ? "--system-prompt" : "--append-system-prompt";
	const index = piArgs.indexOf(flag);
	expect(index).toBeGreaterThanOrEqual(0);
	return piArgs[index + 1];
}

function scheduleChildClose(child: FakeChild, code: number | null = 0): void {
	setImmediate(() => {
		child.stdout.end();
		child.stderr.end();
		child.emit("close", code);
	});
}

function firstTool(fake: FakePi): CapturedTool {
	expect(fake.tools).toHaveLength(1);
	return fake.tools[0] as unknown as CapturedTool;
}

beforeEach(() => {
	previousAgentDir = process.env[ENV_AGENT_DIR];
	root = mkdtempSync(join(tmpdir(), "pi-chain-ext-"));
	agentDir = join(root, "agent");
	process.env[ENV_AGENT_DIR] = agentDir;
	spawnMock.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	delete process.env.PI_CHAIN_TEST_ENV;
	if (previousAgentDir === undefined) {
		delete process.env[ENV_AGENT_DIR];
	} else {
		process.env[ENV_AGENT_DIR] = previousAgentDir;
	}
	rmSync(root, { recursive: true, force: true });
});

describe("package layout", () => {
	it("has the expected package manifest and extension entry", () => {
		expect(existsSync(join(PACKAGE_ROOT, "extensions", "index.ts"))).toBe(true);
		const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
			name: string;
			type: string;
			pi: { extensions: string[] };
			files: string[];
			dependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		expect(pkg.name).toBe("@dsshap/pi-agent-chain-2");
		expect(pkg.type).toBe("module");
		expect(pkg.pi.extensions).toEqual(["./extensions/index.ts"]);
		for (const entry of ["extensions/", "src/", "agents/", "README.md", "LICENSE", "spec/"]) {
			expect(pkg.files).toContain(entry);
		}
		expect(pkg.dependencies?.["js-yaml"]).toBeDefined();
		expect(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"]).toBe("^1.10.0");
		expect(pkg.peerDependencies?.["@earendil-works/pi-tui"]).toBe("^1.10.0");
		expect(pkg.dependencies?.["@dsshap/pi-subagent-flags"]).toBeUndefined();
		expect(pkg.peerDependencies?.["@dsshap/pi-subagent-flags"]).toBeUndefined();
	});
});

describe("extension registration and tool shape", () => {
	it("registers the flag and only the run_chain tool without reading flags at factory time", () => {
		const fake = makeFakePi("some-flag.yaml");
		extension(fake.pi);

		expect(fake.getFlag).not.toHaveBeenCalled();
		expect(fake.registerFlag).toHaveBeenCalledWith("agent-chain", {
			description: expect.any(String),
			type: "string",
		});
		expect(fake.registerCommand).not.toHaveBeenCalled();
		expect(fake.registerTool).toHaveBeenCalledTimes(1);
		expect(fake.tools).toHaveLength(1);

		const tool = firstTool(fake);
		expect(tool.name).toBe("run_chain");
		expect(typeof tool.label).toBe("string");
		expect(tool.label.length).toBeGreaterThan(0);
		expect(typeof tool.description).toBe("string");
		expect(tool.description.length).toBeGreaterThan(0);
		expect(tool.promptSnippet).toContain("run_chain");
		expect(Array.isArray(tool.promptGuidelines)).toBe(true);
		const guidelines = tool.promptGuidelines ?? [];
		expect(guidelines.length).toBeGreaterThan(0);
		for (const guideline of guidelines) {
			expect(guideline).toContain("run_chain");
		}
		const allGuidelines = guidelines.join(" ");
		expect(allGuidelines).toMatch(/prefer/i);
		expect(allGuidelines).toMatch(/verify/i);
		expect(allGuidelines).toMatch(/feedback/i);
		expect(allGuidelines).toMatch(/repeat/i);
		expect(tool.executionMode).toBe("sequential");
		expect(tool.parameters.type).toBe("object");
		expect(tool.parameters.properties?.task?.type).toBe("string");
		expect(tool.parameters.required).toContain("task");
		expect(typeof tool.execute).toBe("function");
		expect(typeof tool.renderCall).toBe("function");
		expect(typeof tool.renderResult).toBe("function");
	});
});

describe("session lifecycle, prompt injection, and warnings", () => {
	it("loads global config with relative agents when no project config exists", async () => {
		const projectDir = join(root, "empty-project");
		mkdirSync(projectDir, { recursive: true });
		const globalExtDir = join(agentDir, "extensions");
		const globalAgentsDir = join(globalExtDir, "agents");
		mkdirSync(globalAgentsDir, { recursive: true });
		writeFileSync(
			join(globalAgentsDir, "custom.md"),
			agentMarkdown("custom-agent", "Custom global body", "Runs globally"),
			"utf8",
		);
		writeFileSync(
			join(globalExtDir, "agent-chain.yaml"),
			["name: global-chain", "steps:", "  - agent: ./agents/custom.md", '    prompt: "Do $INPUT"', ""].join("\n"),
			"utf8",
		);
		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, notify, setStatus } = makeFakeCtx({ cwd: projectDir, mode: "tui", trusted: true });
		await fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		expect(notify).not.toHaveBeenCalledWith(expect.anything(), "error");
		expect(notify).not.toHaveBeenCalledWith(expect.anything(), "warning");
		expect(setStatus).toHaveBeenCalledWith("agent-chain", "Chain(global): global-chain (1)");

		const sections: Record<string, string> = {};
		await fake.handlers.before_agent_start?.[0]?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "do the work",
				systemPrompt: "BASE",
				systemPromptOptions: { sections },
			},
			ctx,
		);
		expect(sections["agent-chain"]).toContain("## Agent Chain: global-chain");
		expect(sections["agent-chain"]).toContain("Custom Agent");
		expect(sections["agent-chain"]).toContain("Runs globally");
	});

	it("loads trusted project config, mounts widget, injects system prompt, and reloads on a new session", async () => {
		const projectDir = join(root, "project");
		writeProjectChain(projectDir);
		const fake = makeFakePi();
		extension(fake.pi);
		const sessionStart = fake.handlers.session_start?.[0];
		const beforeAgentStart = fake.handlers.before_agent_start?.[0];
		expect(sessionStart).toBeDefined();
		expect(beforeAgentStart).toBeDefined();

		const { ctx, notify, setStatus, setWidget } = makeFakeCtx({ cwd: projectDir, mode: "tui", trusted: true });
		await sessionStart?.({ type: "session_start", reason: "startup" }, ctx);

		expect(notify).not.toHaveBeenCalledWith(expect.anything(), "error");
		expect(setStatus).toHaveBeenCalledWith("agent-chain", undefined);
		expect(setStatus).toHaveBeenCalledWith("agent-chain", "Chain(project): test-chain (2)");
		const factoryCall = setWidget.mock.calls.find((call) => typeof call[1] === "function");
		expect(factoryCall).toBeDefined();
		const factory = factoryCall?.[1] as (tui: TUI, theme: Theme) => Component & { dispose?: () => void };
		const { tui } = makeFakeTui();
		const component = factory(tui, FAKE_THEME);
		const lines = component.render(80);
		expect(Array.isArray(lines)).toBe(true);
		expect(lines.length).toBeGreaterThan(0);
		expect(lines.join("\n")).toContain("test-chain (project)");
		component.invalidate();
		expect(component.render(80).length).toBeGreaterThan(0);
		expect(typeof component.dispose).toBe("function");
		component.dispose?.();

		const sections: Record<string, string> = {};
		const event = {
			type: "before_agent_start",
			messageType: "user",
			prompt: "do the work",
			systemPrompt: "BASE",
			systemPromptOptions: { sections },
		};
		const result = await beforeAgentStart?.(event, ctx);
		expect(result).toBeUndefined();
		expect(Object.hasOwn(result ?? {}, "systemPrompt")).toBe(false);
		const block = sections["agent-chain"];
		expect(block).toBeDefined();
		expect(block).toContain("## Agent Chain: test-chain");
		expect(block).toContain("Test chain description");
		expect(block).toContain("Flow: Planner → Builder");
		expect(block).toContain("1. **Planner** — Plans the work");
		expect(block).toContain("2. **Builder** — Builds the work");
		expect(block).toContain("Orchestrator body");

		const customSections: Record<string, string> = {};
		const customEvent = {
			type: "before_agent_start",
			messageType: "custom",
			message: { customType: "test" },
			systemPrompt: "BASE",
			systemPromptOptions: { sections: customSections },
		};
		const customResult = await beforeAgentStart?.(customEvent, ctx);
		expect(customResult).toBeUndefined();
		expect(customSections["agent-chain"]).toBe(block);

		const secondProject = join(root, "second-project");
		writeProjectChain(secondProject, "second-chain", "Second description");
		const secondCtx = makeFakeCtx({ cwd: secondProject, mode: "tui", trusted: true });
		await sessionStart?.({ type: "session_start", reason: "new" }, secondCtx.ctx);
		const reloadSections: Record<string, string> = { "agent-chain": block };
		await beforeAgentStart?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "again",
				systemPrompt: "BASE",
				systemPromptOptions: { sections: reloadSections },
			},
			secondCtx.ctx,
		);
		expect(reloadSections["agent-chain"]).toContain("## Agent Chain: second-chain");
		expect(reloadSections["agent-chain"]).not.toContain("test-chain");
	});

	it("routes config warnings to ui.notify as warnings without console.warn", async () => {
		const projectDir = join(root, "warn-project");
		const { agentsDir } = writeProjectChain(projectDir);
		writeFileSync(
			join(agentsDir, "planner.md"),
			"---\nname: planner\ndescription: Plans\nextra: ignored\n---\nPlanner body\n",
			"utf8",
		);
		const fake = makeFakePi();
		extension(fake.pi);
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { ctx, notify } = makeFakeCtx({ cwd: projectDir, mode: "tui", trusted: true });

		await fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		expect(notify).toHaveBeenCalledWith(expect.stringContaining("planner.md"), "warning");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('"extra"'), "warning");
		expect(warnSpy).not.toHaveBeenCalled();
	});

	it("clears UI and resets state on session_shutdown idempotently", async () => {
		const projectDir = join(root, "shutdown-project");
		writeProjectChain(projectDir);
		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, notify, setStatus, setWidget } = makeFakeCtx({ cwd: projectDir, mode: "tui", trusted: true });
		const sessionStart = fake.handlers.session_start?.[0];
		const sessionShutdown = fake.handlers.session_shutdown?.[0];
		const beforeAgentStart = fake.handlers.before_agent_start?.[0];
		await sessionStart?.({ type: "session_start", reason: "startup" }, ctx);
		const widgetCallsBefore = setWidget.mock.calls.length;
		const statusCallsBefore = setStatus.mock.calls.length;
		await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(setWidget.mock.calls.length).toBeGreaterThan(widgetCallsBefore);
		expect(setWidget).toHaveBeenLastCalledWith("agent-chain", undefined);
		expect(setStatus.mock.calls.length).toBeGreaterThan(statusCallsBefore);
		expect(setStatus).toHaveBeenLastCalledWith("agent-chain", undefined);
		expect(notify).not.toHaveBeenCalledWith(expect.anything(), "error");
		const widgetCallsAfter = setWidget.mock.calls.length;
		const statusCallsAfter = setStatus.mock.calls.length;
		await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(setWidget.mock.calls.length).toBe(widgetCallsAfter);
		expect(setStatus.mock.calls.length).toBe(statusCallsAfter);
		const sections: Record<string, string> = {};
		const result = await beforeAgentStart?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "after shutdown",
				systemPrompt: "BASE",
				systemPromptOptions: { sections },
			},
			ctx,
		);
		expect(result).toBeUndefined();
		expect(sections).toEqual({});
	});

	it("reports load failures, skips prompt injection, and rejects tool execution", async () => {
		const projectDir = join(root, "bad-project");
		const agentsDir = join(projectDir, CONFIG_DIR_NAME, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(agentsDir, "agent-chain.yaml"), "bogus: true\nsteps:\n  - agent: ./missing.md\n    prompt: hi\n", "utf8");
		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, notify } = makeFakeCtx({ cwd: projectDir, mode: "tui", trusted: true });
		await fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "startup" }, ctx);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('unknown root key "bogus"'), "error");

		const sections: Record<string, string> = {};
		const beforeResult = await fake.handlers.before_agent_start?.[0]?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "x",
				systemPrompt: "BASE",
				systemPromptOptions: { sections },
			},
			ctx,
		);
		expect(beforeResult).toBeUndefined();
		expect(sections).toEqual({});

		const tool = firstTool(fake);
		await expect(tool.execute("id", { task: "x" }, undefined, undefined, ctx)).rejects.toThrow(/unknown root key "bogus"/);
	});

	it("resets widget, status, step state, and timers when session_start switches projects", async () => {
		const projectA = join(root, "reload-project-a");
		writeCustomProject(
			projectA,
			["name: alpha-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Alpha $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { fake, tool, ctx, setWidget } = await setupLoadedProject(projectA);
		const factoryA = widgetFactoryFrom(setWidget);
		const { tui } = makeFakeTui();
		const componentA = factoryA(tui, FAKE_THEME);

		vi.useFakeTimers();
		const childrenA = mockSpawnManual();
		const executePromiseA = tool.execute("call-alpha", { task: "A" }, undefined, undefined, ctx);
		expect(childrenA).toHaveLength(1);
		childrenA[0].stdout.write(messageEndLine(makeAssistantMessage("ALPHA_OUTPUT")));
		await Promise.resolve();
		childrenA[0].stdout.end();
		childrenA[0].stderr.end();
		childrenA[0].emit("close", 0);
		const resultA = await executePromiseA;
		expect(resultA.isError).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		const alphaLines = componentA.render(80).join("\n");
		expect(alphaLines).toContain("alpha-chain");
		expect(alphaLines).toContain("Planner");

		const projectB = join(root, "reload-project-b");
		writeCustomProject(
			projectB,
			[
				"name: beta-chain",
				"steps:",
				"  - agent: ./scout.md",
				'    prompt: "Beta $INPUT"',
				"  - agent: ./documenter.md",
				'    prompt: "Document $INPUT"',
			],
			[
				{ name: "scout", description: "Scouts", body: "Scout body" },
				{ name: "documenter", description: "Documents", body: "Documenter body" },
			],
		);
		const ctxBKit = makeFakeCtx({ cwd: projectB, mode: "tui", trusted: true });
		await fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "new" }, ctxBKit.ctx);
		expect(ctxBKit.setWidget).toHaveBeenNthCalledWith(1, "agent-chain", undefined);
		expect(ctxBKit.setStatus).toHaveBeenNthCalledWith(1, "agent-chain", undefined);
		expect(ctxBKit.setStatus).toHaveBeenCalledWith("agent-chain", "Chain(project): beta-chain (2)");
		expect(ctxBKit.setWidget).toHaveBeenCalledWith("agent-chain", expect.any(Function));
		const factoryB = widgetFactoryFrom(ctxBKit.setWidget);
		const componentB = factoryB(tui, FAKE_THEME);
		const betaLines = componentB.render(80).join("\n");
		expect(betaLines).toContain("beta-chain");
		expect(betaLines).not.toContain("alpha-chain");
		expect(betaLines).not.toContain("Planner");
		expect(vi.getTimerCount()).toBe(0);

		const sectionsB: Record<string, string> = {};
		await fake.handlers.before_agent_start?.[0]?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "beta",
				systemPrompt: "BASE",
				systemPromptOptions: { sections: sectionsB },
			},
			ctxBKit.ctx,
		);
		expect(sectionsB["agent-chain"]).toContain("beta-chain");
		expect(sectionsB["agent-chain"]).toContain("Scout");
		expect(sectionsB["agent-chain"]).toContain("Documenter");
		expect(sectionsB["agent-chain"]).not.toContain("alpha-chain");

		writeCustomProject(
			projectB,
			["name: gamma-chain", "steps:", "  - agent: ./builder.md", '    prompt: "Build $INPUT"'],
			[{ name: "builder", description: "Builds", body: "Builder body" }],
		);
		const ctxB2Kit = makeFakeCtx({ cwd: projectB, mode: "tui", trusted: true });
		await fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "reload" }, ctxB2Kit.ctx);
		expect(ctxB2Kit.setStatus).toHaveBeenCalledWith("agent-chain", "Chain(project): gamma-chain (1)");
		const sectionsGamma: Record<string, string> = {};
		await fake.handlers.before_agent_start?.[0]?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "gamma",
				systemPrompt: "BASE",
				systemPromptOptions: { sections: sectionsGamma },
			},
			ctxB2Kit.ctx,
		);
		expect(sectionsGamma["agent-chain"]).toContain("gamma-chain");
		expect(sectionsGamma["agent-chain"]).toContain("Builder");
		expect(sectionsGamma["agent-chain"]).not.toContain("beta-chain");
	});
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

	it("renders empty result bodies unless the result failed, with compact error fallback", async () => {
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
		expect(done.render(80)).toEqual([]);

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

async function setupLoadedProject(projectDir: string, overrides: Partial<Parameters<typeof makeFakeCtx>[0]> = {}) {
	const fake = makeFakePi();
	extension(fake.pi);
	const kit = makeFakeCtx({
		cwd: projectDir,
		mode: "tui",
		trusted: true,
		model: { provider: "anthropic", id: "claude-test" },
		thinkingLevel: "high",
		sessionId: "sess-123",
		...overrides,
	});
	await fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "startup" }, kit.ctx);
	return { fake, tool: firstTool(fake), ...kit };
}

function widgetFactoryFrom(
	setWidget: ReturnType<typeof vi.fn>,
): (tui: TUI, theme: Theme) => Component & { dispose?: () => void } {
	const call = setWidget.mock.calls.find((args) => typeof args[1] === "function");
	expect(call).toBeDefined();
	return call?.[1] as (tui: TUI, theme: Theme) => Component & { dispose?: () => void };
}

describe("run_chain tool.execute with mocked spawn", () => {
	it("forwards full spawn args and env, creates mode-0600 prompt files, cleans temps, and chains outputs", async () => {
		const projectDir = join(root, "spawn-project");
		const { agentsDir } = writeCustomProject(
			projectDir,
			[
				"name: spawn-chain",
				"description: Spawn chain description",
				"extensions:",
				"  - npm:chain-ext",
				"steps:",
				"  - agent: ./planner.md",
				'    prompt: "Plan $INPUT for $ORIGINAL"',
				"    system-prompt: replace",
				"    model: anthropic/claude-opus-4-7",
				"    reasoning: medium",
				"    tools: read,grep",
				"    exclude-tools: [bash, write]",
				"    no-builtin-tools: true",
				"    extensions: [npm:step-ext]",
				"    prompt-templates: ./prompt-a.md",
				'    flags: ["--tag", "research lab", ""]',
				"  - agent: ./builder.md",
				'    prompt: "Build $INPUT for $ORIGINAL"',
				"    extensions: [npm:step-only]",
				"    prompt-templates: [./prompt-b.md]",
				"    flags: \"--flag 'a b'\"",
			],
			[
				{ name: "planner", description: "Plans", body: "Planner body for temp file" },
				{ name: "builder", description: "Builds", body: "Builder body for temp file" },
			],
		);
		writeFileSync(join(agentsDir, "prompt-a.md"), "A", "utf8");
		writeFileSync(join(agentsDir, "prompt-b.md"), "B", "utf8");
		const { tool, ctx } = await setupLoadedProject(projectDir);
		process.env.PI_CHAIN_TEST_ENV = "inherited-value";

		const inspected: Array<{ path: string; content: string; mode: number }> = [];
		mockSpawnScripts(
			[
				(child) => {
					child.stdout.write(messageEndLine(makeAssistantMessage("PLAN_OUTPUT")));
					scheduleChildClose(child, 0);
				},
				(child) => {
					child.stdout.write(messageEndLine(makeAssistantMessage("FINAL_OUTPUT")));
					scheduleChildClose(child, 0);
				},
			],
			(argv) => {
				const promptPath = promptPathFromPiArgs(piArgsFromSpawnArgs(argv));
				inspected.push({
					path: promptPath,
					content: readFileSync(promptPath, "utf8"),
					mode: statSync(promptPath).mode & 0o777,
				});
			},
		);

		const updates: unknown[] = [];
		const result = await tool.execute("call-1", { task: "TASK" }, undefined, (update) => updates.push(update), ctx);

		expect(spawnMock).toHaveBeenCalledTimes(2);
		const expectedInvocation = resolvePiInvocation([]);
		expect(spawnMock.mock.calls[0][0]).toBe(expectedInvocation.command);
		const firstOptions = spawnMock.mock.calls[0][2] as {
			cwd?: string;
			shell?: boolean;
			stdio?: string[];
			env?: Record<string, string>;
		};
		expect(firstOptions.cwd).toBe(projectDir);
		expect(firstOptions.shell).toBe(false);
		expect(firstOptions.stdio).toEqual(["ignore", "pipe", "pipe"]);
		expect(firstOptions.env?.PI_CHAIN_TEST_ENV).toBe("inherited-value");

		const firstPiArgs = piArgsFromSpawnArgs(spawnMock.mock.calls[0][1] as unknown[]);
		const firstPromptPath = promptPathFromPiArgs(firstPiArgs);
		expect(firstPiArgs).toEqual([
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
			firstPromptPath,
			"--model",
			"anthropic/claude-opus-4-7",
			"--thinking",
			"medium",
			"--tools",
			"read,grep",
			"--exclude-tools",
			"bash,write",
			"--no-builtin-tools",
			"--extension",
			"npm:chain-ext",
			"--extension",
			"npm:step-ext",
			"--prompt-template",
			join(agentsDir, "prompt-a.md"),
			"--tag",
			"research lab",
			"",
			"--",
			"Plan TASK for TASK",
		]);

		const secondPiArgs = piArgsFromSpawnArgs(spawnMock.mock.calls[1][1] as unknown[]);
		const secondPromptPath = promptPathFromPiArgs(secondPiArgs);
		expect(secondPiArgs).toEqual([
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
			"--append-system-prompt",
			secondPromptPath,
			"--model",
			"anthropic/claude-test",
			"--thinking",
			"high",
			"--extension",
			"npm:chain-ext",
			"--extension",
			"npm:step-only",
			"--prompt-template",
			join(agentsDir, "prompt-b.md"),
			"--flag",
			"a b",
			"--",
			"Build PLAN_OUTPUT for TASK",
		]);

		expect(inspected).toHaveLength(2);
		expect(inspected[0].content).toBe("Planner body for temp file");
		expect(inspected[1].content).toBe("Builder body for temp file");
		expect(inspected[0].mode).toBe(0o600);
		expect(inspected[1].mode).toBe(0o600);
		for (const item of inspected) {
			expect(existsSync(item.path)).toBe(false);
			expect(existsSync(dirname(item.path))).toBe(false);
		}

		expect(result.isError).toBeUndefined();
		const details = result.details as {
			status: string;
			fullOutput: string;
			steps: Array<{ status: string; output?: string; model?: string; contextTokens?: number }>;
		};
		expect(details.status).toBe("done");
		expect(details.fullOutput).toBe("FINAL_OUTPUT");
		expect(details.steps.map((step) => step.status)).toEqual(["done", "done"]);
		expect(details.steps.map((step) => step.output)).toEqual(["PLAN_OUTPUT", "FINAL_OUTPUT"]);
		expect(details.steps.map((step) => step.contextTokens)).toEqual([0, 0]);
		expect(result.content[0].text).toContain("FINAL_OUTPUT");
		expect(updates.length).toBeGreaterThan(0);
		const partialUpdates = updates as Array<{
			details?: { steps?: Array<{ status?: string; contextTokens?: number }> };
		}>;
		const pendingSnapshots = partialUpdates.flatMap((update) =>
			(update.details?.steps ?? []).filter((step) => step.status === "pending"),
		);
		expect(pendingSnapshots.length).toBeGreaterThan(0);
		for (const step of pendingSnapshots) expect(step.contextTokens).toBe(0);
	});

	it("parses split JSONL chunks with CRLF, malformed lines, UTF-8, and live updates", async () => {
		const projectDir = join(root, "jsonl-project");
		writeCustomProject(
			projectDir,
			["name: jsonl-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool, ctx } = await setupLoadedProject(projectDir);

		mockSpawnScripts([
			(child) => {
				const messageStart = JSON.stringify({ type: "message_start", message: { role: "assistant" } });
				const delta1 = JSON.stringify({
					type: "message_update",
					message: { role: "assistant" },
					assistantMessageEvent: { type: "text_delta", delta: "Working" },
				});
				const delta2 = JSON.stringify({
					type: "message_update",
					message: { role: "assistant" },
					assistantMessageEvent: { type: "text_delta", delta: " 世界" },
				});
				const textEnd = JSON.stringify({
					type: "message_update",
					message: { role: "assistant" },
					assistantMessageEvent: { type: "text_end", content: "Streamed 世界" },
				});
				const toolStart = JSON.stringify({
					type: "tool_execution_start",
					toolCallId: "t1",
					toolName: "read",
					args: {},
				});
				const finalMessage = {
					role: "assistant",
					content: [
						{ type: "text", text: "Final 世界" },
						{ type: "text", text: "second block" },
					],
					usage: {
						input: 1,
						output: 2,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 3,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					provider: "anthropic",
					model: "claude-test",
					stopReason: "stop",
				};
				const crlfFinal = `${JSON.stringify({ type: "message_end", message: finalMessage })}\r\n`;
				const payload = `${messageStart}\nnot json\n${delta1}\n${delta2}\n${textEnd}\n${toolStart}\n${crlfFinal}`;
				child.stdout.write(payload.slice(0, 25));
				child.stdout.write(payload.slice(25, payload.length - 4));
				child.stdout.write(payload.slice(payload.length - 4));
				scheduleChildClose(child, 0);
			},
		]);

		const updates: Array<{ details?: { status?: string; steps?: Array<{ status?: string }> } }> = [];
		const result = await tool.execute(
			"call-jsonl",
			{ task: "IN" },
			undefined,
			(update) => {
				updates.push(update as { details?: { status?: string; steps?: Array<{ status?: string }> } });
			},
			ctx,
		);

		expect(result.isError).toBeUndefined();
		const details = result.details as { status: string; steps: Array<{ status: string; output?: string }> };
		expect(details.status).toBe("done");
		expect(details.steps[0].status).toBe("done");
		expect(details.steps[0].output).toBe("Final 世界\nsecond block");
		expect(result.content[0].text).toContain("Final 世界\nsecond block");
		expect(
			updates.some((update) => update.details?.status === "running" && update.details.steps?.[0]?.status === "running"),
		).toBe(true);
	});

	it("aggregates usage with optional fields and records appendUsage per step", async () => {
		const projectDir = join(root, "usage-project");
		writeCustomProject(
			projectDir,
			["name: usage-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { fake, tool, ctx } = await setupLoadedProject(projectDir);

		const usage1 = {
			input: 10,
			output: 20,
			cacheRead: 5,
			cacheWrite: 3,
			cacheWrite1h: 2,
			reasoning: 4,
			imageOutput: 1,
			totalTokens: 30,
			cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375, totalFromProvider: true },
		};
		const usage2 = {
			input: 7,
			output: 8,
			cacheRead: 1,
			cacheWrite: 4,
			cacheWrite1h: 1,
			reasoning: 2,
			imageOutput: 3,
			totalTokens: 15,
			cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 },
		};
		mockSpawnScripts([
			(child) => {
				child.stdout.write(
					messageEndLine(
						makeAssistantMessage("first", {
							usage: usage1,
							provider: "anthropic",
							model: "claude-bare-1",
						}),
					),
				);
				child.stdout.write(
					messageEndLine(
						makeAssistantMessage("second", {
							usage: usage2,
							provider: "anthropic",
							model: "claude-bare-2",
						}),
					),
				);
				scheduleChildClose(child, 0);
			},
		]);

		const result = await tool.execute("call-usage", { task: "IN" }, undefined, undefined, ctx);
		expect(result.isError).toBeUndefined();
		expect(fake.appendUsage).toHaveBeenCalledTimes(1);
		const record = fake.appendUsage.mock.calls[0][0] as {
			kind: string;
			provider: string;
			model: string;
			usage: Record<string, unknown>;
			note: string;
		};
		expect(record.kind).toBe("subagent");
		expect(record.provider).toBe("anthropic");
		expect(record.model).toBe("claude-bare-2");
		expect(record.note).toBe("usage-chain:./planner.md");
		expect(record.usage).toMatchObject({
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
				totalFromProvider: false,
			},
		});
		const details = result.details as {
			steps: Array<{ model?: string; usage?: Record<string, unknown>; contextTokens?: number }>;
		};
		expect(details.steps[0].model).toBe("anthropic/claude-test");
		expect(details.steps[0].usage).toEqual(record.usage);
		// Latest assistant message usage: input 7 + cacheRead 1 + cacheWrite 4 = 12 (not 18 + 12).
		expect(details.steps[0].contextTokens).toBe(12);
		expect(result.content[0].text).toContain("second");
	});

	it("bounds failure content and stops before running later steps", async () => {
		const projectDir = join(root, "failure-project");
		writeCustomProject(
			projectDir,
			[
				"name: fail-chain",
				"steps:",
				"  - agent: ./planner.md",
				'    prompt: "Do $INPUT"',
				"  - agent: ./builder.md",
				'    prompt: "Then $INPUT"',
			],
			[
				{ name: "planner", description: "Plans", body: "Planner body" },
				{ name: "builder", description: "Builds", body: "Builder body" },
			],
		);
		const { tool, ctx } = await setupLoadedProject(projectDir);
		const promptPaths: string[] = [];
		const hugeOutput = "X".repeat(20_000);
		const hugeStderr = "E".repeat(20_000);
		mockSpawnScripts(
			[
				(child) => {
					child.stdout.write(messageEndLine(makeAssistantMessage(hugeOutput)));
					child.stderr.write(hugeStderr);
					scheduleChildClose(child, 1);
				},
			],
			(argv) => {
				promptPaths.push(promptPathFromPiArgs(piArgsFromSpawnArgs(argv)));
			},
		);

		const result = await tool.execute("call-fail", { task: "IN" }, undefined, undefined, ctx);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(result.isError).toBe(true);
		expect((result.content[0].text ?? "").length).toBeLessThanOrEqual(8000);
		expect(result.content[0].text).toContain("[chain:fail-chain] error");
		expect(result.content[0].text).toContain("Failed at step: Planner");
		expect(result.content[0].text).toContain("Agent exited with code 1");
		const details = result.details as {
			status: string;
			fullOutput?: string;
			error?: string;
			steps: Array<{ status: string; output?: string; error?: string; contextTokens?: number }>;
		};
		expect(details.status).toBe("error");
		expect(details.error?.length ?? 0).toBeLessThanOrEqual(8000);
		expect(details.error).toContain("Agent exited with code 1");
		expect(details.error).not.toContain("XXXXXXXXXX");
		expect(details.steps[0].status).toBe("error");
		expect(details.steps[0].output).toBe(hugeOutput);
		expect(details.steps[1].status).toBe("pending");
		expect(details.steps[1].contextTokens).toBe(0);
		expect(details.fullOutput).toBe(hugeOutput);
		expect(promptPaths).toHaveLength(1);
		expect(existsSync(promptPaths[0])).toBe(false);
	});

	it("handles spawn errors with bounded output and cleanup", async () => {
		const projectDir = join(root, "spawn-error-project");
		writeCustomProject(
			projectDir,
			["name: spawn-error-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool, ctx } = await setupLoadedProject(projectDir);
		let promptPath = "";
		mockSpawnScripts(
			[
				(child) => {
					child.emit("error", new Error("spawn boom"));
				},
			],
			(argv) => {
				promptPath = promptPathFromPiArgs(piArgsFromSpawnArgs(argv));
			},
		);

		const result = await tool.execute("call-spawn-error", { task: "IN" }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect((result.content[0].text ?? "").length).toBeLessThanOrEqual(8000);
		expect(result.content[0].text).toContain("Error spawning agent: spawn boom");
		const details = result.details as { error?: string; steps: Array<{ status: string; error?: string }> };
		expect(details.error).toContain("spawn boom");
		expect(details.steps[0].status).toBe("error");
		expect(promptPath).not.toBe("");
		expect(existsSync(promptPath)).toBe(false);
	});

	it("does not spawn for a pre-aborted signal and aborts mid-run children", async () => {
		const projectDir = join(root, "abort-project");
		writeCustomProject(
			projectDir,
			["name: abort-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool, ctx } = await setupLoadedProject(projectDir);

		const preAborted = await tool.execute("call-pre-abort", { task: "IN" }, AbortSignal.abort(), undefined, ctx);
		expect(spawnMock).not.toHaveBeenCalled();
		expect(preAborted.isError).toBe(true);
		expect(preAborted.content[0].text).toContain("Aborted before step started");

		let promptPath = "";
		const children = mockSpawnManual((argv) => {
			promptPath = promptPathFromPiArgs(piArgsFromSpawnArgs(argv));
		});
		const controller = new AbortController();
		const promise = tool.execute("call-mid-abort", { task: "IN" }, controller.signal, undefined, ctx);
		expect(children).toHaveLength(1);
		controller.abort();
		expect(children[0].kill).toHaveBeenCalledWith("SIGTERM");
		children[0].stdout.end();
		children[0].stderr.end();
		children[0].emit("close", null);
		const result = await promise;
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("(aborted)");
		expect(result.content[0].text).toContain("Aborted by user");
		const details = result.details as { steps: Array<{ status: string }> };
		expect(details.steps[0].status).toBe("error");
		expect(promptPath).not.toBe("");
		expect(existsSync(promptPath)).toBe(false);
	});

	it("terminates in-flight children on session_shutdown and clears UI", async () => {
		const projectDir = join(root, "shutdown-run-project");
		writeCustomProject(
			projectDir,
			["name: shutdown-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { fake, tool, ctx, setWidget, setStatus } = await setupLoadedProject(projectDir);
		const children = mockSpawnManual();
		const executePromise = tool.execute("call-shutdown", { task: "IN" }, undefined, undefined, ctx);
		expect(children).toHaveLength(1);
		children[0].onKill = () => {
			setImmediate(() => {
				children[0].stdout.end();
				children[0].stderr.end();
				children[0].emit("close", null);
			});
		};
		const sessionShutdown = fake.handlers.session_shutdown?.[0];
		expect(sessionShutdown).toBeDefined();
		await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(children[0].kill).toHaveBeenCalledWith("SIGTERM");
		expect(setWidget).toHaveBeenLastCalledWith("agent-chain", undefined);
		expect(setStatus).toHaveBeenLastCalledWith("agent-chain", undefined);
		const result = await executePromise;
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("Aborted due to session shutdown");
	});

	it("renders a two-line widget with latest context pairs, no work snippets, and a static footer", async () => {
		const projectDir = join(root, "widget-project");
		writeCustomProject(
			projectDir,
			["name: widget-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool, ctx, setWidget, setStatus } = await setupLoadedProject(projectDir, {
			model: { provider: "anthropic", id: "claude-test", contextWindow: 1_000_000 },
		});
		const statusCallsAfterStart = setStatus.mock.calls.length;
		expect(setStatus).toHaveBeenLastCalledWith("agent-chain", "Chain(project): widget-chain (1)");
		const factory = widgetFactoryFrom(setWidget);
		const { tui, requestRender } = makeFakeTui();
		const component = factory(tui, FAKE_THEME);
		const initialLines = component.render(80);
		expect(initialLines).toHaveLength(2);
		expect(initialLines[0]).toContain("widget-chain (project)");
		expect(initialLines[1]).toBe("◇ Planner");
		expect(initialLines[1]).not.toContain("/");
		expect(initialLines[1]).not.toMatch(/\d+s/);
		component.invalidate();
		expect(component.render(80)[0]).toContain("widget-chain (project)");

		vi.useFakeTimers();
		const children = mockSpawnManual();
		const executePromise = tool.execute("call-widget", { task: "IN" }, undefined, undefined, ctx);
		expect(children).toHaveLength(1);
		const runningLines = component.render(80);
		expect(runningLines).toHaveLength(2);
		expect(runningLines[0]).toContain("widget-chain (project)");
		expect(runningLines[0]).toMatch(/0s$/);
		expect(runningLines[1]).toContain("◆ Planner");
		expect(runningLines[1]).toContain("0/1.0M");
		expect(runningLines[1]).toContain("0s");
		expect(runningLines[1]).not.toContain(" │ ");

		const child = children[0];
		const rendersBeforeStream = requestRender.mock.calls.length;
		child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
		child.stdout.write(
			`${JSON.stringify({
				type: "message_update",
				message: { role: "assistant" },
				assistantMessageEvent: { type: "text_delta", delta: "STREAM_SNIPPET working" },
			})}\n`,
		);
		child.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "grep", args: {} })}\n`);
		expect(requestRender.mock.calls.length).toBe(rendersBeforeStream);
		const streamedWidget = component.render(80).join("\n");
		expect(streamedWidget).not.toContain("STREAM_SNIPPET");
		expect(streamedWidget).not.toContain("grep");
		expect(streamedWidget).not.toContain("lastWork");

		child.stdout.write(
			messageEndLine(
				makeAssistantMessage("FINAL_RESPONSE_TEXT", {
					usage: {
						input: 12_000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 12_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			),
		);
		await Promise.resolve();
		const updatedLines = component.render(80);
		expect(updatedLines).toHaveLength(2);
		expect(updatedLines[1]).toContain("12k/1.0M");
		expect(updatedLines.join("\n")).not.toContain("STREAM_SNIPPET");
		expect(updatedLines.join("\n")).not.toContain("FINAL_RESPONSE_TEXT");

		child.stdout.end();
		child.stderr.end();
		child.emit("close", 0);
		const result = await executePromise;
		expect(result.isError).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		const finalLines = component.render(80);
		expect(finalLines).toHaveLength(2);
		expect(finalLines[0]).toContain("widget-chain (project)");
		expect(finalLines[1]).toContain("◆ Planner");
		expect(finalLines[1]).toContain("12k/1.0M");
		expect(finalLines.join("\n")).not.toContain("FINAL_RESPONSE_TEXT");
		expect(finalLines.join("\n")).not.toContain("STREAM_SNIPPET");

		expect(setStatus.mock.calls.length).toBe(statusCallsAfterStart);
		expect(setStatus).toHaveBeenLastCalledWith("agent-chain", "Chain(project): widget-chain (1)");
		for (const call of setStatus.mock.calls) {
			const text = call[1];
			if (typeof text === "string") {
				expect(text).not.toMatch(/ — (?:0\/\d+|step|done|error)/);
			}
		}
		const rendersAtCompletion = requestRender.mock.calls.length;
		vi.advanceTimersByTime(5000);
		expect(requestRender.mock.calls.length).toBe(rendersAtCompletion);
		expect(component.render(80)).toEqual(finalLines);
	});

	it("renders ordered horizontal step cells with elapsed and tokens and remains width-safe when narrow", async () => {
		const projectDir = join(root, "ordered-widget-project");
		writeCustomProject(
			projectDir,
			[
				"name: ordered-chain",
				"steps:",
				"  - agent: ./planner.md",
				'    prompt: "Plan $INPUT"',
				"  - agent: ./builder.md",
				'    prompt: "Build $INPUT"',
			],
			[
				{ name: "planner", description: "Plans", body: "Planner body" },
				{ name: "builder", description: "Builds", body: "Builder body" },
			],
		);
		const { tool, ctx, setWidget } = await setupLoadedProject(projectDir, {
			model: { provider: "anthropic", id: "claude-test", contextWindow: 1_000_000 },
		});
		const factory = widgetFactoryFrom(setWidget);
		const { tui } = makeFakeTui();
		const component = factory(tui, FAKE_THEME);
		const initialLines = component.render(80);
		expect(initialLines).toHaveLength(2);
		expect(initialLines[1]).toBe("◇ Planner │ ◇ Builder");

		vi.useFakeTimers();
		const children = mockSpawnManual();
		const executePromise = tool.execute("call-ordered", { task: "IN" }, undefined, undefined, ctx);
		expect(children).toHaveLength(1);
		let lines = component.render(80);
		expect(lines).toHaveLength(2);
		let cells = lines[1].split(" │ ");
		expect(cells).toHaveLength(2);
		expect(cells[0]).toContain("◆ Planner");
		expect(cells[0]).toContain("0/1.0M");
		expect(cells[0]).toContain("0s");
		expect(cells[1]).toBe("◇ Builder");

		vi.advanceTimersByTime(1000);
		const childA = children[0];
		childA.stdout.write(
			messageEndLine(
				makeAssistantMessage("PLAN_OUTPUT", {
					usage: {
						input: 1000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			),
		);
		await Promise.resolve();
		childA.stdout.end();
		childA.stderr.end();
		childA.emit("close", 0);
		for (let i = 0; i < 5 && children.length < 2; i++) await Promise.resolve();
		expect(children).toHaveLength(2);
		lines = component.render(80);
		cells = lines[1].split(" │ ");
		expect(cells).toHaveLength(2);
		expect(cells[0]).toContain("◆ Planner");
		expect(cells[0]).toContain("1k/1.0M");
		expect(cells[0]).toContain("1s");
		expect(cells[1]).toContain("◆ Builder");
		expect(cells[1]).toContain("0/1.0M");
		expect(cells[1]).toContain("0s");

		vi.advanceTimersByTime(2000);
		const childB = children[1];
		childB.stdout.write(
			messageEndLine(
				makeAssistantMessage("BUILD_OUTPUT", {
					usage: {
						input: 500,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 500,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			),
		);
		await Promise.resolve();
		childB.stdout.end();
		childB.stderr.end();
		childB.emit("close", 0);
		const result = await executePromise;
		expect(result.isError).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		const finalLines = component.render(80);
		expect(finalLines).toHaveLength(2);
		cells = finalLines[1].split(" │ ");
		expect(cells).toHaveLength(2);
		expect(cells[0]).toContain("◆ Planner");
		expect(cells[0]).toContain("1k/1.0M");
		expect(cells[0]).toContain("1s");
		expect(cells[1]).toContain("◆ Builder");
		expect(cells[1]).toContain("500/1.0M");
		expect(cells[1]).toContain("2s");
		expect(cells[0].indexOf("Planner")).toBeLessThan(finalLines[1].indexOf("Builder"));

		for (const width of [40, 30, 20, 12]) {
			const narrow = component.render(width);
			expect(narrow).toHaveLength(2);
			for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("renders 0/? for unknown context windows and resets the window across sessions", async () => {
		const projectA = join(root, "window-project-a");
		writeCustomProject(
			projectA,
			["name: window-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const kitA = await setupLoadedProject(projectA, {
			model: { provider: "anthropic", id: "claude-test", contextWindow: 1_000_000 },
		});
		const factoryA = widgetFactoryFrom(kitA.setWidget);
		const { tui } = makeFakeTui();
		const componentA = factoryA(tui, FAKE_THEME);
		vi.useFakeTimers();
		const childrenA = mockSpawnManual();
		const executeA = kitA.tool.execute("call-window-a", { task: "A" }, undefined, undefined, kitA.ctx);
		expect(childrenA).toHaveLength(1);
		childrenA[0].stdout.write(
			messageEndLine(
				makeAssistantMessage("A_OUT", {
					usage: {
						input: 5000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 5000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			),
		);
		await Promise.resolve();
		childrenA[0].stdout.end();
		childrenA[0].stderr.end();
		childrenA[0].emit("close", 0);
		await executeA;
		expect(componentA.render(80)[1]).toContain("5k/1.0M");

		const projectB = join(root, "window-project-b");
		writeCustomProject(
			projectB,
			["name: window-chain-b", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const kitB = makeFakeCtx({
			cwd: projectB,
			mode: "tui",
			trusted: true,
			model: { provider: "anthropic", id: "claude-test" },
			sessionId: "sess-b",
		});
		await kitA.fake.handlers.session_start?.[0]?.({ type: "session_start", reason: "new" }, kitB.ctx);
		const factoryB = widgetFactoryFrom(kitB.setWidget);
		const componentB = factoryB(tui, FAKE_THEME);
		const childrenB = mockSpawnManual();
		const executeB = kitA.tool.execute("call-window-b", { task: "B" }, undefined, undefined, kitB.ctx);
		expect(childrenB).toHaveLength(1);
		const runningB = componentB.render(80);
		expect(runningB).toHaveLength(2);
		expect(runningB[1]).toContain("0/?");
		childrenB[0].stdout.write(
			messageEndLine(
				makeAssistantMessage("B_OUT", {
					usage: {
						input: 7000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 7000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			),
		);
		await Promise.resolve();
		const updatedB = componentB.render(80);
		expect(updatedB[1]).toContain("7k/?");
		expect(updatedB[1]).not.toContain("1M");
		childrenB[0].stdout.end();
		childrenB[0].stderr.end();
		childrenB[0].emit("close", 0);
		await executeB;
		expect(vi.getTimerCount()).toBe(0);
	});

	it("fails on assistant stopReason error with exit code 0 and stops later steps", async () => {
		const projectDir = join(root, "stop-error-project");
		writeCustomProject(
			projectDir,
			[
				"name: stop-error-chain",
				"steps:",
				"  - agent: ./planner.md",
				'    prompt: "Plan $INPUT"',
				"  - agent: ./builder.md",
				'    prompt: "Build $INPUT"',
			],
			[
				{ name: "planner", description: "Plans", body: "Planner body" },
				{ name: "builder", description: "Builds", body: "Builder body" },
			],
		);
		const { tool, ctx } = await setupLoadedProject(projectDir);
		mockSpawnScripts([
			(child) => {
				child.stdout.write(
					messageEndLine(
						makeAssistantMessage("partial output", {
							stopReason: "error",
							errorMessage: "provider failed clearly",
						}),
					),
				);
				scheduleChildClose(child, 0);
			},
		]);

		const result = await tool.execute("call-stop-error", { task: "IN" }, undefined, undefined, ctx);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(result.isError).toBe(true);
		const text = result.content[0].text ?? "";
		expect(text).toContain("[chain:stop-error-chain] error");
		expect(text).toContain("Failed at step: Planner");
		expect(text).toContain("provider failed clearly");
		expect(text.length).toBeLessThanOrEqual(8000);
		const details = result.details as {
			status: string;
			error?: string;
			steps: Array<{ status: string; error?: string; output?: string }>;
		};
		expect(details.status).toBe("error");
		expect(details.error).toContain("provider failed clearly");
		expect((details.error ?? "").length).toBeLessThanOrEqual(8000);
		expect(details.steps[0].status).toBe("error");
		expect(details.steps[0].error).toContain("provider failed clearly");
		expect(details.steps[1].status).toBe("pending");
	});

	it("marks assistant stopReason aborted as aborted failure with exit code 0", async () => {
		const projectDir = join(root, "stop-aborted-project");
		writeCustomProject(
			projectDir,
			[
				"name: stop-aborted-chain",
				"steps:",
				"  - agent: ./planner.md",
				'    prompt: "Plan $INPUT"',
				"  - agent: ./builder.md",
				'    prompt: "Build $INPUT"',
			],
			[
				{ name: "planner", description: "Plans", body: "Planner body" },
				{ name: "builder", description: "Builds", body: "Builder body" },
			],
		);
		const { tool, ctx } = await setupLoadedProject(projectDir);
		mockSpawnScripts([
			(child) => {
				child.stdout.write(messageEndLine(makeAssistantMessage("", { stopReason: "aborted" })));
				scheduleChildClose(child, 0);
			},
		]);

		const result = await tool.execute("call-stop-aborted", { task: "IN" }, undefined, undefined, ctx);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(result.isError).toBe(true);
		const text = result.content[0].text ?? "";
		expect(text).toContain("[chain:stop-aborted-chain] error (aborted)");
		expect(text).toContain("Agent aborted");
		const details = result.details as {
			status: string;
			error?: string;
			steps: Array<{ status: string; error?: string }>;
		};
		expect(details.status).toBe("error");
		expect(details.error).toContain("Agent aborted");
		expect(details.steps[0].status).toBe("error");
		expect(details.steps[1].status).toBe("pending");
	});

	it("converts onUpdate exceptions into bounded error results and cleans up timers and widget", async () => {
		const projectDir = join(root, "catch-update-project");
		writeCustomProject(
			projectDir,
			["name: catch-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { fake, tool, ctx, setWidget, setStatus } = await setupLoadedProject(projectDir);
		const factory = widgetFactoryFrom(setWidget);
		const { tui, requestRender } = makeFakeTui();
		const component = factory(tui, FAKE_THEME);
		expect(component.render(80).join("\n")).toContain("catch-chain");

		vi.useFakeTimers();
		let callCount = 0;
		const onUpdate = vi.fn(() => {
			callCount++;
			if (callCount === 2) throw new Error("update boom");
		});
		const result = await tool.execute("call-catch", { task: "IN" }, undefined, onUpdate, ctx);
		expect(spawnMock).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
		const text = result.content[0].text ?? "";
		expect(text).toContain("[chain:catch-chain] error");
		expect(text).toContain("update boom");
		expect(text.length).toBeLessThanOrEqual(8000);
		const details = result.details as {
			status: string;
			error?: string;
			steps: Array<{ status: string; error?: string }>;
		};
		expect(details.status).toBe("error");
		expect(details.error).toContain("update boom");
		expect(details.steps[0].status).toBe("error");
		expect(details.steps[0].error).toContain("update boom");
		expect(vi.getTimerCount()).toBe(0);
		expect(setStatus).toHaveBeenLastCalledWith("agent-chain", "Chain(project): catch-chain (1)");
		for (const call of setStatus.mock.calls) {
			const text = call[1];
			if (typeof text === "string") expect(text).not.toMatch(/ — (?:0\/\d+|step|done|error)/);
		}
		const finalLines = component.render(80);
		expect(finalLines.join("\n")).toContain("Planner");
		const rendersAtCompletion = requestRender.mock.calls.length;
		vi.advanceTimersByTime(5000);
		expect(requestRender.mock.calls.length).toBe(rendersAtCompletion);
		expect(component.render(80)).toEqual(finalLines);
		await fake.handlers.session_shutdown?.[0]?.({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(setWidget).toHaveBeenLastCalledWith("agent-chain", undefined);
	});

	it("keeps streamed output as fallback and cleans up tick timers when a late onUpdate throws", async () => {
		const projectDir = join(root, "late-update-project");
		writeCustomProject(
			projectDir,
			["name: late-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Do $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { tool, ctx, setWidget, setStatus } = await setupLoadedProject(projectDir);
		const factory = widgetFactoryFrom(setWidget);
		const { tui, requestRender } = makeFakeTui();
		const component = factory(tui, FAKE_THEME);
		vi.useFakeTimers();
		const children = mockSpawnManual();
		let callCount = 0;
		const onUpdate = vi.fn(() => {
			callCount++;
			if (callCount === 3) throw new Error("late update boom");
		});
		const executePromise = tool.execute("call-late", { task: "IN" }, undefined, onUpdate, ctx);
		expect(children).toHaveLength(1);
		const tickTimers = vi.getTimerCount();
		expect(tickTimers).toBe(1);
		const rendersBeforeStream = requestRender.mock.calls.length;
		children[0].stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
		children[0].stdout.write(
			`${JSON.stringify({
				type: "message_update",
				message: { role: "assistant" },
				assistantMessageEvent: { type: "text_delta", delta: "streamed fallback" },
			})}\n`,
		);
		expect(vi.getTimerCount()).toBe(tickTimers);
		expect(requestRender.mock.calls.length).toBe(rendersBeforeStream);
		children[0].stdout.write(messageEndLine(makeAssistantMessage("")));
		await Promise.resolve();
		children[0].stdout.end();
		children[0].stderr.end();
		children[0].emit("close", 0);
		const result = await executePromise;
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("late update boom");
		const details = result.details as {
			status: string;
			steps: Array<{ output?: string; contextTokens?: number }>;
		};
		expect(details.status).toBe("error");
		expect(details.steps[0].output).toBe("streamed fallback");
		expect(details.steps[0].contextTokens).toBe(0);
		expect(setStatus).toHaveBeenLastCalledWith("agent-chain", "Chain(project): late-chain (1)");
		expect(vi.getTimerCount()).toBe(0);
		const finalLines = component.render(80);
		expect(finalLines.join("\n")).not.toContain("streamed fallback");
		const renders = requestRender.mock.calls.length;
		vi.advanceTimersByTime(5000);
		expect(requestRender.mock.calls.length).toBe(renders);
		expect(component.render(80)).toEqual(finalLines);
	});
});

class FakeChild extends EventEmitter {
	stdout = new PassThrough();
	stderr = new PassThrough();
	onKill?: (signal: string) => void;
	kill = vi.fn((signal: string) => {
		this.onKill?.(signal);
		return true;
	});
}

describe("_supervisorInternals.superviseChild", () => {
	it("resolves natural exit and detaches listeners", async () => {
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		expect(supervisor.waitForExit()).toBe(exitPromise);
		child.emit("close", 0);
		await expect(exitPromise).resolves.toEqual({ cause: "normal", exitCode: 0 });
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
		supervisor.dispose();
	});

	it("maps child error events to spawn_error", async () => {
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		child.emit("error", new Error("boom"));
		await expect(exitPromise).resolves.toEqual({ cause: "spawn_error", exitCode: 1, message: "boom" });
	});

	it("terminates with SIGTERM then SIGKILL after grace and is idempotent", async () => {
		vi.useFakeTimers();
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		supervisor.terminate("user");
		supervisor.terminate("shutdown");
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
		vi.advanceTimersByTime(99);
		expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
		vi.advanceTimersByTime(1);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		expect(child.kill).toHaveBeenCalledTimes(2);
		child.emit("close", null);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "user", exitCode: 1 });
	});

	it("terminates when the abort signal fires", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 50,
			signal: controller.signal,
		});
		controller.abort();
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
		vi.advanceTimersByTime(50);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		child.emit("close", 0);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "user", exitCode: 0 });
	});

	it("terminates immediately when the signal is already aborted", () => {
		const controller = new AbortController();
		controller.abort();
		const child = new FakeChild();
		_supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 50,
			signal: controller.signal,
		});
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
	});

	it("dispose is idempotent and cancels pending SIGKILL and listeners", () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
			signal: controller.signal,
		});
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
		supervisor.terminate("shutdown");
		supervisor.dispose();
		supervisor.dispose();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		vi.advanceTimersByTime(1000);
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
	});

	it("resolves explicit shutdown cause after SIGTERM/SIGKILL and detaches listeners", async () => {
		vi.useFakeTimers();
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		supervisor.terminate("shutdown");
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
		vi.advanceTimersByTime(100);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		child.emit("close", 42);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "shutdown", exitCode: 42 });
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
	});

	it("removes the abort listener after finalize", async () => {
		const controller = new AbortController();
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
			signal: controller.signal,
		});
		const exitPromise = supervisor.waitForExit();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
		child.emit("close", 0);
		await expect(exitPromise).resolves.toEqual({ cause: "normal", exitCode: 0 });
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		controller.abort();
		expect(child.kill).not.toHaveBeenCalled();
	});

	it("cleans up listeners and ignores later events after spawn error", async () => {
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		child.emit("error", new Error("boom"));
		await expect(exitPromise).resolves.toEqual({ cause: "spawn_error", exitCode: 1, message: "boom" });
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
		child.emit("close", 0);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "spawn_error", exitCode: 1, message: "boom" });
		expect(() => child.emit("error", new Error("second error"))).toThrow("second error");
		expect(child.kill).not.toHaveBeenCalled();
	});

	it("ignores terminate after natural exit", async () => {
		const child = new FakeChild();
		const supervisor = _supervisorInternals.superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		child.emit("close", 0);
		await exitPromise;
		supervisor.terminate("user");
		expect(child.kill).not.toHaveBeenCalled();
	});
});
