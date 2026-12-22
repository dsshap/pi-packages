import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { applyStepEvent, createStepEventState, extractAssistantText, selectStepOutput } from "../src/step-events.js";

function makeEvent(type: string, extra: Record<string, unknown> = {}): JsonAgentSessionEvent {
	return { type, ...extra } as unknown as JsonAgentSessionEvent;
}

function messageStart(role = "assistant"): JsonAgentSessionEvent {
	return makeEvent("message_start", { message: { role } });
}

function messageUpdate(assistantMessageEvent: Record<string, unknown>): JsonAgentSessionEvent {
	return makeEvent("message_update", { message: { role: "assistant" }, assistantMessageEvent });
}

function messageEnd(message: Record<string, unknown>): JsonAgentSessionEvent {
	return makeEvent("message_end", { message });
}

function assistantMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		...overrides,
	};
}

describe("extractAssistantText", () => {
	it("joins text blocks and ignores malformed or non-text content", () => {
		expect(
			extractAssistantText({
				content: [
					{ type: "text", text: "one" },
					{ type: "image", text: "ignored" },
					{ type: "text", text: 42 },
					null,
					"string",
					{ type: "text", text: "two" },
				],
			}),
		).toBe("one\ntwo");
		expect(extractAssistantText({ content: "not-array" })).toBe("");
		expect(extractAssistantText({ content: [] })).toBe("");
		expect(extractAssistantText(null)).toBe("");
		expect(extractAssistantText(undefined)).toBe("");
		expect(extractAssistantText("text")).toBe("");
	});
});

describe("streamed and authoritative output", () => {
	it("append deltas, replaces on text_end, clears on assistant message_start, and falls back to streamed output", () => {
		const state = createStepEventState();
		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: "Hello" }));
		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: "" }));
		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: " 世界" }));
		expect(state.streamedChunks).toEqual(["Hello", " 世界"]);
		expect(selectStepOutput(state)).toBe("Hello 世界");

		applyStepEvent(state, messageUpdate({ type: "text_end", content: "Replaced" }));
		expect(state.streamedChunks).toEqual(["Replaced"]);
		expect(selectStepOutput(state)).toBe("Replaced");

		applyStepEvent(state, messageUpdate({ type: "text_end", content: "" }));
		expect(state.streamedChunks).toEqual([]);
		expect(selectStepOutput(state)).toBe("");

		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: "next" }));
		applyStepEvent(state, messageStart("user"));
		expect(state.streamedChunks).toEqual(["next"]);
		applyStepEvent(state, messageStart("assistant"));
		expect(state.streamedChunks).toEqual([]);
	});

	it("uses authoritative text when present and retains it when a later message has empty text", () => {
		const state = createStepEventState();
		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: "streamed" }));
		const ended = applyStepEvent(state, messageEnd(assistantMessage({ content: [{ type: "text", text: "authoritative" }] })));
		expect(ended).toEqual({ assistantMessageEnded: true, modelChanged: false });
		expect(selectStepOutput(state)).toBe("authoritative");

		applyStepEvent(state, messageEnd(assistantMessage({ content: [] })));
		expect(selectStepOutput(state)).toBe("authoritative");

		applyStepEvent(state, messageEnd(assistantMessage({ content: [{ type: "text", text: "" }] })));
		expect(selectStepOutput(state)).toBe("authoritative");

		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: "new stream" }));
		applyStepEvent(state, messageEnd(assistantMessage({ content: [{ type: "text", text: 123 }] })));
		expect(selectStepOutput(state)).toBe("authoritative");
	});
});

describe("assistant message_end state transitions", () => {
	it("aggregates usage across assistants while overwriting context tokens from the latest message", () => {
		const state = createStepEventState();
		applyStepEvent(
			state,
			messageEnd(
				assistantMessage({
					usage: {
						input: 10,
						output: 20,
						cacheRead: 5,
						cacheWrite: 3,
						totalTokens: 38,
						cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5 },
					},
				}),
			),
		);
		expect(state.hasUsage).toBe(true);
		expect(state.contextTokens).toBe(18);
		expect(state.usage).toMatchObject({
			input: 10,
			output: 20,
			cacheRead: 5,
			cacheWrite: 3,
			totalTokens: 38,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5 },
		});

		applyStepEvent(
			state,
			messageEnd(
				assistantMessage({
					usage: {
						input: 7,
						output: 8,
						cacheRead: 1,
						cacheWrite: 4,
						totalTokens: 15,
						cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 },
					},
				}),
			),
		);
		expect(state.contextTokens).toBe(12);
		expect(state.usage).toMatchObject({
			input: 17,
			output: 28,
			cacheRead: 6,
			cacheWrite: 7,
			totalTokens: 53,
			cost: { input: 1.5, output: 2.25, cacheRead: 3.125, cacheWrite: 4.0625, total: 5.9375 },
		});
	});

	it("handles missing, null, and empty usage without marking hasUsage for non-objects", () => {
		const state = createStepEventState();
		applyStepEvent(state, messageEnd(assistantMessage()));
		expect(state.hasUsage).toBe(false);
		expect(state.contextTokens).toBe(0);
		expect(state.usage).toMatchObject({ input: 0, output: 0, totalTokens: 0 });

		applyStepEvent(state, messageEnd(assistantMessage({ usage: null })));
		expect(state.hasUsage).toBe(false);

		applyStepEvent(state, messageEnd(assistantMessage({ usage: "bad" })));
		expect(state.hasUsage).toBe(false);

		applyStepEvent(state, messageEnd(assistantMessage({ usage: {} })));
		expect(state.hasUsage).toBe(true);
		expect(state.contextTokens).toBe(0);
		expect(state.usage).toMatchObject({ input: 0, output: 0, totalTokens: 0 });
	});

	it("tracks latest provider, model, stop reason, and error message with nonempty replacement rules", () => {
		const state = createStepEventState();
		applyStepEvent(
			state,
			messageEnd(
				assistantMessage({
					provider: "anthropic",
					model: "claude-first",
					stopReason: "stop",
					errorMessage: "first error",
				}),
			),
		);
		expect(state.provider).toBe("anthropic");
		expect(state.model).toBe("claude-first");
		expect(state.stopReason).toBe("stop");
		expect(state.errorMessage).toBe("first error");

		applyStepEvent(
			state,
			messageEnd(
				assistantMessage({
					provider: "",
					model: "",
					stopReason: "error",
					errorMessage: "latest error",
				}),
			),
		);
		expect(state.provider).toBe("anthropic");
		expect(state.model).toBe("claude-first");
		expect(state.stopReason).toBe("error");
		expect(state.errorMessage).toBe("latest error");

		applyStepEvent(state, messageEnd(assistantMessage({ provider: "openai", model: "gpt-latest" })));
		expect(state.provider).toBe("openai");
		expect(state.model).toBe("gpt-latest");
		expect(state.stopReason).toBe("error");
		expect(state.errorMessage).toBe("latest error");
	});

	it("falls back to latest provider/model only when no resolved model was initialized", () => {
		const state = createStepEventState();
		const first = applyStepEvent(state, messageEnd(assistantMessage({ provider: "anthropic", model: "claude-1" })));
		expect(first).toEqual({ assistantMessageEnded: true, modelChanged: true });
		expect(state.effectiveModel).toBe("anthropic/claude-1");

		const second = applyStepEvent(state, messageEnd(assistantMessage({ provider: "openai", model: "gpt-2" })));
		expect(second).toEqual({ assistantMessageEnded: true, modelChanged: false });
		expect(state.provider).toBe("openai");
		expect(state.model).toBe("gpt-2");
		expect(state.effectiveModel).toBe("anthropic/claude-1");
	});

	it("does not overwrite an initialized resolved model", () => {
		const state = createStepEventState("anthropic/claude-test");
		const result = applyStepEvent(
			state,
			messageEnd(assistantMessage({ provider: "openai", model: "gpt-4", content: [{ type: "text", text: "done" }] })),
		);
		expect(result).toEqual({ assistantMessageEnded: true, modelChanged: false });
		expect(state.effectiveModel).toBe("anthropic/claude-test");
		expect(state.provider).toBe("openai");
		expect(state.model).toBe("gpt-4");
	});

	it("does not set a fallback model until both provider and model have been observed", () => {
		const state = createStepEventState();
		const providerOnly = applyStepEvent(state, messageEnd(assistantMessage({ provider: "anthropic" })));
		expect(providerOnly.modelChanged).toBe(false);
		expect(state.effectiveModel).toBeUndefined();

		const modelWithAccumulatedProvider = applyStepEvent(state, messageEnd(assistantMessage({ model: "claude-1" })));
		expect(modelWithAccumulatedProvider.modelChanged).toBe(true);
		expect(state.effectiveModel).toBe("anthropic/claude-1");

		const fresh = createStepEventState();
		const modelOnly = applyStepEvent(fresh, messageEnd(assistantMessage({ model: "claude-1" })));
		expect(modelOnly.modelChanged).toBe(false);
		expect(fresh.effectiveModel).toBeUndefined();

		const both = applyStepEvent(fresh, messageEnd(assistantMessage({ provider: "openai", model: "gpt-4" })));
		expect(both.modelChanged).toBe(true);
		expect(fresh.effectiveModel).toBe("openai/gpt-4");
	});

	it("ignores non-assistant events and non-assistant message_end", () => {
		const state = createStepEventState();
		applyStepEvent(state, messageUpdate({ type: "text_delta", delta: "keep" }));
		const ended = applyStepEvent(
			state,
			messageEnd({
				role: "user",
				content: [{ type: "text", text: "user text" }],
				usage: { input: 5, output: 5, totalTokens: 10 },
				provider: "anthropic",
				model: "claude-test",
				stopReason: "error",
			}),
		);
		expect(ended).toEqual({ assistantMessageEnded: false, modelChanged: false });
		expect(state.lastAssistantText).toBe("");
		expect(state.hasUsage).toBe(false);
		expect(state.provider).toBeUndefined();
		expect(state.model).toBeUndefined();
		expect(state.stopReason).toBeUndefined();
		expect(selectStepOutput(state)).toBe("keep");
	});

	it("keeps malformed message_end content from erasing earlier authoritative text", () => {
		const state = createStepEventState();
		applyStepEvent(state, messageEnd(assistantMessage({ content: [{ type: "text", text: "good" }] })));
		applyStepEvent(state, messageEnd(assistantMessage({ content: "not an array" })));
		expect(selectStepOutput(state)).toBe("good");
	});
});
