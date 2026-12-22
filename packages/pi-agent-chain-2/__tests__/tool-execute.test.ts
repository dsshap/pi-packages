import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../extensions/index.js";
import { resolvePiInvocation } from "../src/spawn-args.js";
import {
	createSandbox,
	FAKE_THEME,
	makeAssistantMessage,
	makeFakeCtx,
	makeFakeTui,
	messageEndLine,
	mockSpawnManual,
	mockSpawnScripts,
	piArgsFromSpawnArgs,
	promptPathFromPiArgs,
	scheduleChildClose,
	setupLoadedProject as setupLoadedProjectWithExtension,
	widgetFactoryFrom,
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
			spawnMock,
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

		mockSpawnScripts(spawnMock, [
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
		mockSpawnScripts(spawnMock, [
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
			spawnMock,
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
			spawnMock,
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
		const children = mockSpawnManual(spawnMock, (argv) => {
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
		const children = mockSpawnManual(spawnMock);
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
		expect(setStatus).not.toHaveBeenCalled();
		const result = await executePromise;
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("Aborted due to session shutdown");
		expect(setStatus).not.toHaveBeenCalled();
	});

	it("renders a two-line widget with latest context pairs and no work snippets", async () => {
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
		expect(statusCallsAfterStart).toBe(0);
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
		const children = mockSpawnManual(spawnMock);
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

		expect(setStatus).not.toHaveBeenCalled();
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
		const children = mockSpawnManual(spawnMock);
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
		const childrenA = mockSpawnManual(spawnMock);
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
		const childrenB = mockSpawnManual(spawnMock);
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
		mockSpawnScripts(spawnMock, [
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
		mockSpawnScripts(spawnMock, [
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
		expect(setStatus).not.toHaveBeenCalled();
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
		const children = mockSpawnManual(spawnMock);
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
		expect(setStatus).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		const finalLines = component.render(80);
		expect(finalLines.join("\n")).not.toContain("streamed fallback");
		const renders = requestRender.mock.calls.length;
		vi.advanceTimersByTime(5000);
		expect(requestRender.mock.calls.length).toBe(renders);
		expect(component.render(80)).toEqual(finalLines);
	});
});
