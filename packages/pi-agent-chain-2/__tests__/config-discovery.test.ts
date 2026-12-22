import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverChainConfig, loadChainConfig } from "../src/chain-config.js";
import {
	captureError,
	createSandbox,
	setupDiscoveryFixture,
	writeBundledAgent as writeBundledAgentAt,
	writeFixture as writeFixtureAt,
	writeGlobalConfig as writeGlobalConfigAt,
	writeProjectConfig,
} from "./helpers.js";

const sandbox = createSandbox("pi-chain-config-");
let root: string;
let bundledDir: string;
let agentDir: string;

function setupDiscovery() {
	return setupDiscoveryFixture(root);
}

function writeFixture(relativePath: string, content: string): string {
	return writeFixtureAt(root, relativePath, content);
}

function writeGlobalConfig(yamlBody: string): string {
	return writeGlobalConfigAt(agentDir, yamlBody);
}

beforeEach(() => {
	sandbox.setup();
	root = sandbox.root;
	bundledDir = join(root, "bundled");
	agentDir = sandbox.agentDir;
	writeBundledAgentAt(bundledDir, "planner", "Planner body.", "Plans the work");
	writeBundledAgentAt(bundledDir, "builder", "Builder body.", "Builds the work");
	writeBundledAgentAt(bundledDir, "reviewer", "Reviewer body.", "Reviews the work");
});

afterEach(() => {
	sandbox.cleanup();
});

describe("loadChainConfig discovery", () => {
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
		expect(result.warnings).toEqual([
			`Ignoring project chain config "${projectPath}" because the project is not trusted; using bundled config instead.`,
		]);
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
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const warnAgentPath = writeFixture("bundled/warn-agent.md", "---\nname: warn-agent\nextra: x\n---\nBody\n");
		writeFixture("bundled/agent-chain.yaml", "name: bundled\nsteps:\n  - agent: warn-agent\n    prompt: hi\n");
		const result = loadChainConfig({
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: false,
		});
		expect(result.warnings).toEqual([
			`Ignoring project chain config "${projectPath}" because the project is not trusted; using bundled config instead.`,
			`Agent file "${warnAgentPath}": ignoring unsupported frontmatter key "extra"`,
		]);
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
		expect(result.warnings).toEqual([
			`Ignoring project chain config "${projectPath}" because the project is not trusted; using global config "${globalPath}" instead.`,
		]);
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
		expect(result.warnings).toEqual([
			`Ignoring project chain config "${projectPath}" because the project is not trusted; using bundled config instead.`,
		]);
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

describe("discoverChainConfig", () => {
	type DiscoveryOptions = Parameters<typeof discoverChainConfig>[0];

	function baseOptions(project: string, overrides: Partial<DiscoveryOptions> = {}): DiscoveryOptions {
		return {
			cwd: project,
			bundledDir,
			configDirName: ".pi",
			agentDir,
			isProjectTrusted: true,
			...overrides,
		};
	}

	it("resolves relative, absolute, and blank flags", () => {
		const { project } = setupDiscovery();
		writeProjectConfig(project, ".pi", "project");

		expect(discoverChainConfig(baseOptions(project, { flagValue: "  chains/custom.yaml  ", isProjectTrusted: false }))).toEqual({
			sourcePath: resolve(project, "chains/custom.yaml"),
			source: "flag",
			warnings: [],
		});

		const absoluteFlag = "  /absolutely/not/normalized/../flag.yaml  ";
		expect(discoverChainConfig(baseOptions(project, { flagValue: absoluteFlag }))).toEqual({
			sourcePath: "/absolutely/not/normalized/../flag.yaml",
			source: "flag",
			warnings: [],
		});

		for (const flagValue of ["", "   "]) {
			const result = discoverChainConfig(baseOptions(project, { flagValue }));
			expect(result.source).toBe("project");
			expect(result.sourcePath).toBe(join(project, ".pi", "agents", "agent-chain.yaml"));
			expect(result.warnings).toEqual([]);
		}
	});

	it("prefers a trusted project config over global config", () => {
		const { project } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		expect(discoverChainConfig(baseOptions(project))).toEqual({
			sourcePath: projectPath,
			source: "project",
			warnings: [],
		});
	});

	it("prefers global config over bundled when no trusted project config exists", () => {
		const { project } = setupDiscovery();
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		expect(discoverChainConfig(baseOptions(project, { isProjectTrusted: false }))).toEqual({
			sourcePath: globalPath,
			source: "global",
			warnings: [],
		});
	});

	it("warns with the exact global fallback message for an untrusted project config", () => {
		const { project } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: planner\n    prompt: global\n");
		expect(discoverChainConfig(baseOptions(project, { isProjectTrusted: false }))).toEqual({
			sourcePath: globalPath,
			source: "global",
			warnings: [
				`Ignoring project chain config "${projectPath}" because the project is not trusted; using global config "${globalPath}" instead.`,
			],
		});
	});

	it("warns with the exact bundled fallback message for an untrusted project config", () => {
		const { project, bundledYaml } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		expect(discoverChainConfig(baseOptions(project, { isProjectTrusted: false }))).toEqual({
			sourcePath: bundledYaml,
			source: "bundled",
			warnings: [
				`Ignoring project chain config "${projectPath}" because the project is not trusted; using bundled config instead.`,
			],
		});
	});

	it("returns bundled without warnings when no project config exists and does not check bundled existence", () => {
		const { project } = setupDiscovery();
		rmSync(join(bundledDir, "agent-chain.yaml"), { force: true });
		expect(discoverChainConfig(baseOptions(project, { isProjectTrusted: false }))).toEqual({
			sourcePath: join(bundledDir, "agent-chain.yaml"),
			source: "bundled",
			warnings: [],
		});
	});

	it("merges discovery warnings before parse warnings in loadChainConfig", () => {
		const { project } = setupDiscovery();
		const projectPath = writeProjectConfig(project, ".pi", "project");
		const globalPath = writeGlobalConfig("name: global\nsteps:\n  - agent: warn-agent\n    prompt: hi\n");
		const warnAgentPath = writeFixture("bundled/warn-agent.md", "---\nname: warn-agent\nextra: x\n---\nBody\n");
		const result = loadChainConfig(baseOptions(project, { isProjectTrusted: false }));
		expect(result.sourcePath).toBe(globalPath);
		expect(result.source).toBe("global");
		expect(result.warnings).toEqual([
			`Ignoring project chain config "${projectPath}" because the project is not trusted; using global config "${globalPath}" instead.`,
			`Agent file "${warnAgentPath}": ignoring unsupported frontmatter key "extra"`,
		]);
	});
});
