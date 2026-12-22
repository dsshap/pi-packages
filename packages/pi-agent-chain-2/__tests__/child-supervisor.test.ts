import type { ChildProcess } from "node:child_process";
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { superviseChild } from "../src/child-supervisor.js";
import { FakeChild } from "./helpers.js";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("superviseChild", () => {
	it("resolves natural exit and detaches listeners", async () => {
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		expect(supervisor.waitForExit()).toBe(exitPromise);
		child.emit("close", 0);
		await expect(exitPromise).resolves.toEqual({ cause: "normal", exitCode: 0 });
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
		supervisor.dispose();
	});

	it("maps child error events to spawn_error", async () => {
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		child.emit("error", new Error("boom"));
		await expect(exitPromise).resolves.toEqual({ cause: "spawn_error", exitCode: 1, message: "boom" });
	});

	it("terminates with SIGTERM then SIGKILL after grace and is idempotent", async () => {
		vi.useFakeTimers();
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		supervisor.terminate("user");
		supervisor.terminate("shutdown");
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
		vi.advanceTimersByTime(99);
		expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
		vi.advanceTimersByTime(1);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		expect(child.kill).toHaveBeenCalledTimes(2);
		child.emit("close", null);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "user", exitCode: 1 });
	});

	it("terminates when the abort signal fires", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 50,
			signal: controller.signal,
		});
		controller.abort();
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
		vi.advanceTimersByTime(50);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		child.emit("close", 0);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "user", exitCode: 0 });
	});

	it("terminates immediately when the signal is already aborted", () => {
		const controller = new AbortController();
		controller.abort();
		const child = new FakeChild();
		superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 50,
			signal: controller.signal,
		});
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
	});

	it("dispose is idempotent and cancels pending SIGKILL and listeners", () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
			signal: controller.signal,
		});
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
		supervisor.terminate("shutdown");
		supervisor.dispose();
		supervisor.dispose();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		vi.advanceTimersByTime(1000);
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
	});

	it("resolves explicit shutdown cause after SIGTERM/SIGKILL and detaches listeners", async () => {
		vi.useFakeTimers();
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		supervisor.terminate("shutdown");
		expect(child.kill).toHaveBeenCalledWith("SIGTERM");
		vi.advanceTimersByTime(100);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		child.emit("close", 42);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "shutdown", exitCode: 42 });
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
	});

	it("removes the abort listener after finalize", async () => {
		const controller = new AbortController();
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
			signal: controller.signal,
		});
		const exitPromise = supervisor.waitForExit();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
		child.emit("close", 0);
		await expect(exitPromise).resolves.toEqual({ cause: "normal", exitCode: 0 });
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		controller.abort();
		expect(child.kill).not.toHaveBeenCalled();
	});

	it("cleans up listeners and ignores later events after spawn error", async () => {
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		child.emit("error", new Error("boom"));
		await expect(exitPromise).resolves.toEqual({ cause: "spawn_error", exitCode: 1, message: "boom" });
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
		child.emit("close", 0);
		await expect(supervisor.waitForExit()).resolves.toEqual({ cause: "spawn_error", exitCode: 1, message: "boom" });
		expect(() => child.emit("error", new Error("second error"))).toThrow("second error");
		expect(child.kill).not.toHaveBeenCalled();
	});

	it("ignores terminate after natural exit", async () => {
		const child = new FakeChild();
		const supervisor = superviseChild(child as unknown as ChildProcess, {
			gracePeriodMs: 100,
		});
		const exitPromise = supervisor.waitForExit();
		child.emit("close", 0);
		await exitPromise;
		supervisor.terminate("user");
		expect(child.kill).not.toHaveBeenCalled();
	});
});
