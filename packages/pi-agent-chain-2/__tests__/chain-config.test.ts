import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChainConfigError, loadChainConfig, parseAgentFile, parseChainYaml } from "../src/chain-config.js";

let root: string;
let bundledDir: string;
let agentDir: string;

function agentMarkdown(name: string, body: string, description = ""): string {
	return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

function writeFixture(relativePath: string, content: string): string {
	const fullPath = join(root, relativePath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, content, "utf8");
	return fullPath;
}

function writeGlobalConfig(yamlBody: string): string {
	const yamlPath = join(agentDir, "extensions", "agent-chain.yaml");
	mkdirSync(dirname(yamlPath), { recursive: true });
	writeFileSync(yamlPath, yamlBody, "utf8");
	return yamlPath;
}

function writeBundledAgent(name: string, body: string, description = `${name} description`): string {
	const agentPath = join(bundledDir, `${name}.md`);
	mkdirSync(dirname(agentPath), { recursive: true });
	writeFileSync(agentPath, agentMarkdown(name, body, description), "utf8");
	return agentPath;
}

function parseYaml(raw: string, relativeYamlPath = "agent-chain.yaml") {
	const yamlPath = join(root, relativeYamlPath);
	mkdirSync(dirname(yamlPath), { recursive: true });
	return parseChainYaml(raw, yamlPath, { bundledDir });
}

function captureError(fn: () => unknown): ChainConfigError {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(ChainConfigError);
		return error as ChainConfigError;
	}
	throw new Error("Expected ChainConfigError to be thrown");
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-chain-config-"));
	bundledDir = join(root, "bundled");
	agentDir = join(root, "agent");
	writeBundledAgent("planner", "Planner body.", "Plans the work");
	writeBundledAgent("builder", "Builder body.", "Builds the work");
	writeBundledAgent("reviewer", "Reviewer body.", "Reviews the work");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("parseChainYaml — valid configs and defaults", () => {
	it("parses a full config with every field", () => {
		const chainExt = writeFixture("project/exts/chain-ext.ts", "// chain ext\n");
		writeFixture("project/exts/step-ext/package.json", "{}\n");
		const template = writeFixture("project/templates/prompt.md", "# template\n");
		const yamlPath = join(root, "project", "agent-chain.yaml");
		const raw = `
name: full-chain
description: Full pipeline
orchestrator: planner
extensions:
  - npm:@scope/chain-ext
  - ./exts/chain-ext.ts
steps:
  - agent: builder
    prompt: "Build: $INPUT"
    system-prompt: replace
    model: anthropic/claude-opus-4-7
    reasoning: high
    tools: " read, , grep ,"
    exclude-tools:
      - bash
      - " write "
      - ""
    no-builtin-tools: true
    extensions: [npm:@scope/step-ext, ./exts/step-ext]
    prompt-templates: ./templates/prompt.md
    flags: "--o-tag 'research lab'"
`;
		const parsed = parseChainYaml(raw, yamlPath, { bundledDir });
		const chain = parsed.chain;

		expect(chain.name).toBe("full-chain");
		expect(chain.description).toBe("Full pipeline");
		expect(chain.orchestrator).toBe("planner");
		expect(chain.orchestratorAgent).toEqual({
			name: "planner",
			description: "Plans the work",
			body: "Planner body.",
			sourcePath: join(bundledDir, "planner.md"),
		});
		expect(chain.sourcePath).toBe(yamlPath);
		expect(chain.extensions).toEqual(["npm:@scope/chain-ext", chainExt]);
		expect(chain.steps).toHaveLength(1);

		const step = chain.steps[0];
		expect(step.agent).toBe("builder");
		expect(step.agentDef).toEqual({
			name: "builder",
			description: "Builds the work",
			body: "Builder body.",
			sourcePath: join(bundledDir, "builder.md"),
		});
		expect(step.prompt).toBe("Build: $INPUT");
		expect(step.systemPrompt).toBe("replace");
		expect(step.model).toBe("anthropic/claude-opus-4-7");
		expect(step.reasoning).toBe("high");
		expect(step.tools).toBe("read,grep");
		expect(step.excludeTools).toBe("bash,write");
		expect(step.noBuiltinTools).toBe(true);
		expect(step.extensions).toEqual([
			"npm:@scope/chain-ext",
			chainExt,
			"npm:@scope/step-ext",
			resolve(root, "project", "exts/step-ext"),
		]);
		expect(step.promptTemplates).toEqual([template]);
		expect(step.flags).toEqual(["--o-tag", "research lab"]);

		expect(parsed.agents.map((agent) => agent.name)).toEqual(["planner", "builder"]);
		expect(parsed.warnings).toEqual([]);
	});

	it("applies defaults for a minimal config and derives name from .yml basename", () => {
		const yamlPath = join(root, "minimal.yml");
		const parsed = parseChainYaml("steps:\n  - agent: planner\n    prompt: Do it\n", yamlPath, { bundledDir });
		const chain = parsed.chain;

		expect(chain.name).toBe("minimal");
		expect(chain.description).toBe("");
		expect(chain.extensions).toEqual([]);
		expect(chain.orchestrator).toBeUndefined();
		expect(chain.orchestratorAgent).toBeUndefined();
		expect("orchestrator" in chain).toBe(false);
		expect(chain.sourcePath).toBe(yamlPath);

		const step = chain.steps[0];
		expect(step.systemPrompt).toBe("append");
		expect(step.extensions).toEqual([]);
		expect(step.promptTemplates).toEqual([]);
		expect(step.flags).toEqual([]);
		expect(step.model).toBeUndefined();
		expect(step.reasoning).toBeUndefined();
		expect(step.tools).toBeUndefined();
		expect(step.excludeTools).toBeUndefined();
		expect(step.noBuiltinTools).toBeUndefined();
		expect("model" in step).toBe(false);

		expect(parsed.agents).toHaveLength(1);
		expect(parsed.agents[0].name).toBe("planner");
		expect(parsed.agents[0].sourcePath).toBe(join(bundledDir, "planner.md"));
		expect(parsed.warnings).toEqual([]);
	});

	it("uses an explicit name over the basename and preserves description text", () => {
		const parsed = parseYaml("name: explicit\ndescription: Keep me\nsteps:\n  - agent: planner\n    prompt: hi\n");
		expect(parsed.chain.name).toBe("explicit");
		expect(parsed.chain.description).toBe("Keep me");
	});
});

describe("parseChainYaml — strict validation errors", () => {
	it("rejects unknown root keys with YAML path", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		const error = captureError(() => parseYaml("bogus: true\nsteps:\n  - agent: planner\n    prompt: hi\n"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain('unknown root key "bogus"');
		expect(error.yamlPath).toBe(yamlPath);
		expect(error.stepIndex).toBeUndefined();
	});

	it("rejects unknown step keys with YAML path and step index", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    unexpected: nope\n"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain('unknown step key "unexpected"');
		expect(error.yamlPath).toBe(yamlPath);
		expect(error.stepIndex).toBe(0);
	});

	it("rejects an invalid system-prompt value", () => {
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    system-prompt: prepend\n"));
		expect(error.message).toContain("system-prompt");
		expect(error.message).toContain("step[0]");
	});

	it("rejects an invalid reasoning value", () => {
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    reasoning: ultra\n"));
		expect(error.message).toContain("reasoning");
		expect(error.message).toContain("step[0]");
	});

	it("accepts every valid reasoning level", () => {
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
			const parsed = parseYaml(`steps:\n  - agent: planner\n    prompt: hi\n    reasoning: ${level}\n`);
			expect(parsed.chain.steps[0].reasoning).toBe(level);
		}
	});

	it("rejects missing or empty agent", () => {
		let error = captureError(() => parseYaml("steps:\n  - prompt: hi\n"));
		expect(error.message).toContain('"agent" is required');
		expect(error.message).toContain("step[0]");

		error = captureError(() => parseYaml('steps:\n  - agent: "   "\n    prompt: hi\n'));
		expect(error.message).toContain('"agent" is required');
		expect(error.stepIndex).toBe(0);
	});

	it("rejects missing or empty prompt", () => {
		let error = captureError(() => parseYaml("steps:\n  - agent: planner\n"));
		expect(error.message).toContain('"prompt" is required');
		expect(error.message).toContain("step[0]");

		error = captureError(() => parseYaml('steps:\n  - agent: planner\n    prompt: "  "\n'));
		expect(error.message).toContain('"prompt" is required');
		expect(error.stepIndex).toBe(0);
	});

	it("rejects missing, empty, or non-array steps", () => {
		let error = captureError(() => parseYaml("name: no-steps\n"));
		expect(error.message).toContain('"steps" is required');
		expect(error.message).toContain("agent-chain.yaml");

		error = captureError(() => parseYaml("steps: []\n"));
		expect(error.message).toContain('"steps" is required');

		error = captureError(() => parseYaml("steps: not-a-list\n"));
		expect(error.message).toContain('"steps" is required');

		error = captureError(() => parseYaml("steps:\n  agent: planner\n  prompt: hi\n"));
		expect(error.message).toContain('"steps" is required');
	});

	it("rejects non-mapping step entries", () => {
		const error = captureError(() => parseYaml("steps:\n  - just-a-string\n"));
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("step must be a mapping");
	});

	it("rejects non-plain YAML objects such as timestamps", () => {
		const rootError = captureError(() => parseYaml("2020-01-01\n"));
		expect(rootError.message).toContain("chain config must be a YAML mapping");

		const stepError = captureError(() => parseYaml("steps:\n  - 2020-01-01\n"));
		expect(stepError.message).toContain("step[0]");
		expect(stepError.message).toContain("step must be a mapping");
	});

	it("rejects non-object root values", () => {
		for (const raw of ["", "- one\n- two\n", '"hello"\n', "42\n"]) {
			const error = captureError(() => parseYaml(raw));
			expect(error.message).toContain("chain config must be a YAML mapping");
			expect(error.yamlPath).toBe(join(root, "agent-chain.yaml"));
		}
	});

	it("rejects malformed YAML with YAML path", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		const error = captureError(() => parseYaml("name: [unclosed\nsteps:\n  - agent: planner\n"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("YAML parse error");
		expect(error.yamlPath).toBe(yamlPath);
	});

	it("rejects non-string model", () => {
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    model: 123\n"));
		expect(error.message).toContain('"model" must be a string');
		expect(error.message).toContain("step[0]");
	});

	it("rejects non-boolean no-builtin-tools", () => {
		const error = captureError(() => parseYaml('steps:\n  - agent: planner\n    prompt: hi\n    no-builtin-tools: "true"\n'));
		expect(error.message).toContain('"no-builtin-tools" must be a boolean');
		expect(error.message).toContain("step[0]");
	});

	it("validates name, description, and orchestrator types", () => {
		expect(captureError(() => parseYaml("name: 123\nsteps:\n  - agent: planner\n    prompt: hi\n")).message).toContain(
			'"name" must be a string',
		);
		expect(captureError(() => parseYaml('name: "  "\nsteps:\n  - agent: planner\n    prompt: hi\n')).message).toContain(
			'"name" must not be empty',
		);
		expect(captureError(() => parseYaml("description: 7\nsteps:\n  - agent: planner\n    prompt: hi\n")).message).toContain(
			'"description" must be a string',
		);
		expect(captureError(() => parseYaml("orchestrator: 7\nsteps:\n  - agent: planner\n    prompt: hi\n")).message).toContain(
			'"orchestrator" must be a non-empty string',
		);
		expect(captureError(() => parseYaml('orchestrator: "  "\nsteps:\n  - agent: planner\n    prompt: hi\n')).message).toContain(
			'"orchestrator" must be a non-empty string',
		);
	});
});

describe("tools, exclude-tools, and model normalization", () => {
	it("normalizes comma strings by trimming and dropping empties", () => {
		const parsed = parseYaml(
			'steps:\n  - agent: planner\n    prompt: hi\n    tools: " read, , grep ,"\n    exclude-tools: " bash , ,write "\n',
		);
		expect(parsed.chain.steps[0].tools).toBe("read,grep");
		expect(parsed.chain.steps[0].excludeTools).toBe("bash,write");
	});

	it("normalizes YAML lists by trimming and dropping empties", () => {
		const parsed = parseYaml(
			'steps:\n  - agent: planner\n    prompt: hi\n    tools: [" read ", "", " grep "]\n    exclude-tools: [bash, " write ", ""]\n',
		);
		expect(parsed.chain.steps[0].tools).toBe("read,grep");
		expect(parsed.chain.steps[0].excludeTools).toBe("bash,write");
	});

	it("treats empty tool values as undefined", () => {
		const parsed = parseYaml('steps:\n  - agent: planner\n    prompt: hi\n    tools: ""\n    exclude-tools: []\n');
		expect(parsed.chain.steps[0].tools).toBeUndefined();
		expect(parsed.chain.steps[0].excludeTools).toBeUndefined();
		expect("tools" in parsed.chain.steps[0]).toBe(false);
		expect("excludeTools" in parsed.chain.steps[0]).toBe(false);
	});

	it("rejects non-string entries in tools lists", () => {
		let error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    tools: [read, 2]\n"));
		expect(error.message).toContain("tools[1] must be a string");
		expect(error.message).toContain("step[0]");

		error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    exclude-tools: [bash, true]\n"));
		expect(error.message).toContain("exclude-tools[1] must be a string");
		expect(error.message).toContain("step[0]");
	});

	it("rejects scalar non-string tools and exclude-tools values", () => {
		let error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    tools: 123\n"));
		expect(error.message).toContain("tools must be a comma-separated string or a list of strings");
		expect(error.message).toContain("step[0]");

		error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    exclude-tools: true\n"));
		expect(error.message).toContain("exclude-tools must be a comma-separated string or a list of strings");
		expect(error.message).toContain("step[0]");
	});

	it("trims model, maps empty and wildcard to undefined", () => {
		let parsed = parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    model: ' anthropic/claude ' \n");
		expect(parsed.chain.steps[0].model).toBe("anthropic/claude");

		parsed = parseYaml('steps:\n  - agent: planner\n    prompt: hi\n    model: "*/*"\n');
		expect(parsed.chain.steps[0].model).toBeUndefined();
		expect("model" in parsed.chain.steps[0]).toBe(false);

		parsed = parseYaml('steps:\n  - agent: planner\n    prompt: hi\n    model: "   "\n');
		expect(parsed.chain.steps[0].model).toBeUndefined();
	});

	it("preserves an explicit no-builtin-tools false", () => {
		const parsed = parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    no-builtin-tools: false\n");
		expect(parsed.chain.steps[0].noBuiltinTools).toBe(false);
	});
});

describe("extensions and prompt-templates resolution", () => {
	it("passes npm:, git:, builtin:, and absolute extension values through unchanged", () => {
		const parsed = parseYaml(`
extensions:
  - npm:@scope/foo
  - git:https://github.com/example/ext
  - builtin:core
  - /absolutely/not/checked/ext
steps:
  - agent: planner
    prompt: hi
`);
		expect(parsed.chain.extensions).toEqual([
			"npm:@scope/foo",
			"git:https://github.com/example/ext",
			"builtin:core",
			"/absolutely/not/checked/ext",
		]);
	});

	it("resolves relative extension files and directories against the YAML directory", () => {
		const extFile = writeFixture("project/exts/ext.ts", "// ext\n");
		const extDir = join(root, "project", "exts", "dir-ext");
		mkdirSync(extDir, { recursive: true });
		const parsed = parseYaml(
			"steps:\n  - agent: planner\n    prompt: hi\n    extensions: [./exts/ext.ts, ./exts/dir-ext]\n",
			"project/agent-chain.yaml",
		);
		expect(parsed.chain.steps[0].extensions).toEqual([extFile, extDir]);
	});

	it("throws for missing relative extensions with YAML path and resolved path", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    extensions: ./missing-ext\n"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("./missing-ext");
		expect(error.message).toContain(resolve(root, "missing-ext"));

		const rootError = captureError(() =>
			parseYaml("extensions: ./missing-root-ext\nsteps:\n  - agent: planner\n    prompt: hi\n"),
		);
		expect(rootError.message).toContain(yamlPath);
		expect(rootError.message).toContain("./missing-root-ext");
		expect(rootError.stepIndex).toBeUndefined();
	});

	it("parses comma-string and list extensions forms", () => {
		const parsed = parseYaml(`
extensions: "npm:a, npm:b"
steps:
  - agent: planner
    prompt: hi
    extensions: "npm:c, npm:d"
`);
		expect(parsed.chain.extensions).toEqual(["npm:a", "npm:b"]);
		expect(parsed.chain.steps[0].extensions).toEqual(["npm:a", "npm:b", "npm:c", "npm:d"]);
	});

	it("merges chain extensions before step extensions and dedupes preserving order", () => {
		const parsed = parseYaml(`
extensions: [npm:a, npm:b]
steps:
  - agent: planner
    prompt: hi
    extensions: [npm:b, npm:c, npm:a]
`);
		expect(parsed.chain.steps[0].extensions).toEqual(["npm:a", "npm:b", "npm:c"]);
	});

	it("keeps step-only extensions when chain has none", () => {
		const parsed = parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    extensions: [npm:step-only]\n");
		expect(parsed.chain.steps[0].extensions).toEqual(["npm:step-only"]);
	});

	it("passes absolute prompt-templates through and resolves existing relative paths", () => {
		const templateA = writeFixture("project/prompts/a.md", "a\n");
		const templateB = writeFixture("project/prompts/b.md", "b\n");
		let parsed = parseYaml(
			"steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: [./prompts/a.md, ./prompts/b.md]\n",
			"project/agent-chain.yaml",
		);
		expect(parsed.chain.steps[0].promptTemplates).toEqual([templateA, templateB]);

		parsed = parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: /abs/prompt-template\n");
		expect(parsed.chain.steps[0].promptTemplates).toEqual(["/abs/prompt-template"]);
	});

	it("passes npm:, git:, and absolute prompt-templates through unchanged", () => {
		const parsed = parseYaml(
			"steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: [npm:pkg, git:github.com/x/y, /abs/path]\n",
		);
		expect(parsed.chain.steps[0].promptTemplates).toEqual(["npm:pkg", "git:github.com/x/y", "/abs/path"]);
	});

	it("throws for missing relative prompt-templates and treats builtin: as relative", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		let error = captureError(() =>
			parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: ./missing-prompts\n"),
		);
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("missing-prompts");
		expect(error.message).toContain(resolve(root, "missing-prompts"));

		error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: builtin:core\n"));
		expect(error.message).toContain("builtin:core");
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain(resolve(root, "builtin:core"));
	});

	it("parses comma-string prompt-templates", () => {
		const templateA = writeFixture("project/prompts/a.md", "a\n");
		const templateB = writeFixture("project/prompts/b.md", "b\n");
		const parsed = parseYaml(
			"steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: ./prompts/a.md, ./prompts/b.md\n",
			"project/agent-chain.yaml",
		);
		expect(parsed.chain.steps[0].promptTemplates).toEqual([templateA, templateB]);
	});

	it("rejects scalar non-string extensions and prompt-templates values", () => {
		let error = captureError(() => parseYaml("extensions: 123\nsteps:\n  - agent: planner\n    prompt: hi\n"));
		expect(error.message).toContain("extensions must be a comma-separated string or a list of strings");
		expect(error.stepIndex).toBeUndefined();

		error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    extensions: 123\n"));
		expect(error.message).toContain("extensions must be a comma-separated string or a list of strings");
		expect(error.message).toContain("step[0]");

		error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: true\n"));
		expect(error.message).toContain("prompt-templates must be a comma-separated string or a list of strings");
		expect(error.message).toContain("step[0]");
	});
});

describe("flags parsing", () => {
	function flagsOf(flagsValue: string): string[] {
		return parseYaml(`steps:\n  - agent: planner\n    prompt: hi\n    flags: ${JSON.stringify(flagsValue)}\n`).chain.steps[0]
			.flags;
	}

	it("shell-splits double-quoted and single-quoted tokens", () => {
		expect(flagsOf(`--msg "hello world" --tag 'research lab'`)).toEqual(["--msg", "hello world", "--tag", "research lab"]);
	});

	it("handles escapes for spaces, quotes, and backslashes", () => {
		expect(flagsOf(String.raw`--path /tmp/foo\ bar --msg "say \"hi\"" --x 'a b'`)).toEqual([
			"--path",
			"/tmp/foo bar",
			"--msg",
			'say "hi"',
			"--x",
			"a b",
		]);
		expect(flagsOf(String.raw`"a\\b" c\"d`)).toEqual(["a\\b", 'c"d']);
	});

	it("preserves plain list passthrough verbatim", () => {
		const parsed = parseYaml('steps:\n  - agent: planner\n    prompt: hi\n    flags: ["--tag", "research lab", ""]\n');
		expect(parsed.chain.steps[0].flags).toEqual(["--tag", "research lab", ""]);
	});

	it("throws on unclosed quotes with step context", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		let error = captureError(() => flagsOf(`--msg "oops`));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("unclosed double quote");

		error = captureError(() => flagsOf(`--tag 'oops`));
		expect(error.message).toContain("unclosed single quote");
		expect(error.stepIndex).toBe(0);
	});

	it("throws on trailing backslash", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		let error = captureError(() => flagsOf("--path foo\\"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("trailing backslash");

		error = captureError(() => flagsOf('"foo\\'));
		expect(error.message).toContain("trailing backslash");
	});

	it("rejects non-string flags list entries", () => {
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    flags: [--ok, 123]\n"));
		expect(error.message).toContain("flags[1] must be a string");
		expect(error.message).toContain("step[0]");
	});

	it("rejects scalar non-string flags values", () => {
		const error = captureError(() => parseYaml("steps:\n  - agent: planner\n    prompt: hi\n    flags: 123\n"));
		expect(error.message).toContain('"flags" must be a string or a list of strings');
		expect(error.message).toContain("step[0]");
	});
});

describe("parseAgentFile", () => {
	it("parses quoted and multiline frontmatter values with CRLF normalization", () => {
		const sourcePath = "/tmp/agents/quoted.md";
		const content = [
			"---",
			'name: "quoted agent"',
			"description: >-",
			"  First line",
			"  second line",
			"---",
			"Body line 1",
			"Body line 2",
		].join("\r\n");
		const agent = parseAgentFile(content, sourcePath);
		expect(agent).toEqual({
			name: "quoted agent",
			description: "First line second line",
			body: "Body line 1\nBody line 2",
			sourcePath,
		});
	});

	it("defaults description to an empty string", () => {
		const agent = parseAgentFile("---\nname: solo\n---\nBody\n", "/tmp/solo.md");
		expect(agent.description).toBe("");
	});

	it("strips a leading UTF-8 BOM before parsing", () => {
		const agent = parseAgentFile("\uFEFF---\r\nname: bom\r\n---\r\nBody\r\n", "/tmp/bom.md");
		expect(agent.name).toBe("bom");
		expect(agent.body).toBe("Body");
	});

	it("collects unsupported frontmatter keys in warnings and ignores them", () => {
		const sourcePath = "/tmp/agents/extra.md";
		const warnings: string[] = [];
		const agent = parseAgentFile("---\nname: extra\nextra: ignored\ndescription: desc\n---\nBody\n", sourcePath, warnings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(sourcePath);
		expect(warnings[0]).toContain('ignoring unsupported frontmatter key "extra"');
		expect(agent).toEqual({ name: "extra", description: "desc", body: "Body", sourcePath });
	});

	it("rejects missing opening or closing frontmatter delimiters", () => {
		let error = captureError(() => parseAgentFile("name: no-delimiter\nBody\n", "/tmp/no-delim.md"));
		expect(error.message).toContain("/tmp/no-delim.md");
		expect(error.message).toContain("frontmatter");

		error = captureError(() => parseAgentFile("---\nname: unclosed\nBody\n", "/tmp/unclosed.md"));
		expect(error.message).toContain("/tmp/unclosed.md");
		expect(error.message).toContain("closing");
	});

	it("rejects malformed frontmatter YAML", () => {
		const error = captureError(() => parseAgentFile("---\nname: [unclosed\n---\nBody\n", "/tmp/bad-yaml.md"));
		expect(error.message).toContain("/tmp/bad-yaml.md");
		expect(error.message).toContain("invalid YAML frontmatter");
		expect(error.yamlPath).toBe("/tmp/bad-yaml.md");
	});

	it("rejects missing, empty, or non-string name and non-string description", () => {
		let error = captureError(() => parseAgentFile("---\ndescription: x\n---\nBody\n", "/tmp/no-name.md"));
		expect(error.message).toContain('"name"');

		error = captureError(() => parseAgentFile('---\nname: "  "\n---\nBody\n', "/tmp/empty-name.md"));
		expect(error.message).toContain('"name"');

		error = captureError(() => parseAgentFile("---\nname: 5\n---\nBody\n", "/tmp/num-name.md"));
		expect(error.message).toContain('"name"');

		error = captureError(() => parseAgentFile("---\nname: x\ndescription: 5\n---\nBody\n", "/tmp/desc.md"));
		expect(error.message).toContain('"description" must be a string');
	});

	it("rejects empty bodies", () => {
		const error = captureError(() => parseAgentFile("---\nname: x\n---\n   \n\n", "/tmp/no-body.md"));
		expect(error.message).toContain("/tmp/no-body.md");
		expect(error.message).toContain("body must not be empty");
	});
});

describe("agent resolution in chain parsing", () => {
	it("loads bare agent names from bundledDir", () => {
		const parsed = parseYaml("steps:\n  - agent: planner\n    prompt: hi\n");
		const agentDef = parsed.chain.steps[0].agentDef;
		expect(agentDef.name).toBe("planner");
		expect(agentDef.body).toBe("Planner body.");
		expect(agentDef.sourcePath).toBe(join(bundledDir, "planner.md"));
	});

	it("resolves YAML-relative and absolute agent paths", () => {
		const relativeAgentPath = writeFixture(
			"project/custom-agent.md",
			"---\nname: custom-agent\ndescription: local\n---\nCustom body.\n",
		);
		const absoluteAgentPath = writeFixture("abs/abs-agent.md", "---\nname: abs-agent\n---\nAbsolute body.\n");
		const parsed = parseYaml(
			`steps:\n  - agent: ./custom-agent.md\n    prompt: one\n  - agent: ${absoluteAgentPath}\n    prompt: two\n`,
			"project/agent-chain.yaml",
		);
		expect(parsed.chain.steps[0].agentDef.sourcePath).toBe(relativeAgentPath);
		expect(parsed.chain.steps[0].agentDef.description).toBe("local");
		expect(parsed.chain.steps[1].agentDef.sourcePath).toBe(absoluteAgentPath);
		expect(parsed.chain.steps[1].agentDef.description).toBe("");
	});

	it("errors on missing step agents with reference, searched path, YAML path, and step index", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		const error = captureError(() => parseYaml("steps:\n  - agent: missing-agent\n    prompt: hi\n"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("missing-agent");
		expect(error.message).toContain(join(bundledDir, "missing-agent.md"));
		expect(error.yamlPath).toBe(yamlPath);
		expect(error.stepIndex).toBe(0);
	});

	it("errors on missing relative .md agents using the YAML-relative path", () => {
		const error = captureError(() => parseYaml("steps:\n  - agent: ./nope.md\n    prompt: hi\n", "project/agent-chain.yaml"));
		expect(error.message).toContain("./nope.md");
		expect(error.message).toContain(resolve(root, "project", "nope.md"));
		expect(error.message).toContain("step[0]");
	});

	it("errors on missing orchestrator agents with reference and searched path", () => {
		const yamlPath = join(root, "agent-chain.yaml");
		const error = captureError(() => parseYaml("orchestrator: ghost\nsteps:\n  - agent: planner\n    prompt: hi\n"));
		expect(error.message).toContain(yamlPath);
		expect(error.message).toContain("orchestrator");
		expect(error.message).toContain("ghost");
		expect(error.message).toContain(join(bundledDir, "ghost.md"));
		expect(error.stepIndex).toBeUndefined();
	});

	it("resolves a relative orchestrator agent path", () => {
		const orchestratorPath = writeFixture(
			"project/orch.md",
			"---\nname: orch\ndescription: Orchestrates\n---\nOrchestrator instructions.\n",
		);
		const parsed = parseYaml("orchestrator: ./orch.md\nsteps:\n  - agent: planner\n    prompt: hi\n", "project/agent-chain.yaml");
		expect(parsed.chain.orchestrator).toBe("./orch.md");
		expect(parsed.chain.orchestratorAgent?.name).toBe("orch");
		expect(parsed.chain.orchestratorAgent?.sourcePath).toBe(orchestratorPath);
		expect(parsed.chain.orchestratorAgent?.body).toBe("Orchestrator instructions.");
		expect(parsed.agents[0].name).toBe("orch");
	});

	it("errors when an orchestrator agent file has invalid frontmatter", () => {
		writeFixture("project/bad-orch.md", "---\nname: [bad\n---\nBody\n");
		const error = captureError(() =>
			parseYaml("orchestrator: ./bad-orch.md\nsteps:\n  - agent: planner\n    prompt: hi\n", "project/agent-chain.yaml"),
		);
		expect(error.message).toContain("orchestrator");
		expect(error.message).toContain("bad-orch.md");
		expect(error.message).toContain("invalid YAML frontmatter");
		expect(error.stepIndex).toBeUndefined();
	});

	it("errors when an agent path is a directory or has malformed frontmatter", () => {
		mkdirSync(join(bundledDir, "dir-agent.md"), { recursive: true });
		let error = captureError(() => parseYaml("steps:\n  - agent: dir-agent\n    prompt: hi\n"));
		expect(error.message).toContain("is not a file");
		expect(error.message).toContain(join(bundledDir, "dir-agent.md"));

		writeFixture("project/bad-agent.md", "---\nname: [bad\n---\nBody\n");
		error = captureError(() => parseYaml("steps:\n  - agent: ./bad-agent.md\n    prompt: hi\n", "project/agent-chain.yaml"));
		expect(error.message).toContain("step[0]");
		expect(error.message).toContain("bad-agent.md");
		expect(error.message).toContain("invalid YAML frontmatter");
	});

	it("dedupes agents in first-seen order and caches parsed agents", () => {
		const warnAgentPath = writeFixture("project/warn-agent.md", "---\nname: warn-agent\nextra: ignore-me\n---\nWarn body.\n");
		const parsed = parseYaml(
			`
orchestrator: planner
steps:
  - agent: builder
    prompt: one
  - agent: planner
    prompt: two
  - agent: ./warn-agent.md
    prompt: three
  - agent: ./warn-agent.md
    prompt: four
  - agent: reviewer
    prompt: five
`,
			"project/agent-chain.yaml",
		);

		expect(parsed.agents.map((agent) => agent.name)).toEqual(["planner", "builder", "warn-agent", "reviewer"]);
		expect(parsed.chain.steps[1].agentDef).toBe(parsed.chain.orchestratorAgent);
		expect(parsed.chain.steps[2].agentDef).toBe(parsed.chain.steps[3].agentDef);
		expect(parsed.chain.steps[2].agentDef.sourcePath).toBe(warnAgentPath);
		expect(parsed.warnings).toHaveLength(1);
		expect(parsed.warnings[0]).toContain(warnAgentPath);
		expect(parsed.warnings[0]).toContain('unsupported frontmatter key "extra"');
	});

	it("resolves a relative bundledDir to absolute sourcePaths and dedupes agents", () => {
		const relativeBundledDir = relative(process.cwd(), bundledDir);
		const parsed = parseChainYaml(
			"steps:\n  - agent: planner\n    prompt: one\n  - agent: planner\n    prompt: two\n",
			join(root, "agent-chain.yaml"),
			{ bundledDir: relativeBundledDir },
		);
		expect(parsed.agents).toHaveLength(1);
		expect(parsed.agents[0].sourcePath).toBe(join(bundledDir, "planner.md"));
		expect(parsed.chain.steps[0].agentDef).toBe(parsed.chain.steps[1].agentDef);
	});
});

describe("loadChainConfig discovery", () => {
	function setupDiscovery() {
		const project = join(root, "project");
		mkdirSync(project, { recursive: true });
		const bundledYaml = writeFixture(
			"bundled/agent-chain.yaml",
			"name: bundled\nsteps:\n  - agent: planner\n    prompt: bundled\n",
		);
		return { project, bundledYaml };
	}

	function writeProjectConfig(project: string, configDirName: string, name: string): string {
		const configPath = join(project, configDirName, "agents", "agent-chain.yaml");
		mkdirSync(dirname(configPath), { recursive: true });
		writeFileSync(configPath, `name: ${name}\nsteps:\n  - agent: planner\n    prompt: ${name}\n`, "utf8");
		return configPath;
	}

	it("uses a flag path relative to cwd over trusted project and bundled configs", () => {
		const { project } = setupDiscovery();
		writeProjectConfig(project, ".pi", "project");
		const flagPath = writeFixture("project/flag-chain.yaml", "name: flagged\nsteps:\n  - agent: planner\n    prompt: flag\n");

		const result = loadChainConfig({
			cwd: project,
			flagValue: "flag-chain.yaml",
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("flagged");
		expect(result.sourcePath).toBe(flagPath);
		expect(result.source).toBe("flag");
		expect(result.chain.sourcePath).toBe(flagPath);
		expect(result.warnings).toEqual([]);
	});

	it("respects an absolute flag path", () => {
		const { project } = setupDiscovery();
		const flagPath = writeFixture("outside/abs-flag.yaml", "name: abs-flagged\nsteps:\n  - agent: planner\n    prompt: flag\n");
		const result = loadChainConfig({
			cwd: project,
			flagValue: flagPath,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("abs-flagged");
		expect(result.sourcePath).toBe(flagPath);
		expect(result.source).toBe("flag");
		expect(result.warnings).toEqual([]);
	});

	it("throws when the flag path is missing instead of falling back", () => {
		const { project } = setupDiscovery();
		writeProjectConfig(project, ".pi", "project");
		const expectedPath = resolve(project, "missing-chain.yaml");
		const error = captureError(() =>
			loadChainConfig({
				cwd: project,
				flagValue: "missing-chain.yaml",
				bundledDir,
				configDirName: ".pi",
				agentDir,
				isProjectTrusted: true,
			}),
		);
		expect(error.message).toContain(expectedPath);
		expect(error.message).toContain("not found");
	});

	it("throws on flag parse errors instead of falling back", () => {
		const { project } = setupDiscovery();
		writeProjectConfig(project, ".pi", "project");
		const flagPath = writeFixture("project/bad-flag.yaml", "bogus: true\nsteps:\n  - agent: planner\n    prompt: flag\n");
		const error = captureError(() =>
			loadChainConfig({
				cwd: project,
				flagValue: "bad-flag.yaml",
				bundledDir,
				configDirName: ".pi",
				agentDir,
				isProjectTrusted: true,
			}),
		);
		expect(error.message).toContain(flagPath);
		expect(error.message).toContain('unknown root key "bogus"');
	});

	it("uses the trusted project file when present", () => {
		const { project } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("project");
		expect(result.sourcePath).toBe(projectPath);
		expect(result.source).toBe("project");
		expect(result.chain.sourcePath).toBe(projectPath);
		expect(result.warnings).toEqual([]);
	});

	it("falls back to bundled when trusted project file is absent", () => {
		const { project, bundledYaml } = setupDiscovery();
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("bundled");
		expect(result.sourcePath).toBe(bundledYaml);
		expect(result.source).toBe("bundled");
		expect(result.warnings).toEqual([]);
	});

	it("returns a warning and ignores an untrusted project file, using bundled", () => {
		const { project, bundledYaml } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("bundled");
		expect(result.chain.steps[0].prompt).toBe("bundled");
		expect(result.sourcePath).toBe(bundledYaml);
		expect(result.source).toBe("bundled");
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain(projectPath);
		expect(result.warnings[0]).toContain("not trusted");
	});

	it("returns no warnings when an untrusted project has no config file", () => {
		const { project, bundledYaml } = setupDiscovery();
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("bundled");
		expect(result.sourcePath).toBe(bundledYaml);
		expect(result.warnings).toEqual([]);
	});

	it("throws when the bundled config is missing", () => {
		const { project } = setupDiscovery();
		rmSync(join(bundledDir, "agent-chain.yaml"), { force: true });
		const expectedPath = join(bundledDir, "agent-chain.yaml");
		const error = captureError(() =>
			loadChainConfig({
				cwd: project,
				bundledDir,
				configDirName: ".pi",
				agentDir,
				isProjectTrusted: true,
			}),
		);
		expect(error.message).toContain(expectedPath);
		expect(error.message).toContain("not found");
	});

	it("honors the configDirName parameter", () => {
		const { project } = setupDiscovery();
		writeProjectConfig(project, ".pi", "wrong-dir");
		const customPath = writeProjectConfig(project, "custom-config", "custom-dir");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: "custom-config",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("custom-dir");
		expect(result.sourcePath).toBe(customPath);
		expect(result.source).toBe("project");
		expect(result.warnings).toEqual([]);
	});

	it("throws on parse errors in the selected project file rather than falling back", () => {
		const { project } = setupDiscovery();
		const projectPath = writeFixture(
			"project/.pi/agents/agent-chain.yaml",
			"name: project\nbogus: true\nsteps:\n  - agent: planner\n    prompt: project\n",
		);
		const error = captureError(() =>
			loadChainConfig({
				cwd: project,
				bundledDir,
				configDirName: ".pi",
				agentDir,
				isProjectTrusted: true,
			}),
		);
		expect(error.message).toContain(projectPath);
		expect(error.message).toContain('unknown root key "bogus"');
	});

	it("honors a flag even when the project is untrusted and has invalid config", () => {
		const { project } = setupDiscovery();
		writeFixture("project/.pi/agents/agent-chain.yaml", "not-valid: [yaml\n");
		const flagPath = writeFixture("project/flag-chain.yaml", "name: flag-wins\nsteps:\n  - agent: planner\n    prompt: flag\n");
		const result = loadChainConfig({
			cwd: project,
			flagValue: "flag-chain.yaml",
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("flag-wins");
		expect(result.sourcePath).toBe(flagPath);
		expect(result.source).toBe("flag");
		expect(result.warnings).toEqual([]);
	});

	it("combines discovery warnings with agent parse warnings", () => {
		const { project } = setupDiscovery();
		writeProjectConfig(project, ".pi", "project");
		writeFixture("bundled/warn-agent.md", "---\nname: warn-agent\nextra: x\n---\nBody\n");
		writeFixture("bundled/agent-chain.yaml", "name: bundled\nsteps:\n  - agent: warn-agent\n    prompt: hi\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.warnings).toHaveLength(2);
		expect(result.warnings[0]).toContain("not trusted");
		expect(result.warnings[1]).toContain("warn-agent.md");
	});

	it("uses global config when no flag and no trusted project config exist", () => {
		const { project } = setupDiscovery();
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("global");
		expect(result.sourcePath).toBe(globalPath);
		expect(result.source).toBe("global");
		expect(result.chain.sourcePath).toBe(globalPath);
		expect(result.warnings).toEqual([]);
	});

	it("prefers trusted project config over global config", () => {
		const { project } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("project");
		expect(result.sourcePath).toBe(projectPath);
		expect(result.warnings).toEqual([]);
	});

	it("prefers flag config over global config", () => {
		const { project } = setupDiscovery();
		writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		const flagPath = writeFixture("project/flag-chain.yaml", "name: flagged\nsteps:\n  - agent: planner\n    prompt: flag\n");
		const result = loadChainConfig({
			cwd: project,
			flagValue: "flag-chain.yaml",
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.name).toBe("flagged");
		expect(result.sourcePath).toBe(flagPath);
		expect(result.warnings).toEqual([]);
	});

	it("prefers global config over bundled when cwd has no project config", () => {
		const { project } = setupDiscovery();
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("global");
		expect(result.sourcePath).toBe(globalPath);
		expect(result.warnings).toEqual([]);
	});

	it("warns for an untrusted project file and falls back to global config", () => {
		const { project } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("global");
		expect(result.sourcePath).toBe(globalPath);
		expect(result.source).toBe("global");
		expect(result.chain.sourcePath).toBe(globalPath);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain(projectPath);
		expect(result.warnings[0]).toContain("not trusted");
		expect(result.warnings[0]).toContain("global");
		expect(result.warnings[0]).toContain(globalPath);
	});

	it("warns for an untrusted project file and falls back to bundled when no global config exists", () => {
		const { project, bundledYaml } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.chain.name).toBe("bundled");
		expect(result.sourcePath).toBe(bundledYaml);
		expect(result.source).toBe("bundled");
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain(projectPath);
		expect(result.warnings[0]).toContain("not trusted");
		expect(result.warnings[0]).toContain("bundled");
	});

	it("throws on parse errors in the selected global file rather than falling back", () => {
		const { project } = setupDiscovery();
		const globalPath = writeGlobalConfig("name: global\nbogus: true\nsteps:\n  - agent: planner\n    prompt: global\n");
		const error = captureError(() =>
			loadChainConfig({
				cwd: project,
				bundledDir,
				configDirName: ".pi",
				agentDir,
				isProjectTrusted: true,
			}),
		);
		expect(error.message).toContain(globalPath);
		expect(error.message).toContain('unknown root key "bogus"');
		expect(error.yamlPath).toBe(globalPath);
	});

	it("resolves global relative agent paths against the global YAML directory", () => {
		const { project } = setupDiscovery();
		const agentPath = join(agentDir, "extensions", "agents", "custom.md");
		mkdirSync(dirname(agentPath), { recursive: true });
		writeFileSync(agentPath, "---\nname: custom-agent\n---\nCustom global body.\n", "utf8");
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: ./agents/custom.md\n    prompt: hi\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		const agentDef = result.chain.steps[0].agentDef;
		expect(agentDef.name).toBe("custom-agent");
		expect(agentDef.body).toBe("Custom global body.");
		expect(agentDef.sourcePath).toBe(agentPath);
		expect(result.chain.sourcePath).toBe(globalPath);
	});

	it("keeps bare agent names resolving to bundled agents from global config", () => {
		const { project } = setupDiscovery();
		writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: hi\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.steps[0].agentDef.sourcePath).toBe(join(bundledDir, "planner.md"));
	});

	it("resolves global relative extensions and prompt-templates against the global YAML directory", () => {
		const { project } = setupDiscovery();
		const globalDir = join(agentDir, "extensions");
		const extDir = join(globalDir, "exts");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(join(extDir, "ext.ts"), "// ext\n", "utf8");
		const promptDir = join(globalDir, "prompts");
		mkdirSync(promptDir, { recursive: true });
		writeFileSync(join(promptDir, "a.md"), "a\n", "utf8");
		writeGlobalConfig(
			"name: global\nextensions: [./exts/ext.ts]\nsteps:\n  - agent: planner\n    prompt: hi\n    prompt-templates: [./prompts/a.md]\n",
		);
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
		});
		expect(result.chain.extensions).toEqual([join(extDir, "ext.ts")]);
		expect(result.chain.steps[0].promptTemplates).toEqual([join(promptDir, "a.md")]);
	});
});
