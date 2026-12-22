import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { expect, type Mock, vi } from "vitest";
import { ChainConfigError } from "../src/chain-config.js";
import { resolvePiInvocation } from "../src/spawn-args.js";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

export type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface CapturedTool {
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

export interface FakePi {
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

export interface FakeCtxResult {
	ctx: ExtensionContext;
	notify: ReturnType<typeof vi.fn>;
	setStatus: ReturnType<typeof vi.fn>;
	setWidget: ReturnType<typeof vi.fn>;
}

export const FAKE_THEME = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
} as unknown as Theme;

export interface ToolRendererContext {
	expanded: boolean;
	isPartial: boolean;
	isError: boolean;
}

export function makeRenderContext(overrides: Partial<ToolRendererContext> = {}): ToolRendererContext {
	return {
		expanded: false,
		isPartial: false,
		isError: false,
		...overrides,
	};
}

export function renderPiResult(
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

export interface TestSandbox {
	readonly root: string;
	readonly agentDir: string;
	setup: () => void;
	cleanup: () => void;
}

export function createSandbox(prefix: string): TestSandbox {
	let root = "";
	let agentDir = "";
	let previousAgentDir: string | undefined;
	return {
		get root() {
			return root;
		},
		get agentDir() {
			return agentDir;
		},
		setup() {
			previousAgentDir = process.env[ENV_AGENT_DIR];
			root = mkdtempSync(join(tmpdir(), prefix));
			agentDir = join(root, "agent");
			process.env[ENV_AGENT_DIR] = agentDir;
		},
		cleanup() {
			vi.useRealTimers();
			vi.restoreAllMocks();
			delete process.env.PI_CHAIN_TEST_ENV;
			if (previousAgentDir === undefined) {
				delete process.env[ENV_AGENT_DIR];
			} else {
				process.env[ENV_AGENT_DIR] = previousAgentDir;
			}
			if (root) {
				rmSync(root, { recursive: true, force: true });
			}
		},
	};
}

export function makeFakePi(flagValue?: string): FakePi {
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

export function makeFakeCtx(options: {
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

export function makeFakeTui(): { tui: TUI; requestRender: ReturnType<typeof vi.fn> } {
	const requestRender = vi.fn();
	return { tui: { requestRender } as unknown as TUI, requestRender };
}

export function firstTool(fake: FakePi): CapturedTool {
	expect(fake.tools).toHaveLength(1);
	return fake.tools[0] as unknown as CapturedTool;
}

export function agentMarkdown(name: string, body: string, description = ""): string {
	return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

export function writeProjectChain(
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

export function writeCustomProject(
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

export function writeFixture(root: string, relativePath: string, content: string): string {
	const fullPath = join(root, relativePath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, content, "utf8");
	return fullPath;
}

export function writeGlobalConfig(agentDir: string, yamlBody: string): string {
	const yamlPath = join(agentDir, "extensions", "agent-chain.yaml");
	mkdirSync(dirname(yamlPath), { recursive: true });
	writeFileSync(yamlPath, yamlBody, "utf8");
	return yamlPath;
}

export function writeBundledAgent(bundledDir: string, name: string, body: string, description = `${name} description`): string {
	const agentPath = join(bundledDir, `${name}.md`);
	mkdirSync(dirname(agentPath), { recursive: true });
	writeFileSync(agentPath, agentMarkdown(name, body, description), "utf8");
	return agentPath;
}

export function writeProjectConfig(project: string, configDirName: string, name: string): string {
	const configPath = join(project, configDirName, "agents", "agent-chain.yaml");
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, `name: ${name}\nsteps:\n  - agent: planner\n    prompt: ${name}\n`, "utf8");
	return configPath;
}

export function setupDiscoveryFixture(root: string): { project: string; bundledYaml: string } {
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });
	const bundledYaml = writeFixture(
		root,
		"bundled/agent-chain.yaml",
		"name: bundled\nsteps:\n  - agent: planner\n    prompt: bundled\n",
	);
	return { project, bundledYaml };
}

export function captureError(fn: () => unknown): ChainConfigError {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(ChainConfigError);
		return error as ChainConfigError;
	}
	throw new Error("Expected ChainConfigError to be thrown");
}

export function makeAssistantMessage(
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

export function messageEndLine(message: unknown): string {
	return `${JSON.stringify({ type: "message_end", message })}\n`;
}

export class FakeChild extends EventEmitter {
	stdout = new PassThrough();
	stderr = new PassThrough();
	onKill?: (signal: string) => void;
	kill = vi.fn((signal: string) => {
		this.onKill?.(signal);
		return true;
	});
}

export type SpawnScript = (child: FakeChild, argv: string[], options: Record<string, unknown>, callIndex: number) => void;

export type SpawnMock = Mock<typeof spawn>;

export function mockSpawnScripts(
	spawnMock: SpawnMock,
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

export function mockSpawnManual(
	spawnMock: SpawnMock,
	onSpawn?: (argv: string[], options: Record<string, unknown>, callIndex: number) => void,
): FakeChild[] {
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

export function piArgsFromSpawnArgs(spawnArgs: readonly unknown[]): string[] {
	const args = spawnArgs as string[];
	const prefix = resolvePiInvocation([]).args;
	expect(args.slice(0, prefix.length)).toEqual(prefix);
	return args.slice(prefix.length);
}

export function promptPathFromPiArgs(piArgs: string[]): string {
	const flag = piArgs.includes("--system-prompt") ? "--system-prompt" : "--append-system-prompt";
	const index = piArgs.indexOf(flag);
	expect(index).toBeGreaterThanOrEqual(0);
	return piArgs[index + 1];
}

export function scheduleChildClose(child: FakeChild, code: number | null = 0): void {
	setImmediate(() => {
		child.stdout.end();
		child.stderr.end();
		child.emit("close", code);
	});
}

export async function setupLoadedProject(
	extensionFactory: (api: ExtensionAPI) => unknown,
	projectDir: string,
	overrides: Partial<Parameters<typeof makeFakeCtx>[0]> = {},
) {
	const fake = makeFakePi();
	extensionFactory(fake.pi);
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

export function widgetFactoryFrom(
	setWidget: ReturnType<typeof vi.fn>,
): (tui: TUI, theme: Theme) => Component & { dispose?: () => void } {
	const call = setWidget.mock.calls.find((args) => typeof args[1] === "function");
	expect(call).toBeDefined();
	return call?.[1] as (tui: TUI, theme: Theme) => Component & { dispose?: () => void };
}
