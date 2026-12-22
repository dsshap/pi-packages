import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import piConcise, { appendSystemPrompt, SYSTEM_PROMPT } from "../extensions/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const extEntry = resolve(pkgRoot, "extensions", "index.ts");
const pkgJson = resolve(pkgRoot, "package.json");

// ── Package layout ───────────────────────────────────────────────────────

describe("@dsshap/pi-concise package layout", () => {
	it("has the extension entry point", () => {
		expect(existsSync(extEntry)).toBe(true);
	});

	it("declares the entry in package.json's pi.extensions with the correct name", () => {
		const pkg = JSON.parse(readFileSync(pkgJson, "utf8")) as {
			name?: string;
			pi?: { extensions?: string[] };
		};
		expect(pkg.name).toBe("@dsshap/pi-concise");
		expect(pkg.pi?.extensions).toEqual(["./extensions/index.ts"]);
	});
});

// ── Pure helper ──────────────────────────────────────────────────────────

describe("appendSystemPrompt", () => {
	it("returns the prompt alone when base is empty", () => {
		expect(appendSystemPrompt("")).toBe(SYSTEM_PROMPT);
		expect(appendSystemPrompt(undefined)).toBe(SYSTEM_PROMPT);
		expect(appendSystemPrompt(null)).toBe(SYSTEM_PROMPT);
	});

	it("appends to a base prompt with a separator", () => {
		expect(appendSystemPrompt("You are helpful.")).toBe(`You are helpful.\n\n---\n\n${SYSTEM_PROMPT}`);
	});

	it("covers the expected guidance (concise, KISS, happy path, questions)", () => {
		expect(SYSTEM_PROMPT).toMatch(/concise/i);
		expect(SYSTEM_PROMPT).toMatch(/KISS/);
		expect(SYSTEM_PROMPT).toMatch(/happy path/i);
		expect(SYSTEM_PROMPT).toMatch(/clarifying questions/i);
	});
});

// ── Extension registration ───────────────────────────────────────────────

describe("piConcise extension registration", () => {
	it("registers a before_agent_start handler that appends the prompt", async () => {
		const on = vi.fn();
		const mockPi = { on } as unknown as Parameters<typeof piConcise>[0];
		piConcise(mockPi);
		expect(on).toHaveBeenCalledTimes(1);
		expect(on.mock.calls[0][0]).toBe("before_agent_start");

		const handler = on.mock.calls[0][1] as (event: { systemPrompt?: string }) => Promise<{ systemPrompt: string }>;
		await expect(handler({ systemPrompt: "Base." })).resolves.toEqual({
			systemPrompt: `Base.\n\n---\n\n${SYSTEM_PROMPT}`,
		});
		await expect(handler({})).resolves.toEqual({ systemPrompt: SYSTEM_PROMPT });
	});
});
