import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ChainStep } from "./chain-config.js";
import { type ChildSupervisor, GRACE_PERIOD_MS, superviseChild } from "./child-supervisor.js";
import { truncateModelOutput } from "./format.js";
import { cloneUsage, type StepState, type StepUsage } from "./run-state.js";
import { buildSpawnArgs, type ModelRef, resolvePiInvocation } from "./spawn-args.js";
import { applyStepEvent, createStepEventState, selectStepOutput } from "./step-events.js";

export interface JsonLineParser {
	push(chunk: string): void;
	flush(): void;
}

export function createJsonLineParser(onEvent: (event: JsonAgentSessionEvent) => void): JsonLineParser {
	let buffer = "";
	const parseLine = (line: string) => {
		const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (normalized.trim() === "") return;
		try {
			onEvent(JSON.parse(normalized) as JsonAgentSessionEvent);
		} catch {
			// Ignore malformed lines from the child stdout stream.
		}
	};
	return {
		push(chunk: string) {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) parseLine(line);
		},
		flush() {
			if (buffer.length > 0) {
				const remaining = buffer;
				buffer = "";
				parseLine(remaining);
			}
		},
	};
}

export const MAX_STDERR_CHARS = 8000;

export interface StepRunResult {
	output: string;
	error: string | undefined;
	aborted: boolean;
	stderr: string;
	provider: string | undefined;
	model: string | undefined;
	usage: StepUsage | undefined;
}

export interface RunStepOptions {
	step: ChainStep;
	state: StepState;
	input: string;
	original: string;
	cwd: string;
	ctxModel?: ModelRef;
	ctxThinking?: string | null;
	signal?: AbortSignal | undefined;
	readSessionId: () => string | undefined;
	activeSupervisors: Set<ChildSupervisor>;
	onWidgetUpdate: () => void;
}

export async function runStep(options: RunStepOptions): Promise<StepRunResult> {
	const { step, state, input, original, cwd, ctxModel, ctxThinking, signal, readSessionId, activeSupervisors, onWidgetUpdate } =
		options;
	let stepError: string | undefined;
	let stepAborted = false;
	let stepOutput = "";
	let stderr = "";
	const eventState = createStepEventState(state.model);

	const handleEvent = (event: JsonAgentSessionEvent) => {
		const applied = applyStepEvent(eventState, event);
		if (applied.assistantMessageEnded) {
			state.contextTokens = eventState.contextTokens;
			if (applied.modelChanged && eventState.effectiveModel !== undefined) {
				state.model = eventState.effectiveModel;
			}
			onWidgetUpdate();
		}
	};

	let supervisor: ChildSupervisor | null = null;
	let tempDir: string | null = null;
	try {
		tempDir = mkdtempSync(join(tmpdir(), "pi-agent-chain-2-"));
		const promptFilePath = join(tempDir, "system-prompt.md");
		writeFileSync(promptFilePath, step.agentDef.body, { encoding: "utf8", mode: 0o600 });
		const args = buildSpawnArgs({
			step,
			promptFilePath,
			input,
			original,
			sessionId: readSessionId(),
			ctxModel,
			ctxThinking,
		});
		const invocation = resolvePiInvocation(args);
		const proc = spawn(invocation.command, invocation.args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env },
		});
		supervisor = superviseChild(proc, { gracePeriodMs: GRACE_PERIOD_MS, signal });
		activeSupervisors.add(supervisor);

		const parser = createJsonLineParser(handleEvent);
		if (proc.stdout) {
			proc.stdout.setEncoding("utf8");
			proc.stdout.on("data", (chunk: string | Buffer) => {
				const chunkText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				parser.push(chunkText);
			});
			proc.stdout.on("end", () => parser.flush());
		}
		if (proc.stderr) {
			proc.stderr.setEncoding("utf8");
			proc.stderr.on("data", (chunk: string | Buffer) => {
				const chunkText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				if (stderr.length < MAX_STDERR_CHARS) {
					stderr += chunkText.slice(0, MAX_STDERR_CHARS - stderr.length);
				}
			});
		}

		const exit = await supervisor.waitForExit();
		parser.flush();
		stepOutput = selectStepOutput(eventState);

		if (exit.cause === "spawn_error") {
			stepError = truncateModelOutput(`Error spawning agent: ${exit.message ?? "unknown"}`);
		} else if (exit.cause === "user" || exit.cause === "shutdown") {
			stepAborted = true;
			stepError = exit.cause === "user" ? "Aborted by user" : "Aborted due to session shutdown";
		} else if (exit.exitCode !== 0) {
			const stderrText = stderr.trim();
			stepError = `Agent exited with code ${exit.exitCode}${stderrText ? `: ${truncateModelOutput(stderrText)}` : ""}`;
		} else if (eventState.stopReason === "error" || eventState.stopReason === "aborted") {
			stepAborted = eventState.stopReason === "aborted";
			stepError = truncateModelOutput(
				eventState.errorMessage || (eventState.stopReason === "aborted" ? "Agent aborted" : "Agent reported an error"),
			);
		}
	} catch (error) {
		stepError = truncateModelOutput(error instanceof Error ? error.message : String(error));
	} finally {
		if (supervisor) {
			activeSupervisors.delete(supervisor);
			supervisor.dispose();
		}
		if (tempDir) {
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup.
			}
		}
	}

	return {
		output: stepOutput,
		error: stepError,
		aborted: stepAborted,
		stderr,
		provider: eventState.provider,
		model: eventState.model,
		usage: eventState.hasUsage ? cloneUsage(eventState.usage) : undefined,
	};
}
