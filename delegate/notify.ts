import { existsSync } from "node:fs";
import { truncateOutput } from "../child-runtime/policy.ts";
import { aliasForModel, REUSE_HINT, type ThemeFg } from "./display.ts";
import { completionHookContent } from "./completion-hook.ts";
import { outcomeContent } from "./outcomes.ts";
import { isTerminal } from "./cards.ts";
import type { JobSnapshot } from "./jobs.ts";

export const NOTIFY_HOLD_MS = 200;
export const NOTIFY_PREVIEW_MAX = 400;
export const NOTIFY_CUSTOM_TYPE = "delegate-notify";
/** An idle parent is woken this often while a child runs, and this often once it was asked to wrap up. */
export const CHECK_IN_MS = 300_000;
export const WRAP_CHECK_IN_MS = 60_000;

export type NotifyDetails = {
	jobId: string;
	kind: string;
	model: string;
	status: string;
	failed: boolean;
	preview: string;
	/** Archive run of the job: job IDs restart with each extension load. */
	runId?: string;
};

export type NotifyPayload = {
	customType: typeof NOTIFY_CUSTOM_TYPE;
	content: string;
	display: boolean;
	details: NotifyDetails;
};

/**
 * `wake` resumes an idle parent; `turn` joins a busy parent's run once its current tool calls finish;
 * `silent` joins the context at the next user prompt without waking the parent;
 * `start` joins a run that is starting.
 */
export type NotifyMode = "wake" | "turn" | "silent" | "start";
export type NotifySend = (payload: NotifyPayload, mode: NotifyMode) => void;

export type NotifyTimers = {
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (id: unknown) => void;
};

function clipNotifyPreview(raw: string, max = NOTIFY_PREVIEW_MAX): string {
	const compact = raw.replace(/\s+/g, " ").trim() || "(no output)";
	if (compact.length <= max) return compact;
	return `${compact.slice(0, Math.max(1, max - 1))}…`;
}

export function notifyPreview(
	snap: Pick<JobSnapshot, "answer" | "stderrTail" | "stopReason">,
	max = NOTIFY_PREVIEW_MAX,
): string {
	return clipNotifyPreview(snap.answer || snap.stderrTail || snap.stopReason || "(no output)", max);
}

function seconds(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m${total % 60 ? ` ${total % 60}s` : ""}`;
}

/** Model-facing state of a job: progress while it is active, the answer once terminal. */
export function statusText(snap: JobSnapshot, now = Date.now()): string {
	if (snap.status === "queued") {
		const wait = snap.reason === "resource" ? `Waiting for shared resource${snap.resource ? ` ${snap.resource.key}` : ""}.`
			: snap.reason === "gpu" ? "Waiting for gpu." : snap.reason === "slot" ? "Waiting for slot." : "Waiting.";
		return `delegate ${snap.id} queued · ${snap.kind}\n${wait}`;
	}
	if (snap.status === "running") {
		const elapsed = snap.startedAt === undefined ? "" : ` ${seconds(now - snap.startedAt)}`;
		const lines = [`delegate ${snap.id} running${elapsed} · ${snap.kind} · quiet ${seconds(snap.quietForMs ?? 0)}`];
		if (snap.cancellationRequested) lines.push("Kill requested; waiting for child cleanup.");
		if (snap.resource) lines.push(`resource: ${snap.resource.key} · shared capacity ${snap.resource.capacity} · ${snap.resource.state}`);
		if (snap.resourceError) lines.push(snap.resourceError);
		if (snap.finalization?.phase === "requested") lines.push("finalization requested; enforcement not yet acknowledged");
		else if (snap.finalization?.phase === "draining") lines.push(`finalization enforced; ${snap.finalization.activeTools ?? "unknown"} current tools draining`);
		else if (snap.finalization?.phase === "answering") lines.push("finalization enforced; waiting for the final answer");
		else if (snap.wrapped) lines.push("Wrap-up requested (current tool may finish first).");
		const headroom = snap.finalization?.headroom;
		if (headroom) {
			lines.push(`context policy: ${headroom.phase}${headroom.inputBytes === undefined ? "" : `; ${headroom.inputBytes}/${headroom.inputLimitBytes} payload bytes`}`);
			if (headroom.clippedToolResults) lines.push(`tool results shortened in request: ${headroom.clippedToolResults}; native evidence retained`);
		}
		for (const item of snap.activity.slice(-3)) lines.push(`${item.mark} ${item.name}${item.args ? ` ${item.args}` : ""}`);
		if (snap.current) lines.push(`current: ${snap.current.name}${snap.current.args ? ` ${snap.current.args}` : ""}`);
		return lines.join("\n");
	}
	const answer = snap.answer || snap.stderrTail || snap.stopReason || "(no output)";
	return snap.resourceError ? `${snap.resourceError}\n\n${answer}` : answer;
}

export function pendingText(snap: JobSnapshot, now = Date.now()): string {
	return `${statusText(snap, now)}\nResults cannot arrive mid-response. If no independent work remains, end your turn now with a brief status. The result resumes you automatically.`;
}

function notifyDetails(snap: JobSnapshot, status: string): NotifyDetails {
	return { jobId: snap.id, kind: snap.kind, model: snap.model, status, failed: snap.failed, preview: notifyPreview(snap), ...(snap.archive?.runId ? { runId: snap.archive.runId } : {}) };
}

/** Start of every marker the child runtime leaves where it cut an answer (policy.ts, answers.ts), itself possibly clipped. */
const TRUNCATION_MARKER = /\[(?:Responses )?truncated/;

/** The complete result. The child runtime caps answers too; custom runners may not. */
export function buildNotifyPayload(snap: JobSnapshot, maxBytes?: number): NotifyPayload {
	const status = snap.failed && snap.stopReason && snap.status === "failed" ? `failed (${snap.stopReason})` : snap.status;
	const answer = maxBytes === undefined ? statusText(snap) : truncateOutput(statusText(snap), maxBytes);
	// Eligibility comes from the tools accepted with the job, not the current role; unlisted or wildcard names may edit.
	const mayEdit = snap.capabilities?.writeTools.length || snap.capabilities?.omittedTools || snap.capabilities?.tools.some(name => name.includes("*"));
	const lines = [
		`delegate ${snap.id} ${status} · ${snap.kind} → ${aliasForModel(snap.model)}`,
		"Worker state only; task correctness was not assessed by delegate.",
		"",
		answer,
		...(TRUNCATION_MARKER.test(answer) && snap.archive ? ["", `Full session: ${snap.archive.sessionFile}`] : []),
		...(snap.failed || snap.outcome?.limitations.length ? outcomeContent(snap.outcome).map(block => `\n${block.text}`) : []),
		// The parent never parses issues, but must learn that some were logged and where; outside the answer's byte budget.
		...(snap.archive?.issues && existsSync(snap.archive.issues) ? ["", `Logged issues (one JSON object per line): ${snap.archive.issues}`] : []),
		...completionHookContent(snap.completionHook).map(block => `\n${block.text}`),
		...(snap.status === "done" && !snap.failed && mayEdit ? ["", REUSE_HINT] : []),
	];
	return { customType: NOTIFY_CUSTOM_TYPE, content: lines.join("\n"), display: snap.failed, details: notifyDetails(snap, status) };
}

export function buildCheckInPayload(snap: JobSnapshot, now = Date.now()): NotifyPayload {
	return {
		customType: NOTIFY_CUSTOM_TYPE,
		content: `${pendingText(snap, now)}\nUse delegate_stop only to wrap up or cancel.`,
		display: false,
		details: notifyDetails(snap, snap.status),
	};
}

export function paintNotify(theme: ThemeFg, details: NotifyDetails, expanded = false): string {
	const icon = details.failed ? "✗" : "✓";
	const color = details.failed ? "error" : "success";
	let line = `${theme.fg(color, icon)} ${theme.bold("delegate")} ${theme.fg("dim", `worker ${details.status} · task unverified`)}`;
	line += `  ${theme.fg("accent", details.jobId)}`;
	if (details.kind) line += `  ${theme.fg("dim", details.kind)}`;
	if (expanded) {
		line += `\n  ${theme.fg("dim", details.preview)}`;
	} else {
		const one = details.preview.split(" ").slice(0, 12).join(" ");
		line += `\n  ${theme.fg("dim", `⎿  ${one}`)}`;
	}
	return line;
}

/** Wakes the parent: once with each finished background job's result, and periodically while one keeps running. */
export class NotifyGate {
	private readonly consumed = new Set<string>();
	private readonly sent = new Set<string>();
	private readonly timers = new Map<string, { timer: unknown; snap: JobSnapshot }>();
	private readonly checkIns = new Map<string, { timer: unknown; wrapped: boolean }>();
	private readonly silent = new Set<string>();
	private readonly maxOutputBytes?: number;
	private readonly holdMs: number;
	private readonly checkInMs: number;
	private readonly wrapCheckInMs: number;
	private readonly send: NotifySend;
	private readonly isLive: () => boolean;
	private readonly isBusy: () => boolean;
	private readonly canJoinTurn: () => boolean;
	private readonly current: (id: string) => JobSnapshot | undefined;
	private readonly timersApi: NotifyTimers;

	constructor(input: {
		send: NotifySend;
		isLive: () => boolean;
		isBusy?: () => boolean;
		/** A busy parent is mid-run and can take a result after its current tool calls; omit to wait until idle. */
		canJoinTurn?: () => boolean;
		/** Latest snapshot for a check-in; omit to disable check-ins. */
		current?: (id: string) => JobSnapshot | undefined;
		maxOutputBytes?: number;
		holdMs?: number;
		checkInMs?: number;
		wrapCheckInMs?: number;
		timers?: NotifyTimers;
	}) {
		this.send = input.send;
		this.isLive = input.isLive;
		this.isBusy = input.isBusy ?? (() => false);
		this.canJoinTurn = input.canJoinTurn ?? (() => false);
		this.current = input.current ?? (() => undefined);
		this.maxOutputBytes = input.maxOutputBytes;
		this.holdMs = input.holdMs ?? NOTIFY_HOLD_MS;
		this.checkInMs = input.checkInMs ?? CHECK_IN_MS;
		this.wrapCheckInMs = input.wrapCheckInMs ?? WRAP_CHECK_IN_MS;
		this.timersApi = input.timers ?? {
			setTimeout: (fn, ms) => setTimeout(fn, ms),
			clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
		};
	}

	/** Call on every job change. Completion hooks finish after the job, so the result waits for them. */
	observe(snap: JobSnapshot): void {
		if (!snap.background || this.consumed.has(snap.id)) return;
		if (!isTerminal(snap)) {
			// Check-ins report child runtime: a queued job has none yet.
			if (snap.status !== "running" || this.silent.has(snap.id) || !this.isLive()) return;
			const armed = this.checkIns.get(snap.id);
			// A wrap-up request restarts the clock at the shorter interval.
			if (!armed || (snap.wrapped === true && !armed.wrapped)) this.armCheckIn(snap.id, snap.wrapped === true);
			return;
		}
		this.clearCheckIn(snap.id);
		if (snap.completionHook?.status === "running" || this.sent.has(snap.id) || !this.isLive()) return;
		this.arm(snap);
	}

	/** The caller delivers this job's outcome itself. */
	consume(id: string): void {
		this.consumed.add(id);
		this.clearTimer(id);
		this.clearCheckIn(id);
	}

	/** The parent run was interrupted: report this job without waking the parent or checking in. */
	silence(id: string): void {
		if (this.consumed.has(id) || this.sent.has(id)) return;
		this.silent.add(id);
		this.clearCheckIn(id);
	}

	/** The parent was interrupted while this job was outstanding: its result must not wake the parent. */
	isSilenced(id: string): boolean {
		return this.silent.has(id);
	}

	/** Sends every finished result still held, now; `start` hands them all to a starting run. */
	flushHeld(mode?: "start"): void {
		for (const [id, held] of [...this.timers]) {
			this.clearTimer(id);
			this.flush(held.snap, mode);
		}
	}

	/** True while a finished job's result still waits for delivery. */
	hasPending(): boolean {
		return this.timers.size > 0;
	}

	shutdown(): void {
		for (const id of [...this.timers.keys()]) this.clearTimer(id);
		for (const id of [...this.checkIns.keys()]) this.clearCheckIn(id);
	}

	private flush(snap: JobSnapshot, start?: "start"): void {
		if (this.consumed.has(snap.id) || this.sent.has(snap.id)) return;
		if (!this.isLive()) return;
		let mode: NotifyMode = start ?? (this.silent.has(snap.id) ? "silent" : "wake");
		if (!start && this.busy()) {
			// A run under way, including one the user started after an interrupt, takes it at its next turn.
			// Otherwise wait: a next-turn message sent while a run starts would miss that run.
			if (!this.joinsTurn()) {
				this.arm(snap);
				return;
			}
			mode = "turn";
		}
		this.sent.add(snap.id);
		this.deliver(buildNotifyPayload(snap, this.maxOutputBytes), mode);
	}

	private checkIn(id: string, wrapped: boolean): void {
		this.checkIns.delete(id);
		const snap = this.current(id);
		if (!snap || isTerminal(snap) || this.consumed.has(id) || !this.isLive()) return;
		// A busy parent is not interrupted: look again once it may be idle.
		if (this.busy()) {
			this.checkIns.set(id, { wrapped, timer: this.timersApi.setTimeout(() => this.checkIn(id, wrapped), this.holdMs) });
			return;
		}
		this.armCheckIn(id, snap.wrapped === true);
		this.deliver(buildCheckInPayload(snap), "wake");
	}

	private deliver(payload: NotifyPayload, mode: NotifyMode): void {
		try {
			this.send(payload, mode);
		} catch {
			/* stale session or sendMessage failure must not break the scheduler */
		}
	}

	private armCheckIn(id: string, wrapped: boolean): void {
		this.clearCheckIn(id);
		const ms = wrapped ? this.wrapCheckInMs : this.checkInMs;
		this.checkIns.set(id, { wrapped, timer: this.timersApi.setTimeout(() => this.checkIn(id, wrapped), ms) });
	}

	private clearCheckIn(id: string): void {
		const armed = this.checkIns.get(id);
		if (!armed) return;
		this.checkIns.delete(id);
		this.timersApi.clearTimeout(armed.timer);
	}

	private arm(snap: JobSnapshot): void {
		this.clearTimer(snap.id);
		this.timers.set(snap.id, {
			snap,
			timer: this.timersApi.setTimeout(() => {
				this.timers.delete(snap.id);
				this.flush(snap);
			}, this.holdMs),
		});
	}

	private busy(): boolean {
		try {
			return this.isBusy();
		} catch {
			return false;
		}
	}

	private joinsTurn(): boolean {
		try {
			return this.canJoinTurn();
		} catch {
			return false;
		}
	}

	private clearTimer(id: string): void {
		const held = this.timers.get(id);
		if (held === undefined) return;
		this.timers.delete(id);
		this.timersApi.clearTimeout(held.timer);
	}
}
