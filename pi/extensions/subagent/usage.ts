import type { Usage } from "@earendil-works/pi-ai";

export function emptyUsage(): Usage {
	return {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function addUsage(total: Usage, usage?: Usage): void {
	if (!usage) return;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
		total[key] += usage[key] ?? 0;
	}
	for (const key of ["reasoning", "cacheWrite1h"] as const) {
		if (usage[key] !== undefined) total[key] = (total[key] ?? 0) + usage[key];
	}
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		total.cost[key] += usage.cost?.[key] ?? 0;
	}
}

export function formatUsage(usage?: Usage): string {
	if (!usage) return "Tokens: pending";
	const parts = [`${usage.input.toLocaleString("en-US")} input`, `${usage.output.toLocaleString("en-US")} output`];
	if (usage.cacheRead) parts.push(`${usage.cacheRead.toLocaleString("en-US")} cache read`);
	if (usage.cacheWrite) parts.push(`${usage.cacheWrite.toLocaleString("en-US")} cache write`);
	return `Tokens: ${usage.totalTokens.toLocaleString("en-US")} total · ${parts.join(" · ")}`;
}
