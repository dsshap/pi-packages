/**
 * pi-concise
 * ──────────
 * Minimal extension that appends a concise, KISS-oriented system prompt
 * to every agent turn via the `before_agent_start` event.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ── Prompt ───────────────────────────────────────────────────────────────

export const SYSTEM_PROMPT =
	"Be concise in your response, avoid using jargon where possible. Verify all findings before responding, avoid making assumptions. Adhere to KISS principles with minimal code indirection. Single happy paths are preferred over code that has lots of optionality. When asked a question, answer it, avoid immediately doing work. When there is too much ambiguity ask clarifying questions, avoid over-clarifying. ";

// ── Pure helper (exported for tests) ─────────────────────────────────────

/** Append the concise prompt to a base system prompt (or stand alone when empty). */
export function appendSystemPrompt(base: string | undefined | null): string {
	const trimmed = (base ?? "").trim();
	return trimmed ? `${trimmed}\n\n---\n\n${SYSTEM_PROMPT}` : SYSTEM_PROMPT;
}

// ── Extension entry ──────────────────────────────────────────────────────

export default function piConcise(pi: ExtensionAPI): void {
	pi.on("before_agent_start", async (event, _ctx) => {
		return { systemPrompt: appendSystemPrompt(event.systemPrompt) };
	});
}
