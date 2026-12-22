import type { ChildProcess } from "node:child_process";

export const GRACE_PERIOD_MS = 2000;

export type ChildExitCause = "user" | "shutdown" | "normal" | "spawn_error";

export interface ChildExitReason {
	cause: ChildExitCause;
	exitCode: number;
	message?: string;
}

export interface ChildSupervisor {
	waitForExit(): Promise<ChildExitReason>;
	terminate(cause: "user" | "shutdown"): void;
	dispose(): void;
}

export function superviseChild(
	proc: ChildProcess,
	opts: { gracePeriodMs: number; signal?: AbortSignal | undefined },
): ChildSupervisor {
	let triggeredCause: ChildExitCause | null = null;
	let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
	let resolved = false;
	const detachers: Array<() => void> = [];

	let resolveExit!: (reason: ChildExitReason) => void;
	const exitPromise = new Promise<ChildExitReason>((resolvePromise) => {
		resolveExit = resolvePromise;
	});

	const runDetachers = () => {
		while (detachers.length > 0) {
			const detach = detachers.pop();
			try {
				detach?.();
			} catch {
				// Best-effort cleanup.
			}
		}
	};

	const terminate = (cause: "user" | "shutdown"): void => {
		if (resolved || triggeredCause !== null) return;
		triggeredCause = cause;
		try {
			proc.kill("SIGTERM");
		} catch {
			// Child may already be gone.
		}
		sigkillTimer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Child may already be gone.
			}
		}, opts.gracePeriodMs);
	};

	const finalize = (reason: ChildExitReason): void => {
		if (resolved) return;
		resolved = true;
		if (sigkillTimer !== undefined) {
			clearTimeout(sigkillTimer);
			sigkillTimer = undefined;
		}
		runDetachers();
		resolveExit(reason);
	};

	const onClose = (code: number | null) => {
		finalize({ cause: triggeredCause ?? "normal", exitCode: code ?? 1 });
	};
	const onError = (err: Error) => {
		finalize({ cause: "spawn_error", exitCode: 1, message: err.message });
	};

	proc.on("close", onClose);
	proc.on("error", onError);
	detachers.push(() => proc.off("close", onClose));
	detachers.push(() => proc.off("error", onError));

	if (opts.signal) {
		const signal = opts.signal;
		if (signal.aborted) {
			terminate("user");
		} else {
			const onAbort = () => terminate("user");
			signal.addEventListener("abort", onAbort, { once: true });
			detachers.push(() => signal.removeEventListener("abort", onAbort));
		}
	}

	return {
		waitForExit: () => exitPromise,
		terminate,
		dispose: () => {
			if (sigkillTimer !== undefined) {
				clearTimeout(sigkillTimer);
				sigkillTimer = undefined;
			}
			runDetachers();
		},
	};
}
