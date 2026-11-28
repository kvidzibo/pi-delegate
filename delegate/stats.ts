import { totalTokens } from "./usage.ts";
import type { RunRecord } from "./archive.ts";
import { validSnapshot, validEstimate } from "./calibration.ts";
import { isLocalModel } from "./tg.ts";

export const displayText = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}
export function latestRuns(runs: RunRecord[]): RunRecord[] {
	const latest = new Map<string, RunRecord>();
	for (const run of runs) if (run.revision >= (latest.get(run.runId)?.revision ?? -1)) latest.set(run.runId, run);
	return [...latest.values()];
}
export function savingsTotals(runs: RunRecord[]): { usd: number; priced: number } {
	let usd = 0, priced = 0;
	for (const run of latestRuns(runs)) {
		if (run.status !== "done" || !(run.usage.local.total > 0 || isLocalModel(run.requestedModel))) continue;
		const estimate = run.usage.estimate;
		if (run.finalization !== undefined || run.usage.incomplete || run.recordingError || !validSnapshot(run.savings)
			|| !validEstimate(estimate) || estimate.requests < 1 || estimate.unpriced) continue;
		usd += estimate.usd; priced++;
	}
	return { usd, priced };
}
export const formatUsd = (usd: number): string => usd > 0 && usd < 0.001 ? "<$0.001" : `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
export function infobar(runs: RunRecord[]): string {
	const savings = savingsTotals(runs);
	let localTokens = 0, total = 0;
	for (const run of latestRuns(runs)) { localTokens += run.usage.local.total; total += totalTokens(run.usage); }
	if (total === 0) return "";
	const saved = savings.priced && savings.usd > 0 ? `|~${formatUsd(savings.usd)}` : "";
	const localShare = localTokens / total * 100;
	const local = localTokens > 0 ? `|${localShare < 1 ? "<1" : Math.round(localShare)}%` : "";
	return `⑂ ${formatTokens(total)}${local}${saved}`;
}
