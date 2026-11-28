import { isFailedChildResult } from "../child-runtime/policy.ts";
import type { ChildResult } from "../child-runtime/spawn.ts";
import { ArchivedRun, loadRuns, type RunIdentity, type RunRecord, type Outcome, type ArchiveWarning } from "./archive.ts";
import { infobar } from "./stats.ts";
import { summarizeSession, type SessionSummary } from "./summary.ts";

export type AccountingUI = {
	setStatus: (key: string, text: string | undefined) => void;
	notify: (text: string, type?: "info" | "warning" | "error") => void;
};

/** One controller per extension/session lifetime. No factory timers, files, or provider calls. */
export class Accounting {
	readonly root: string;
	private sessionId = "";
	private ui?: AccountingUI;
	private records = new Map<string, RunRecord>();
	private active = new Map<string, ArchivedRun>();
	private generation = 0;
	private lastStatus?: string;

	constructor(root: string) { this.root = root; }

	async activate(sessionId: string, ui?: AccountingUI): Promise<void> {
		const generation = ++this.generation;
		this.sessionId = sessionId; this.ui = ui; this.lastStatus = undefined;
		this.records.clear();
		for (const [id, archive] of this.active) this.records.set(id, archive.data);
		this.paint();
		const loaded = await loadRuns(this.root, { activeIds: new Set(this.active.keys()) });
		if (generation !== this.generation) return;
		for (const run of loaded.runs) if (run.parentSessionId === sessionId && !this.records.has(run.runId)) this.records.set(run.runId, run);
		this.paint();
	}

	private paint(): void {
		const text = infobar([...this.records.values()].filter((r) => r.parentSessionId === this.sessionId));
		if (text !== this.lastStatus) {
			try { this.ui?.setStatus("delegate-usage", text || undefined); this.lastStatus = text; } catch { /* UI is an observer, not a job dependency */ }
		}
	}

	private warn = (message: string): void => {
		try {
			if (this.ui) this.ui.notify(message, "warning");
			else process.stderr.write(`${message}\n`);
		} catch { /* observer failure must not change child outcomes */ }
		this.paint();
	};

	create(identity: RunIdentity, task: string, prompt: string): ArchivedRun {
		const archive = new ArchivedRun(this.root, identity, task, prompt, this.warn);
		this.active.set(archive.data.runId, archive);
		this.records.set(archive.data.runId, archive.data);
		this.paint();
		return archive;
	}

	async run(archive: ArchivedRun, jobId: string, execute: (onEvent: (event: unknown) => void) => Promise<ChildResult>, signal?: AbortSignal): Promise<ChildResult> {
		try {
			let result: ChildResult;
			try {
				archive.start(jobId);
				this.paint();
				result = await execute((event) => { if (archive.observe(event)) this.paint(); });
			} catch (error) {
				const stopReason = signal?.aborted ? "aborted" : "error";
				result = { text: error instanceof Error ? error.message : String(error), exitCode: 1, stderrTail: "", stopReason };
			}
			await archive.finish({ status: isFailedChildResult(result) ? "failed" : "done", stopReason: result.stopReason, exitCode: result.exitCode, finalization: result.finalization, evidence: result.evidence });
			return { ...result, ...(archive.data.recordingError ? { recordingError: archive.data.recordingError } : {}) };
		} finally {
			this.active.delete(archive.data.runId);
			this.paint();
		}
	}

	/** Also called for queued cancellation and session shutdown, not just completion notifications. */
	terminal(runId: string | undefined, jobId: string, outcome: Outcome): string | undefined {
		if (!runId) return;
		const archive = this.active.get(runId);
		if (!archive) return this.records.get(runId)?.recordingError;
		archive.finishQueued(jobId, outcome);
		if (archive.data.finishedAt) this.active.delete(runId);
		this.paint();
		return archive.data.recordingError;
	}

	/** Frozen archive timing, including zero runtime for jobs cancelled before starting. */
	durationMs(runId: string | undefined): number | undefined {
		const run = runId ? this.records.get(runId) : undefined;
		return run?.finishedAt ? run.durationMs : undefined;
	}

	private async currentRuns(): Promise<{ runs: Map<string, RunRecord>; warnings: ArchiveWarning[] }> {
		const loaded = await loadRuns(this.root, { activeIds: new Set(this.active.keys()) });
		const runs = new Map(loaded.runs.map((run) => [run.runId, run]));
		for (const [id, archive] of this.active) runs.set(id, archive.data);
		// Memory retains recording-error outcomes even when disk writes failed,
		// and newer revisions of runs that finished while the archive was being read.
		for (const [id, run] of this.records) if (run.recordingError || run.revision > (runs.get(id)?.revision ?? -1)) runs.set(id, run);
		return { runs, warnings: loaded.warnings };
	}

	/** `jobIds` is read after the scan, with the active set, so jobs queued meanwhile keep their scheduler ID. */
	async summary(sessionId: string, jobIds?: () => ReadonlyMap<string, string>): Promise<SessionSummary> {
		const { runs, warnings } = await this.currentRuns();
		// Unattributable archive errors may hide this session's runs too.
		const unreadable = warnings.filter(w => !w.parentSessionId || w.parentSessionId === sessionId).length;
		return summarizeSession([...runs.values()], sessionId, { active: new Set(this.active.keys()), jobIds: jobIds?.(), warnings: unreadable });
	}

	close(): void {
		++this.generation;
		try { this.ui?.setStatus("delegate-usage", undefined); } catch { /* UI may already be gone */ }
		this.ui = undefined; this.lastStatus = undefined;
		this.records.clear(); this.active.clear();
	}
}
