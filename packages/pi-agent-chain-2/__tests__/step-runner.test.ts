import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createJsonLineParser } from "../src/step-runner.js";

function event(type: string, extra: Record<string, unknown> = {}): JsonAgentSessionEvent {
	return { type, ...extra } as unknown as JsonAgentSessionEvent;
}

describe("createJsonLineParser", () => {
	it("parses multiple events per chunk in order across split chunks with UTF-8", () => {
		const events: JsonAgentSessionEvent[] = [];
		const parser = createJsonLineParser((parsed) => events.push(parsed));
		const line1 = `${JSON.stringify(event("message_start", { message: { role: "assistant" } }))}\n`;
		const line2 = `${JSON.stringify(event("message_update", { assistantMessageEvent: { type: "text_delta", delta: "世界" } }))}\n`;
		const line3 = JSON.stringify(event("message_end", { message: { role: "assistant" } }));
		const payload = `${line1}${line2}${line3}`;

		parser.push(payload.slice(0, 5));
		parser.push(payload.slice(5, line1.length + 18));
		parser.push(payload.slice(line1.length + 18));
		expect(events).toEqual([
			event("message_start", { message: { role: "assistant" } }),
			event("message_update", { assistantMessageEvent: { type: "text_delta", delta: "世界" } }),
		]);
		parser.flush();
		expect(events).toEqual([
			event("message_start", { message: { role: "assistant" } }),
			event("message_update", { assistantMessageEvent: { type: "text_delta", delta: "世界" } }),
			event("message_end", { message: { role: "assistant" } }),
		]);
	});

	it("strips optional trailing CR, ignores blank and malformed lines, and preserves ordering", () => {
		const received: string[] = [];
		const parser = createJsonLineParser((parsed) => received.push((parsed as unknown as { id: string }).id));
		parser.push(
			[
				JSON.stringify({ id: "one" }),
				"   ",
				"\t\r",
				"not json",
				`${JSON.stringify({ id: "two" })}\r`,
				"{broken",
				JSON.stringify({ id: "three" }),
				"",
			].join("\n"),
		);
		expect(received).toEqual(["one", "two", "three"]);
	});

	it("processes an unterminated final line once on flush and tolerates repeated or empty flushes", () => {
		const received: string[] = [];
		const parser = createJsonLineParser((parsed) => received.push((parsed as unknown as { id: string }).id));
		expect(() => parser.flush()).not.toThrow();
		expect(received).toEqual([]);
		parser.push(JSON.stringify({ id: "tail" }));
		expect(received).toEqual([]);
		parser.flush();
		parser.flush();
		expect(received).toEqual(["tail"]);

		parser.push(`${JSON.stringify({ id: "next" })}\n`);
		expect(received).toEqual(["tail", "next"]);
	});

	it("ignores malformed trailing lines on flush without throwing", () => {
		const onEvent = vi.fn();
		const parser = createJsonLineParser(onEvent);
		parser.push("not json at all");
		expect(() => parser.flush()).not.toThrow();
		expect(onEvent).not.toHaveBeenCalled();
	});

	it("swallows callback exceptions and continues parsing later lines and chunks", () => {
		const received: string[] = [];
		const parser = createJsonLineParser((parsed) => {
			const id = (parsed as unknown as { id: string }).id;
			received.push(id);
			if (id === "boom") throw new Error("callback failure");
		});
		expect(() =>
			parser.push(`${JSON.stringify({ id: "before" })}\n${JSON.stringify({ id: "boom" })}\n${JSON.stringify({ id: "after" })}\n`),
		).not.toThrow();
		expect(received).toEqual(["before", "boom", "after"]);

		parser.push(JSON.stringify({ id: "boom" }));
		expect(() => parser.flush()).not.toThrow();
		expect(received).toEqual(["before", "boom", "after", "boom"]);
	});
});
