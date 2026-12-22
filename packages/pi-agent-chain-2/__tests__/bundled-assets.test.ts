import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChainConfig, parseAgentFile, parseChainYaml } from "../src/chain-config.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGENTS_DIR = join(PACKAGE_ROOT, "agents");
const EXPECTED_AGENTS = ["planner", "builder", "code-reviewer", "plan-reviewer", "scout", "documenter", "red-team", "bowser"];

let tempDir: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "pi-chain-bundled-"));
});

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

describe("bundled agents", () => {
	it("contains exactly the 8 expected agent markdown files", () => {
		const files = readdirSync(AGENTS_DIR)
			.filter((file) => file.endsWith(".md"))
			.sort();
		expect(files).toEqual(EXPECTED_AGENTS.map((name) => `${name}.md`).sort());
	});

	it.each(EXPECTED_AGENTS)("parses bundled agent %s cleanly", (name) => {
		const agentPath = join(AGENTS_DIR, `${name}.md`);
		const warnings: string[] = [];
		const agent = parseAgentFile(readFileSync(agentPath, "utf8"), agentPath, warnings);
		expect(warnings).toEqual([]);
		expect(agent.name).toBe(name);
		expect(agent.description.trim().length).toBeGreaterThan(0);
		expect(agent.body.trim().length).toBeGreaterThan(0);
		expect(agent.sourcePath).toBe(agentPath);
	});
});

describe("bundled default chain", () => {
	it("parses agents/agent-chain.yaml with expected default steps and defaults", () => {
		const yamlPath = join(AGENTS_DIR, "agent-chain.yaml");
		const parsed = parseChainYaml(readFileSync(yamlPath, "utf8"), yamlPath, { bundledDir: AGENTS_DIR });
		expect(parsed.warnings).toEqual([]);

		const { chain } = parsed;
		expect(chain.name).toBe("plan-build-review");
		expect(chain.description.trim().length).toBeGreaterThan(0);
		expect(chain.extensions).toEqual([]);
		expect(chain.orchestrator).toBeUndefined();
		expect(chain.orchestratorAgent).toBeUndefined();
		expect(chain.steps).toHaveLength(3);

		const expected = [
			{
				name: "planner",
				tools: "read,grep,find,ls",
				prompt: "Plan the implementation for: $INPUT",
			},
			{
				name: "builder",
				tools: "read,write,edit,bash,grep,find,ls",
				prompt: "Implement the following plan:\n\n$INPUT",
			},
			{
				name: "code-reviewer",
				tools: "read,bash,grep,find,ls",
				prompt: "Review this implementation for bugs, style, and correctness:\n\n$INPUT",
			},
		];

		chain.steps.forEach((step, index) => {
			const exp = expected[index];
			expect(step.agent).toBe(exp.name);
			expect(step.agentDef.name).toBe(exp.name);
			expect(step.tools).toBe(exp.tools);
			expect(step.prompt).toBe(exp.prompt);
			expect(step.systemPrompt).toBe("append");
			expect(step.extensions).toEqual([]);
			expect(step.promptTemplates).toEqual([]);
			expect(step.flags).toEqual([]);
			expect(step.model).toBeUndefined();
			expect(step.reasoning).toBeUndefined();
			expect(step.excludeTools).toBeUndefined();
			expect(step.noBuiltinTools).toBeUndefined();
			expect(step.agentDef.sourcePath).toBe(join(AGENTS_DIR, `${exp.name}.md`));
			expect(step.agentDef.body.trim().length).toBeGreaterThan(0);
		});
	});

	it("resolves all 8 bundled agents from a synthetic chain", () => {
		const lines = ["name: all-agents", "steps:"];
		for (const name of EXPECTED_AGENTS) {
			lines.push(`  - agent: ${name}`, `    prompt: "Run ${name}"`);
		}
		const yamlPath = join(AGENTS_DIR, "synthetic.yaml");
		const parsed = parseChainYaml(`${lines.join("\n")}\n`, yamlPath, { bundledDir: AGENTS_DIR });
		expect(parsed.warnings).toEqual([]);
		expect(parsed.chain.steps).toHaveLength(8);
		parsed.chain.steps.forEach((step, index) => {
			const name = EXPECTED_AGENTS[index];
			expect(step.agentDef.name).toBe(name);
			expect(step.agentDef.sourcePath).toBe(join(AGENTS_DIR, `${name}.md`));
			expect(step.agentDef.body.trim().length).toBeGreaterThan(0);
		});
	});

	it("falls back to the bundled default for trusted and untrusted empty cwds", () => {
		const bundledPath = join(AGENTS_DIR, "agent-chain.yaml");
		for (const isProjectTrusted of [true, false]) {
			const result = loadChainConfig({
				cwd: tempDir,
				bundledDir: AGENTS_DIR,
				configDirName: CONFIG_DIR_NAME,
				agentDir: join(tempDir, "agent"),
				isProjectTrusted,
			});
			expect(result.sourcePath).toBe(bundledPath);
			expect(result.source).toBe("bundled");
			expect(result.chain.name).toBe("plan-build-review");
			expect(result.chain.steps).toHaveLength(3);
			expect(result.warnings).toEqual([]);
		}
	});
});

describe("example config", () => {
	it("parses example.agent-chain.yaml with all supported settings", () => {
		const examplePath = join(PACKAGE_ROOT, "example.agent-chain.yaml");
		const raw = readFileSync(examplePath, "utf8");
		const parsed = parseChainYaml(raw, examplePath, { bundledDir: AGENTS_DIR });
		expect(parsed.warnings).toEqual([]);

		const { chain } = parsed;
		expect(chain.name).toBe("example-plan-build-review");
		expect(chain.description.trim().length).toBeGreaterThan(0);
		expect(chain.orchestrator).toBe("planner");
		expect(chain.orchestratorAgent?.sourcePath).toBe(join(AGENTS_DIR, "planner.md"));
		expect(chain.extensions).toEqual(["npm:@langchain/langsmith-pi-extension"]);
		expect(chain.steps).toHaveLength(3);

		const [planner, builder, reviewer] = chain.steps;
		expect(planner.agentDef.name).toBe("planner");
		expect(planner.systemPrompt).toBe("append");
		expect(planner.model).toBe("anthropic/claude-opus-4-7");
		expect(planner.reasoning).toBe("high");
		expect(planner.tools).toBe("read,grep,find,ls");
		expect(planner.excludeTools).toBe("bash,write");
		expect(planner.noBuiltinTools).toBe(false);
		expect(planner.extensions).toEqual(["npm:@langchain/langsmith-pi-extension", "npm:@example/step-extension"]);
		expect(planner.promptTemplates).toEqual(["npm:@example/pi-prompts"]);
		expect(planner.flags).toEqual(["--tag", "example", "--note", "quoted value"]);

		expect(builder.agentDef.name).toBe("builder");
		expect(builder.systemPrompt).toBe("replace");
		expect(builder.model).toBeUndefined();
		expect(builder.reasoning).toBe("max");
		expect(builder.tools).toBe("read,write,edit,bash,grep,find,ls");
		expect(builder.excludeTools).toBeUndefined();
		expect(builder.noBuiltinTools).toBe(true);
		expect(builder.flags).toEqual(["--tag", "example", "--note", "quoted value"]);

		expect(reviewer.agentDef.name).toBe("code-reviewer");
		expect(reviewer.reasoning).toBe("max");
		expect(reviewer.tools).toBe("read,bash,grep,find,ls");

		for (const key of [
			"name",
			"description",
			"orchestrator",
			"extensions",
			"steps",
			"agent",
			"prompt",
			"system-prompt",
			"model",
			"reasoning",
			"tools",
			"exclude-tools",
			"no-builtin-tools",
			"prompt-templates",
			"flags",
		]) {
			expect(raw).toContain(key);
		}
	});
});
