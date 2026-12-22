import type { Theme } from "@earendil-works/pi-coding-agent";

export const MODEL_OUTPUT_MAX_CHARS = 8000;

export function displayAgentName(name: string): string {
	return name
		.split(/[-_]+/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}

export function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s";
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) return `${seconds}s`;
	return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
}

export function formatTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return `${n}`;
}

export function formatTokenPair(used: number, limit: number): string {
	const u = formatTokens(used);
	const l = limit > 0 ? formatTokens(limit) : "?";
	return `${u}/${l}`;
}

export function ctrlOHint(theme: Theme, description: string): string {
	return `${theme.fg("dim", "ctrl+o")} ${theme.fg("muted", description)}`;
}

export function truncateModelOutput(text: string): string {
	const notice = "\n\n... [truncated]";
	if (text.length <= MODEL_OUTPUT_MAX_CHARS) return text;
	return text.slice(0, MODEL_OUTPUT_MAX_CHARS - notice.length) + notice;
}
