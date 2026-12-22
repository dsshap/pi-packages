import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import * as yaml from "js-yaml";

export interface ChainConfigErrorInit {
	yamlPath?: string;
	stepIndex?: number;
	cause?: unknown;
}

export class ChainConfigError extends Error {
	readonly yamlPath?: string;
	readonly stepIndex?: number;

	constructor(message: string, init: ChainConfigErrorInit = {}) {
		super(message, init.cause === undefined ? undefined : { cause: init.cause });
		this.name = "ChainConfigError";
		this.yamlPath = init.yamlPath;
		this.stepIndex = init.stepIndex;
	}
}

export function contextPrefix(yamlPath: string, stepIndex?: number): string {
	return stepIndex === undefined ? yamlPath : `${yamlPath}: step[${stepIndex}]`;
}

export function configError(yamlPath: string, message: string, stepIndex?: number, cause?: unknown): ChainConfigError {
	return new ChainConfigError(`${contextPrefix(yamlPath, stepIndex)}: ${message}`, { yamlPath, stepIndex, cause });
}

export function splitShellWords(input: string, yamlPath: string, stepIndex?: number): string[] {
	const tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];

		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			continue;
		}

		if (inDouble) {
			if (ch === "\\") {
				const next = input[i + 1];
				if (next === undefined) {
					throw configError(yamlPath, "flags has a trailing backslash", stepIndex);
				}
				if (next === '"' || next === "\\") {
					current += next;
					i++;
				} else {
					current += "\\";
				}
			} else if (ch === '"') {
				inDouble = false;
			} else {
				current += ch;
			}
			continue;
		}

		if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}

		if (ch === "'") {
			inSingle = true;
			hasToken = true;
			continue;
		}

		if (ch === '"') {
			inDouble = true;
			hasToken = true;
			continue;
		}

		if (ch === "\\") {
			const next = input[i + 1];
			if (next === undefined) {
				throw configError(yamlPath, "flags has a trailing backslash", stepIndex);
			}
			current += next;
			hasToken = true;
			i++;
			continue;
		}

		current += ch;
		hasToken = true;
	}

	if (inSingle) throw configError(yamlPath, "flags has an unclosed single quote", stepIndex);
	if (inDouble) throw configError(yamlPath, "flags has an unclosed double quote", stepIndex);
	if (hasToken) tokens.push(current);
	return tokens;
}

export function parseFlags(value: unknown, yamlPath: string, stepIndex?: number): string[] {
	if (value === undefined) return [];
	if (typeof value === "string") return splitShellWords(value, yamlPath, stepIndex);
	if (Array.isArray(value)) {
		const out: string[] = [];
		for (let i = 0; i < value.length; i++) {
			const entry = value[i];
			if (typeof entry !== "string") {
				throw configError(yamlPath, `flags[${i}] must be a string`, stepIndex);
			}
			out.push(entry);
		}
		return out;
	}
	throw configError(yamlPath, `"flags" must be a string or a list of strings`, stepIndex);
}

export type SystemPromptMode = "append" | "replace";
export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentDef {
	name: string;
	description: string;
	body: string;
	sourcePath: string;
}

export interface ChainStep {
	/** Trimmed agent reference from the YAML (bare name or path). */
	agent: string;
	/** Resolved agent definition. */
	agentDef: AgentDef;
	prompt: string;
	systemPrompt: SystemPromptMode;
	model?: string;
	reasoning?: ReasoningLevel;
	tools?: string;
	excludeTools?: string;
	noBuiltinTools?: boolean;
	/** Effective extensions: chain-level followed by step-level, deduped and resolved. */
	extensions: string[];
	promptTemplates: string[];
	flags: string[];
}

export interface ChainDef {
	name: string;
	description: string;
	orchestrator?: string;
	orchestratorAgent?: AgentDef;
	extensions: string[];
	steps: ChainStep[];
	sourcePath: string;
}

export interface ParsedChain {
	chain: ChainDef;
	/** Unique resolved agents in first-seen order (orchestrator, then steps). */
	agents: AgentDef[];
	warnings: string[];
}

export interface ParseChainOptions {
	bundledDir: string;
}

export type ChainConfigSource = "flag" | "project" | "global" | "bundled";

export type LoadedChainConfig = ParsedChain & {
	sourcePath: string;
	source: ChainConfigSource;
};

export interface LoadChainConfigOptions {
	cwd: string;
	flagValue?: string;
	/** Directory containing bundled agent .md files and agent-chain.yaml. */
	bundledDir: string;
	/** Config directory name (e.g. Pi's CONFIG_DIR_NAME), passed in by the caller. */
	configDirName: string;
	/** Pi agent config directory (e.g. from getAgentDir()); global config lives at <agentDir>/extensions/agent-chain.yaml. */
	agentDir: string;
	isProjectTrusted: boolean;
}

export interface DiscoveredChainConfig {
	sourcePath: string;
	source: ChainConfigSource;
	warnings: string[];
}

export interface ResolveAssetPathsOptions {
	label: "extension" | "prompt-template";
	allowBuiltin: boolean;
	stepIndex?: number;
}

const ROOT_KEYS = new Set(["name", "description", "orchestrator", "extensions", "steps"]);
const STEP_KEYS = new Set([
	"agent",
	"prompt",
	"system-prompt",
	"model",
	"reasoning",
	"tools",
	"exclude-tools",
	"no-builtin-tools",
	"extensions",
	"prompt-templates",
	"flags",
]);
const SYSTEM_PROMPT_MODES = new Set<SystemPromptMode>(["append", "replace"]);
const REASONING_LEVELS = new Set<ReasoningLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function parseRequiredString(value: unknown, field: string, yamlPath: string, stepIndex?: number): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw configError(yamlPath, `"${field}" is required and must be a non-empty string`, stepIndex);
	}
	return value;
}

function parseOptionalString(value: unknown, field: string, yamlPath: string, stepIndex?: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw configError(yamlPath, `"${field}" must be a string`, stepIndex);
	}
	return value;
}

function parseOptionalEnum<T extends string>(
	value: unknown,
	field: string,
	allowed: Set<T>,
	expected: string,
	yamlPath: string,
	stepIndex?: number,
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !allowed.has(value as T)) {
		throw configError(yamlPath, `invalid "${field}" value ${JSON.stringify(value)} (expected ${expected})`, stepIndex);
	}
	return value as T;
}

function parseOptionalModel(value: unknown, yamlPath: string, stepIndex?: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw configError(yamlPath, `"model" must be a string`, stepIndex);
	}
	const trimmed = value.trim();
	if (trimmed !== "" && trimmed !== "*/*") return trimmed;
	return undefined;
}

function parseOptionalBoolean(value: unknown, field: string, yamlPath: string, stepIndex?: number): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		throw configError(yamlPath, `"${field}" must be a boolean`, stepIndex);
	}
	return value;
}

function parseStringList(value: unknown, field: string, yamlPath: string, stepIndex?: number): string[] {
	if (typeof value === "string") {
		return value
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean);
	}
	if (Array.isArray(value)) {
		const out: string[] = [];
		for (let i = 0; i < value.length; i++) {
			const entry = value[i];
			if (typeof entry !== "string") {
				throw configError(yamlPath, `${field}[${i}] must be a string`, stepIndex);
			}
			const trimmed = entry.trim();
			if (trimmed) out.push(trimmed);
		}
		return out;
	}
	throw configError(yamlPath, `${field} must be a comma-separated string or a list of strings`, stepIndex);
}

function parseOptionalStringList(value: unknown, field: string, yamlPath: string, stepIndex?: number): string[] {
	return value === undefined ? [] : parseStringList(value, field, yamlPath, stepIndex);
}

function parseOptionalCommaList(value: unknown, field: string, yamlPath: string, stepIndex?: number): string | undefined {
	if (value === undefined) return undefined;
	const list = parseStringList(value, field, yamlPath, stepIndex);
	return list.length > 0 ? list.join(",") : undefined;
}

function dedupe(values: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (!seen.has(value)) {
			seen.add(value);
			out.push(value);
		}
	}
	return out;
}

function isPassthroughSource(value: string, allowBuiltin: boolean): boolean {
	return (
		value.startsWith("npm:") || value.startsWith("git:") || (allowBuiltin && value.startsWith("builtin:")) || isAbsolute(value)
	);
}

export function resolveAssetPaths(values: string[], yamlPath: string, opts: ResolveAssetPathsOptions): string[] {
	const yamlDir = dirname(yamlPath);
	return values.map((value) => {
		if (isPassthroughSource(value, opts.allowBuiltin)) return value;
		const resolved = resolve(yamlDir, value);
		if (!existsSync(resolved)) {
			throw configError(yamlPath, `${opts.label} "${value}" not found (resolved to ${resolved})`, opts.stepIndex);
		}
		return resolved;
	});
}

export function parseAgentFile(content: string, sourcePath: string, warnings: string[] = []): AgentDef {
	const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
	const normalized = withoutBom.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	const isDelimiter = (line: string | undefined) => line !== undefined && line.trimEnd() === "---";

	if (!isDelimiter(lines[0])) {
		throw new ChainConfigError(`${sourcePath}: agent file must start with a "---" frontmatter delimiter`, {
			yamlPath: sourcePath,
		});
	}

	let closingIndex = -1;
	for (let i = 1; i < lines.length; i++) {
		if (isDelimiter(lines[i])) {
			closingIndex = i;
			break;
		}
	}
	if (closingIndex === -1) {
		throw new ChainConfigError(`${sourcePath}: agent frontmatter is missing a closing "---" delimiter`, {
			yamlPath: sourcePath,
		});
	}

	const frontmatter = lines.slice(1, closingIndex).join("\n");
	let data: unknown;
	try {
		data = yaml.load(frontmatter);
	} catch (error) {
		throw new ChainConfigError(`${sourcePath}: invalid YAML frontmatter: ${errorMessage(error)}`, {
			yamlPath: sourcePath,
			cause: error,
		});
	}
	if (!isPlainObject(data)) {
		throw new ChainConfigError(`${sourcePath}: agent frontmatter must be a YAML mapping`, { yamlPath: sourcePath });
	}

	for (const key of Object.keys(data)) {
		if (key !== "name" && key !== "description") {
			warnings.push(`Agent file "${sourcePath}": ignoring unsupported frontmatter key "${key}"`);
		}
	}

	const rawName = data.name;
	if (typeof rawName !== "string" || rawName.trim() === "") {
		throw new ChainConfigError(`${sourcePath}: agent frontmatter requires a non-empty "name" string`, {
			yamlPath: sourcePath,
		});
	}
	const name = rawName.trim();

	let description = "";
	if (data.description !== undefined) {
		if (typeof data.description !== "string") {
			throw new ChainConfigError(`${sourcePath}: agent frontmatter "description" must be a string`, {
				yamlPath: sourcePath,
			});
		}
		description = data.description;
	}

	const body = lines
		.slice(closingIndex + 1)
		.join("\n")
		.trim();
	if (!body) {
		throw new ChainConfigError(`${sourcePath}: agent body must not be empty`, { yamlPath: sourcePath });
	}

	return { name, description, body, sourcePath };
}

function resolveAgentForChain(
	ref: string,
	role: string,
	yamlPath: string,
	bundledDir: string,
	stepIndex: number | undefined,
	cache: Map<string, AgentDef>,
	agents: AgentDef[],
	warnings: string[],
): AgentDef {
	const isBare = !ref.includes("/") && !ref.includes("\\") && !ref.endsWith(".md");
	const candidate = resolve(isBare ? join(bundledDir, `${ref}.md`) : isAbsolute(ref) ? ref : resolve(dirname(yamlPath), ref));

	const cached = cache.get(candidate);
	if (cached) return cached;

	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(candidate);
	} catch {
		throw configError(yamlPath, `${role} "${ref}" not found (searched ${candidate})`, stepIndex);
	}
	if (!stats.isFile()) {
		throw configError(yamlPath, `${role} "${ref}" is not a file (searched ${candidate})`, stepIndex);
	}

	let content: string;
	try {
		content = readFileSync(candidate, "utf8");
	} catch (error) {
		throw configError(yamlPath, `failed to read ${role} "${ref}" at ${candidate}: ${errorMessage(error)}`, stepIndex, error);
	}

	let agent: AgentDef;
	try {
		agent = parseAgentFile(content, candidate, warnings);
	} catch (error) {
		throw configError(yamlPath, `${role} "${ref}" could not be loaded: ${errorMessage(error)}`, stepIndex, error);
	}

	cache.set(candidate, agent);
	agents.push(agent);
	return agent;
}

interface StepParseContext {
	yamlPath: string;
	bundledDir: string;
	chainExtensions: string[];
	agentCache: Map<string, AgentDef>;
	agents: AgentDef[];
	warnings: string[];
}

function parseStep(rawStep: Record<string, unknown>, stepIndex: number, ctx: StepParseContext): ChainStep {
	const { yamlPath, bundledDir, chainExtensions, agentCache, agents, warnings } = ctx;

	for (const key of Object.keys(rawStep)) {
		if (!STEP_KEYS.has(key)) {
			throw configError(yamlPath, `unknown step key "${key}"`, stepIndex);
		}
	}

	const agentRef = parseRequiredString(rawStep.agent, "agent", yamlPath, stepIndex).trim();

	const prompt = parseRequiredString(rawStep.prompt, "prompt", yamlPath, stepIndex);

	const systemPrompt =
		parseOptionalEnum(
			rawStep["system-prompt"],
			"system-prompt",
			SYSTEM_PROMPT_MODES,
			'"append" or "replace"',
			yamlPath,
			stepIndex,
		) ?? "append";

	const model = parseOptionalModel(rawStep.model, yamlPath, stepIndex);

	const reasoning = parseOptionalEnum(
		rawStep.reasoning,
		"reasoning",
		REASONING_LEVELS,
		"off|minimal|low|medium|high|xhigh|max",
		yamlPath,
		stepIndex,
	);

	const tools = parseOptionalCommaList(rawStep.tools, "tools", yamlPath, stepIndex);

	const excludeTools = parseOptionalCommaList(rawStep["exclude-tools"], "exclude-tools", yamlPath, stepIndex);

	const noBuiltinTools = parseOptionalBoolean(rawStep["no-builtin-tools"], "no-builtin-tools", yamlPath, stepIndex);

	const rawStepExtensions = parseOptionalStringList(rawStep.extensions, "extensions", yamlPath, stepIndex);
	const resolvedStepExtensions = resolveAssetPaths(rawStepExtensions, yamlPath, {
		label: "extension",
		allowBuiltin: true,
		stepIndex,
	});
	const extensions = dedupe([...chainExtensions, ...resolvedStepExtensions]);

	const rawPromptTemplates = parseOptionalStringList(rawStep["prompt-templates"], "prompt-templates", yamlPath, stepIndex);
	const promptTemplates = resolveAssetPaths(rawPromptTemplates, yamlPath, {
		label: "prompt-template",
		allowBuiltin: false,
		stepIndex,
	});

	const flags = parseFlags(rawStep.flags, yamlPath, stepIndex);

	const agentDef = resolveAgentForChain(agentRef, "step agent", yamlPath, bundledDir, stepIndex, agentCache, agents, warnings);

	const step: ChainStep = {
		agent: agentRef,
		agentDef,
		prompt,
		systemPrompt,
		extensions,
		promptTemplates,
		flags,
	};
	if (model !== undefined) step.model = model;
	if (reasoning !== undefined) step.reasoning = reasoning;
	if (tools !== undefined) step.tools = tools;
	if (excludeTools !== undefined) step.excludeTools = excludeTools;
	if (noBuiltinTools !== undefined) step.noBuiltinTools = noBuiltinTools;
	return step;
}

export function parseChainYaml(raw: string, yamlPath: string, opts: ParseChainOptions): ParsedChain {
	const { bundledDir } = opts;

	let document: unknown;
	try {
		document = yaml.load(raw);
	} catch (error) {
		throw configError(yamlPath, `YAML parse error: ${errorMessage(error)}`, undefined, error);
	}
	if (!isPlainObject(document)) {
		throw configError(yamlPath, "chain config must be a YAML mapping");
	}

	for (const key of Object.keys(document)) {
		if (!ROOT_KEYS.has(key)) {
			throw configError(yamlPath, `unknown root key "${key}"`);
		}
	}

	let name: string;
	if (document.name === undefined) {
		name = basename(yamlPath, extname(yamlPath));
	} else if (typeof document.name !== "string") {
		throw configError(yamlPath, `"name" must be a string`);
	} else {
		name = document.name.trim();
		if (!name) throw configError(yamlPath, `"name" must not be empty`);
	}

	const description = parseOptionalString(document.description, "description", yamlPath) ?? "";

	let orchestrator: string | undefined;
	if (document.orchestrator !== undefined) {
		if (typeof document.orchestrator !== "string" || document.orchestrator.trim() === "") {
			throw configError(yamlPath, `"orchestrator" must be a non-empty string`);
		}
		orchestrator = document.orchestrator.trim();
	}

	const rawChainExtensions = parseOptionalStringList(document.extensions, "extensions", yamlPath);
	const chainExtensions = resolveAssetPaths(rawChainExtensions, yamlPath, { label: "extension", allowBuiltin: true });

	const rawSteps = document.steps;
	if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
		throw configError(yamlPath, `"steps" is required and must be a non-empty list`);
	}
	const stepObjects: Record<string, unknown>[] = [];
	for (let i = 0; i < rawSteps.length; i++) {
		const rawStep = rawSteps[i];
		if (!isPlainObject(rawStep)) {
			throw configError(yamlPath, "step must be a mapping", i);
		}
		stepObjects.push(rawStep);
	}

	const agentCache = new Map<string, AgentDef>();
	const agents: AgentDef[] = [];
	const warnings: string[] = [];

	let orchestratorAgent: AgentDef | undefined;
	if (orchestrator !== undefined) {
		orchestratorAgent = resolveAgentForChain(
			orchestrator,
			"orchestrator",
			yamlPath,
			bundledDir,
			undefined,
			agentCache,
			agents,
			warnings,
		);
	}

	const stepContext: StepParseContext = {
		yamlPath,
		bundledDir,
		chainExtensions,
		agentCache,
		agents,
		warnings,
	};
	const steps = stepObjects.map((rawStep, index) => parseStep(rawStep, index, stepContext));

	const chain: ChainDef = {
		name,
		description,
		extensions: chainExtensions,
		steps,
		sourcePath: yamlPath,
	};
	if (orchestrator !== undefined) chain.orchestrator = orchestrator;
	if (orchestratorAgent !== undefined) chain.orchestratorAgent = orchestratorAgent;

	return { chain, agents, warnings };
}

function readChainConfigFile(sourcePath: string): string {
	if (!existsSync(sourcePath)) {
		throw new ChainConfigError(`Chain config file not found: ${sourcePath}`, { yamlPath: sourcePath });
	}
	try {
		return readFileSync(sourcePath, "utf8");
	} catch (error) {
		throw new ChainConfigError(`Failed to read chain config file "${sourcePath}": ${errorMessage(error)}`, {
			yamlPath: sourcePath,
			cause: error,
		});
	}
}

export function discoverChainConfig(opts: LoadChainConfigOptions): DiscoveredChainConfig {
	const { cwd, flagValue, bundledDir, configDirName, agentDir, isProjectTrusted } = opts;

	const warnings: string[] = [];
	const trimmedFlag = flagValue?.trim();
	if (trimmedFlag) {
		return {
			sourcePath: isAbsolute(trimmedFlag) ? trimmedFlag : resolve(cwd, trimmedFlag),
			source: "flag",
			warnings,
		};
	}

	const bundledPath = join(bundledDir, "agent-chain.yaml");
	const globalPath = join(agentDir, "extensions", "agent-chain.yaml");
	const projectPath = join(cwd, configDirName, "agents", "agent-chain.yaml");
	const projectExists = existsSync(projectPath);
	const globalExists = existsSync(globalPath);

	if (projectExists && isProjectTrusted) {
		return { sourcePath: projectPath, source: "project", warnings };
	}
	if (globalExists) {
		if (projectExists) {
			warnings.push(
				`Ignoring project chain config "${projectPath}" because the project is not trusted; using global config "${globalPath}" instead.`,
			);
		}
		return { sourcePath: globalPath, source: "global", warnings };
	}
	if (projectExists) {
		warnings.push(
			`Ignoring project chain config "${projectPath}" because the project is not trusted; using bundled config instead.`,
		);
		return { sourcePath: bundledPath, source: "bundled", warnings };
	}
	return { sourcePath: bundledPath, source: "bundled", warnings };
}

export function loadChainConfig(opts: LoadChainConfigOptions): LoadedChainConfig {
	const discovery = discoverChainConfig(opts);
	const raw = readChainConfigFile(discovery.sourcePath);
	const parsed = parseChainYaml(raw, discovery.sourcePath, { bundledDir: opts.bundledDir });
	return {
		...parsed,
		sourcePath: discovery.sourcePath,
		source: discovery.source,
		warnings: [...discovery.warnings, ...parsed.warnings],
	};
}
