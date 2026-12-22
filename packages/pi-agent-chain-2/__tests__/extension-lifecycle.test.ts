import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../extensions/index.js";
import {
	agentMarkdown,
	createSandbox,
	FAKE_THEME,
	firstTool,
	makeAssistantMessage,
	makeFakeCtx,
	makeFakePi,
	makeFakeTui,
	messageEndLine,
	mockSpawnManual,
	PACKAGE_ROOT,
	setupLoadedProject as setupLoadedProjectWithExtension,
	widgetFactoryFrom,
	writeCustomProject,
	writeProjectChain,
} from "./helpers.js";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn() };
});

const spawnMock = vi.mocked(spawn);

const sandbox = createSandbox("pi-chain-ext-");
let root: string;
let agentDir: string;

function setupLoadedProject(projectDir: string, overrides: Partial<Parameters<typeof makeFakeCtx>[0]> = {}) {
	return setupLoadedProjectWithExtension(extension, projectDir, overrides);
}

beforeEach(() => {
	sandbox.setup();
	root = sandbox.root;
	agentDir = sandbox.agentDir;
	spawnMock.mockReset();
});

afterEach(() => {
	sandbox.cleanup();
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
		expect(setStatus).not.toHaveBeenCalled();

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
		expect(setStatus).not.toHaveBeenCalled();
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
		expect(setStatus).not.toHaveBeenCalled();
		const widgetCallsBefore = setWidget.mock.calls.length;
		await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(setWidget.mock.calls.length).toBeGreaterThan(widgetCallsBefore);
		expect(setWidget).toHaveBeenLastCalledWith("agent-chain", undefined);
		expect(setStatus).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalledWith(expect.anything(), "error");
		const widgetCallsAfter = setWidget.mock.calls.length;
		await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(setWidget.mock.calls.length).toBe(widgetCallsAfter);
		expect(setStatus).not.toHaveBeenCalled();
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

	it("resets widget, step state, and timers when session_start switches projects", async () => {
		const projectA = join(root, "reload-project-a");
		writeCustomProject(
			projectA,
			["name: alpha-chain", "steps:", "  - agent: ./planner.md", '    prompt: "Alpha $INPUT"'],
			[{ name: "planner", description: "Plans", body: "Planner body" }],
		);
		const { fake, tool, ctx, setWidget, setStatus } = await setupLoadedProject(projectA);
		const factoryA = widgetFactoryFrom(setWidget);
		const { tui } = makeFakeTui();
		const componentA = factoryA(tui, FAKE_THEME);

		vi.useFakeTimers();
		const childrenA = mockSpawnManual(spawnMock);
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
		expect(setStatus).not.toHaveBeenCalled();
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
		expect(ctxBKit.setStatus).not.toHaveBeenCalled();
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
		expect(ctxB2Kit.setStatus).not.toHaveBeenCalled();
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
