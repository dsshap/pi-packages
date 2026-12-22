import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { ChainStep, ReasoningLevel } from "./chain-config.js";

export interface PromptVars {
	input: string;
	original: string;
}

export type ModelRef =
	| {
			provider?: string | null;
			id?: string | null;
	  }
	| null
	| undefined;

export interface PiInvocation {
	command: string;
	args: string[];
}

export interface BuildSpawnArgsInput {
	/** Step config with effective (merged/deduped) extensions. */
	step: ChainStep;
	/** Path to the temp file containing the agent system prompt body. */
	promptFilePath: string;
	/** Prior step output, or the task for the first step. */
	input: string;
	/** Original task text, for $ORIGINAL interpolation. */
	original: string;
	/** Parent Pi session id, passed through as --session-id when non-empty. */
	sessionId?: string | null;
	/** Orchestrator model, used as fallback when step.model is unset or wildcard. */
	ctxModel?: ModelRef;
	/** Orchestrator thinking level, used as fallback when step.reasoning is unset. */
	ctxThinking?: string | null;
}

export interface ResolvePiInvocationOptions {
	execPath?: string;
	argv1?: string | null;
	fileExists?: (path: string) => boolean;
}

const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function interpolatePrompt(template: string, vars: PromptVars): string {
	return template.replace(/\$(INPUT|ORIGINAL)(?![A-Za-z0-9_])/g, (_match, key: "INPUT" | "ORIGINAL") => {
		return key === "INPUT" ? vars.input : vars.original;
	});
}

export function resolveModel(stepModel?: string, ctxModel?: ModelRef): string | undefined {
	if (typeof stepModel === "string") {
		const trimmed = stepModel.trim();
		if (trimmed !== "" && trimmed !== "*/*") return stepModel;
	}
	const provider = ctxModel?.provider;
	const id = ctxModel?.id;
	if (typeof provider === "string" && provider.trim() !== "" && typeof id === "string" && id.trim() !== "") {
		return `${provider}/${id}`;
	}
	return undefined;
}

export function resolveReasoning(stepReasoning?: ReasoningLevel, ctxThinking?: string | null): string | undefined {
	if (typeof stepReasoning === "string" && stepReasoning.trim() !== "") return stepReasoning;
	if (typeof ctxThinking === "string" && ctxThinking.trim() !== "") return ctxThinking.trim();
	return undefined;
}

export function buildSpawnArgs(input: BuildSpawnArgsInput): string[] {
	const { step, promptFilePath, input: stepInput, original, sessionId, ctxModel, ctxThinking } = input;

	if (typeof promptFilePath !== "string" || promptFilePath.trim() === "") {
		throw new Error("promptFilePath must be a non-empty string");
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];

	if (typeof sessionId === "string" && sessionId !== "") {
		if (!SESSION_ID_RE.test(sessionId)) {
			throw new Error(`Invalid session id ${JSON.stringify(sessionId)}`);
		}
		args.push("--session-id", sessionId);
	}

	args.push("--no-extensions", "--no-prompt-templates", "--no-skills", "--no-mcp");
	args.push(step.systemPrompt === "replace" ? "--system-prompt" : "--append-system-prompt", promptFilePath);

	const model = resolveModel(step.model, ctxModel);
	if (model !== undefined) args.push("--model", model);

	const reasoning = resolveReasoning(step.reasoning, ctxThinking);
	if (reasoning !== undefined) args.push("--thinking", reasoning);

	if (step.tools !== undefined) args.push("--tools", step.tools);
	if (step.excludeTools !== undefined) args.push("--exclude-tools", step.excludeTools);
	if (step.noBuiltinTools === true) args.push("--no-builtin-tools");

	for (const extension of step.extensions) {
		args.push("--extension", extension);
	}
	for (const template of step.promptTemplates) {
		args.push("--prompt-template", template);
	}

	args.push(...step.flags);
	args.push("--", interpolatePrompt(step.prompt, { input: stepInput, original }));
	return args;
}

export function resolvePiInvocation(args: string[], opts: ResolvePiInvocationOptions = {}): PiInvocation {
	const execPath = opts.execPath ?? process.execPath;
	const currentScript = opts.argv1 === undefined ? process.argv[1] : (opts.argv1 ?? undefined);
	const fileExists = opts.fileExists ?? existsSync;

	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));

	if (currentScript !== undefined && currentScript !== "" && !isBunVirtualScript && fileExists(currentScript)) {
		return { command: execPath, args: [currentScript, ...args] };
	}

	const execName = basename(execPath.replace(/\\/g, "/")).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: "pi", args: [...args] };
	}

	return { command: execPath, args: [...args] };
}
