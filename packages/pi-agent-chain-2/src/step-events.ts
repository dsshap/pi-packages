import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { addUsage, contextTokensFromUsage, createEmptyUsage, type StepUsage } from "./run-state.js";

export interface StepEventState {
	streamedChunks: string[];
	lastAssistantText: string;
	provider?: string;
	model?: string;
	effectiveModel?: string;
	stopReason?: string;
	errorMessage?: string;
	usage: StepUsage;
	hasUsage: boolean;
	contextTokens: number;
}

export interface StepEventApplyResult {
	assistantMessageEnded: boolean;
	modelChanged: boolean;
}

export function createStepEventState(resolvedModel?: string): StepEventState {
	return {
		streamedChunks: [],
		lastAssistantText: "",
		provider: undefined,
		model: undefined,
		effectiveModel: resolvedModel,
		stopReason: undefined,
		errorMessage: undefined,
		usage: createEmptyUsage(),
		hasUsage: false,
		contextTokens: 0,
	};
}

export function extractAssistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

export function selectStepOutput(state: StepEventState): string {
	return state.lastAssistantText || state.streamedChunks.join("");
}

export function applyStepEvent(state: StepEventState, event: JsonAgentSessionEvent): StepEventApplyResult {
	let assistantMessageEnded = false;
	let modelChanged = false;
	switch (event.type) {
		case "message_start": {
			const message = event.message as { role?: string };
			if (message.role === "assistant") {
				state.streamedChunks.length = 0;
			}
			break;
		}
		case "message_update": {
			const assistantEvent = event.assistantMessageEvent;
			if (assistantEvent.type === "text_delta") {
				const delta = assistantEvent.delta ?? "";
				if (delta) state.streamedChunks.push(delta);
			} else if (assistantEvent.type === "text_end") {
				const content = assistantEvent.content ?? "";
				state.streamedChunks.length = 0;
				if (content) state.streamedChunks.push(content);
			}
			break;
		}
		case "message_end": {
			const message = event.message as {
				role?: string;
				content?: unknown;
				usage?: unknown;
				provider?: unknown;
				model?: unknown;
				stopReason?: unknown;
				errorMessage?: unknown;
			};
			if (message.role === "assistant") {
				assistantMessageEnded = true;
				const messageText = extractAssistantText(message);
				if (messageText) state.lastAssistantText = messageText;
				state.contextTokens = contextTokensFromUsage(message.usage);
				if (message.usage && typeof message.usage === "object") {
					addUsage(state.usage, message.usage);
					state.hasUsage = true;
				}
				if (typeof message.provider === "string" && message.provider.length > 0) {
					state.provider = message.provider;
				}
				if (typeof message.model === "string" && message.model.length > 0) {
					state.model = message.model;
				}
				if (state.effectiveModel === undefined && state.provider && state.model) {
					state.effectiveModel = `${state.provider}/${state.model}`;
					modelChanged = true;
				}
				if (typeof message.stopReason === "string") state.stopReason = message.stopReason;
				if (typeof message.errorMessage === "string") state.errorMessage = message.errorMessage;
			}
			break;
		}
	}
	return { assistantMessageEnded, modelChanged };
}
