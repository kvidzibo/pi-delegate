import { homedir } from "node:os";
import { fingerprint, loadSavingsSnapshot } from "./calibration.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, keyHint, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { Container } from "@earendil-works/pi-tui";
import { assertNotNested, resolveChildCwd } from "../child-runtime/policy.ts";
import { copyFinalizationProgress } from "../child-runtime/guard-protocol.ts";
import { delegateConfigWarnings, loadDelegateConfig, resolveAgent, resolveCheckpointAgent, type AgentConfig, type Kind } from "./config.ts";
import { createCheckpointHooks, type CheckpointResult } from "./checkpoints.ts";
import {
	delegateTargetLine,
	knownKind,
} from "./display.ts";
import { JobScheduler, parseDelegateCall, parseStopCall, type JobSnapshot } from "./jobs.ts";
import { NOTIFY_CUSTOM_TYPE, NotifyGate, buildNotifyPayload, pendingText, statusText, type NotifyDetails, type NotifyMode, type NotifyPayload } from "./notify.ts";
import { runChild } from "./spawn.ts";
import { agentPrompt, enqueueDelegate, signedInSpeed } from "./service.ts";
import { Accounting } from "./accounting.ts";
import { registerDelegateCommand } from "./command.ts";
import { showJobs } from "./jobs-view.ts";
import { SUMMARY_ENTRY_TYPE, copySummary, summaryLines, summaryWarning } from "./summary.ts";
import { archiveRoot } from "./archive.ts";
import { isLocalModel } from "./tg.ts";
import { renderChildCall, renderChildResult, renderJobBoard, renderNotifyMessage, renderSummary, type RowState } from "./view.ts";
import { CARD_STATE_TYPE, JobCards, isTerminal, type CardDetails } from "./cards.ts";
import { JobBoard, plainBoardTheme, type BoardUi } from "./board.ts";
import { projectJobBoard } from "./panel.ts";
import { ModelCommand, ROLE_CHECK_TASK, ROLE_CHECK_TIMEOUT_MS, roleCheckAgent } from "./model-command.ts";
import { capabilityContent, copyCapabilities, describeCapabilities, hasWriteAccess, type CapabilityManifest } from "./capabilities.ts";
import { copyOutcome } from "./outcomes.ts";
import { respondToBusyQuery } from "./busy-guard.ts";
import { FileCapacityBroker } from "./capacity.ts";
import { activeSpeed, type Speed } from "../child-runtime/speed.ts";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));

// Validation happens before execute: admit empty placeholders at the schema boundary too.
const optionalArgument = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([
	schema, Type.Null(), Type.String({ pattern: "^\\s*$" }),
], { description: schema.description }));

function agentDir(): string {
	return typeof getAgentDir === "function" ? getAgentDir() : join(homedir(), ".pi", "agent");
}

function sessionBranch(ctx: { sessionManager?: { getBranch?: () => readonly unknown[] } } | undefined): readonly unknown[] | undefined {
	try {
		return ctx?.sessionManager?.getBranch?.();
	} catch {
		return undefined;
	}
}

/** True when this run's result message is in the session branch, so the parent's context holds it. */
function inBranch(branch: readonly unknown[], job: { jobId: string; runId?: string }): boolean {
	return branch.some(entry => {
		const message = entry as { type?: string; customType?: string; details?: Partial<NotifyDetails> };
		const details = message.details;
		return message.type === "custom_message" && message.customType === NOTIFY_CUSTOM_TYPE && details?.jobId === job.jobId
			&& details.runId === job.runId && details.status !== "running" && details.status !== "queued";
	});
}

function errorResult(message: string, requested?: CapabilityManifest) {
	const capabilities = copyCapabilities(requested);
	return {
		content: [{ type: "text" as const, text: message }, ...capabilityContent(capabilities)],
		details: { ok: false, ...(capabilities ? { capabilities } : {}) },
		isError: true,
	};
}

type ViewContext = {
	toolCallId: string;
	state: Record<string, unknown>;
	args?: Record<string, unknown>;
	isPartial: boolean;
	expanded: boolean;
	isError?: boolean;
	invalidate?: () => void;
};

function formatOutput(input: { text: string; failed: boolean; kind: Kind; model?: string; details: Record<string, unknown> }) {
	return {
		content: [
			{ type: "text" as const, text: `${delegateTargetLine(input.kind, input.model)}\n\n${input.text}` },
			...capabilityContent(input.details.capabilities),
		],
		details: { ok: !input.failed, ...input.details },
		isError: input.failed,
	};
}

function speedDetail(model: string, speed: Speed | undefined): { speed?: string } {
	const active = activeSpeed(model, speed);
	return active ? { speed: active } : {};
}

function detailsFromSnap(snap: JobSnapshot, extra: Record<string, unknown> = {}): Record<string, unknown> {
	const details: Record<string, unknown> = {
		kind: snap.kind,
		model: snap.model,
		...(snap.reasoning === undefined ? {} : { reasoning: snap.reasoning }),
		...(snap.speed === undefined ? {} : { speed: snap.speed }),
		jobId: snap.id,
		status: snap.status,
		activity: [...snap.activity],
		task: snap.task,
		...extra,
	};
	if (snap.archive) { details.runId = snap.archive.runId; details.sessionFile = snap.archive.sessionFile; }
	if (snap.capabilities) details.capabilities = copyCapabilities(snap.capabilities);
	if (snap.outcome) details.outcome = copyOutcome(snap.outcome);
	if (snap.recordingError) details.recordingError = snap.recordingError;
	if (snap.completionHook) details.completionHook = { ...snap.completionHook };
	if (snap.current) details.current = snap.current;
	if (snap.thinking) details.phase = "thinking";
	if (snap.tg) details.tg = snap.tg;
	if (snap.reason) details.reason = snap.reason;
	if (snap.exitCode !== undefined) details.exitCode = snap.exitCode;
	if (snap.stopReason) details.stopReason = snap.stopReason;
	if (snap.stderrTail) details.stderrTail = snap.stderrTail;
	if (snap.answer) details.answer = snap.answer;
	if (snap.cancellationRequested) details.cancellationRequested = true;
	if (snap.wrapped) details.wrapped = true;
	if (snap.finalization) details.finalization = copyFinalizationProgress(snap.finalization);
	if (snap.resource) details.resource = { ...snap.resource };
	if (snap.resourceError) details.resourceError = snap.resourceError;
	return details;
}

export default function delegate(pi: ExtensionAPI, childRunner: typeof runChild = runChild) {
	if (process.env.PI_DELEGATE_CHILD === "1") return;

	const configPaths = {
		shippedPath: join(EXTENSION_DIR, "config.json"),
		userPath:
			process.env.PI_DELEGATE_SKIP_USER_CONFIG === "1"
				? undefined
				: join(agentDir(), "delegate.json"),
	};
	const config = loadDelegateConfig(configPaths);
	const modelCommand = new ModelCommand(config, configPaths, () => registerDelegateTool(),
		(kind, agent, ctx, signal) => runAdvisor(ctx, { kind, model: agent.model, agent: roleCheckAgent(agent), task: ROLE_CHECK_TASK,
			origin: `role-check:${kind}:${Date.now()}`, timeoutMs: ROLE_CHECK_TIMEOUT_MS, signal }));
	const accounting = new Accounting(archiveRoot(agentDir()));
	const cards = new JobCards();
	const origins = new Map<string, string>();
	const uiDetails = (snap: JobSnapshot, extra: CardDetails = {}): CardDetails => detailsFromSnap(snap, {
		originToolCallId: snap.archive ? origins.get(snap.archive.runId) : undefined,
		callType: "spawn", ...extra,
		...((snap.status === "done" || snap.status === "failed") ? { durationMs: accounting.durationMs(snap.archive?.runId) } : {}),
	});
	const updateCard = (snap: JobSnapshot): void => {
		const origin = snap.archive ? origins.get(snap.archive.runId) : undefined;
		if (!origin) return;
		const previous = cards.get(origin);
		const wasTerminal = isTerminal(previous ?? {});
		const previousHook = (previous?.completionHook as { status?: string } | undefined)?.status;
		const terminal = snap.status === "done" || snap.status === "failed";
		const details = uiDetails(snap, { ok: !snap.failed, displayWarning: cards.get(origin)?.displayWarning,
			answer: terminal ? statusText(snap) : undefined });
		cards.update(origin, details);
		if (isTerminal(details) && (!wasTerminal || previousHook !== snap.completionHook?.status)) {
			try { pi.appendEntry(CARD_STATE_TYPE, details); }
			catch { cards.update(origin, { ...details, displayWarning: "Could not save delegate display state; the child archive is separate." }); }
		}
	};
	const board = new JobBoard(renderJobBoard, () => new Container(), (state) => renderJobBoard(state, 100, 10, plainBoardTheme, false, ""));
	let ui: BoardUi | undefined;
	let mode: string | undefined;
	let hasUI = false;
	let shuttingDown = false;
	let sessionCtx: { isIdle?: () => boolean } | undefined;
	let branchCtx: { sessionManager?: { getBranch?: () => readonly unknown[] } } | undefined;

	let boardTimer: ReturnType<typeof setInterval> | undefined;
	const paintBoard = (): void => {
		if (!ui?.setWidget) return;
		const state = shuttingDown ? undefined : projectJobBoard(scheduler.active(), { maxLocalConcurrent: config.maxLocalConcurrent }, mode === "tui" ? Date.now() : undefined);
		board.paint(ui, mode, state);
		if (state && mode === "tui" && !shuttingDown) {
			boardTimer ??= setInterval(paintBoard, 1000);
			boardTimer.unref();
		} else {
			clearInterval(boardTimer); boardTimer = undefined;
		}
	};

	// Without a UI nothing wakes an idle parent, so its run is held open and continued with each message instead.
	const outbox: NotifyPayload[] = [];
	// A busy parent takes results at its next completed turn boundary, after that turn's tool calls.
	const turnInbox: NotifyPayload[] = [];
	// From a run's start until delegate has seen it settle: an abort is handled before anything wakes the parent.
	let inRun = false, inTurns = false;
	const resultEntries = (payloads: NotifyPayload[]) => payloads.map(payload => ({ type: "custom_message" as const, ...payload }));
	// Results sent toward the parent's context until the session branch shows them; next-prompt results excepted.
	const unconfirmed = new Map<string, NotifyDetails>();
	const resultKey = (details: { jobId: string; runId?: string }) => `${details.jobId}\0${details.runId ?? ""}`;
	const track = (payload: NotifyPayload): void => {
		const { status } = payload.details;
		if (status !== "running" && status !== "queued") unconfirmed.set(resultKey(payload.details), payload.details);
	};
	const awaitingDelivery = (): boolean => {
		const branch = unconfirmed.size ? sessionBranch(branchCtx) : undefined;
		if (branch) for (const [key, details] of unconfirmed) if (inBranch(branch, details)) unconfirmed.delete(key);
		return unconfirmed.size > 0;
	};
	/** A result the parent collects itself must not also arrive as a message. */
	const withdraw = (job: { jobId: string; runId?: string }): void => {
		unconfirmed.delete(resultKey(job));
		for (const queue of [turnInbox, outbox]) {
			const index = queue.findIndex(payload => payload.details.jobId === job.jobId);
			if (index >= 0) queue.splice(index, 1);
		}
	};
	let holding = false;
	let interrupted = false;
	let releaseHold: (() => void) | undefined;
	const wakeHold = (): void => { releaseHold?.(); releaseHold = undefined; };
	const deliver = (payload: NotifyPayload, mode: NotifyMode): void => {
		// A held headless run is the user's latest prompt: it takes every result, silenced ones too.
		const held = !hasUI && holding && !interrupted && mode !== "start";
		if (mode === "turn") turnInbox.push(payload);
		else if (held) outbox.push(payload);
		// Pi adds next-turn messages sent while a run starts to that run, after every before_agent_start handler.
		// Without a UI a later prompt in the same process may still take a silenced result.
		else if (mode === "start" || mode === "silent") pi.sendMessage(payload, { deliverAs: "nextTurn" });
		else if (hasUI) pi.sendMessage(payload, { deliverAs: "followUp", triggerTurn: true });
		else outbox.push(payload);
		// A held headless run re-checks whether it still waits for anything.
		if (!hasUI) wakeHold();
		// A result parked for the user's next prompt no longer counts as busy.
		if (mode === "silent" && !held) unconfirmed.delete(resultKey(payload.details));
		else track(payload);
	};
	const parentBusy = (): boolean => {
		try {
			return sessionCtx?.isIdle?.() === false;
		} catch {
			return false;
		}
	};
	const gate = new NotifyGate({
		isLive: () => !shuttingDown && (!hasUI || typeof pi.sendMessage === "function"),
		// Without a UI only a held run, or an idle session between prompts, takes a result at once.
		isBusy: () => hasUI ? inRun || parentBusy() : !holding && (inRun || parentBusy() || sessionCtx === undefined),
		canJoinTurn: () => inTurns,
		current: (id) => scheduler.list().find(snap => snap.id === id),
		maxOutputBytes: config.maxOutputBytes,
		send: deliver,
	});

	const scheduler = new JobScheduler({
		// All local providers intentionally share one user-scoped slot, independent of archive paths.
		// Lazy acquisition leaves hosted work usable when Linux/flock is unavailable.
		capacity: { tryAcquire: group => new FileCapacityBroker(join(agentDir(), "delegate-capacity")).tryAcquire(group) },
		maxConcurrent: config.maxConcurrent,
		maxLocalConcurrent: config.maxLocalConcurrent,
		maxQueued: config.maxQueued,
		onChange: (snap) => { if (snap) { updateCard(snap); gate.observe(snap); } paintBoard(); wakeHold(); },
		onSettled: (snap) => accounting.terminal(snap.archive?.runId, snap.id, {
			status: snap.failed ? "failed" : "done", stopReason: snap.stopReason, exitCode: snap.exitCode,
			finalization: snap.finalization, evidence: snap.outcome?.evidence,
		}),
	});

	// A tool wait can end long before its child does. Observe each parent run instead
	// of tying background cancellation to the spawn/collect call that happened to be active.
	let parentSignal: AbortSignal | undefined;
	const onParentAbort = (): void => {
		// An interrupted parent must not be restarted: undelivered results, including those of the
		// jobs cancelled here, join the context at the user's next prompt.
		for (const snap of scheduler.list()) gate.silence(snap.id);
		scheduler.cancelAll();
		// Without a UI no later turn can carry these results: release a held run at once.
		interrupted = true;
		wakeHold();
	};
	const detachParentAbort = (): void => {
		parentSignal?.removeEventListener("abort", onParentAbort);
		parentSignal = undefined;
	};
	pi.on("agent_start", (_event, ctx) => {
		detachParentAbort();
		interrupted = false;
		inRun = inTurns = true;
		parentSignal = ctx.signal;
		if (parentSignal?.aborted) onParentAbort();
		else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	});
	// A starting run carries every finished result still held, from its first request.
	pi.on("before_agent_start", () => {
		gate.flushHeld("start");
		for (const payload of outbox.splice(0)) deliver(payload, "start");
	});
	// agent_before_settle still takes results that finish after agent_end.
	pi.on("agent_settled", (event) => {
		inTurns = false;
		// An abort during retry backoff or compaction after a run's turns never reaches that run's signal.
		if (event?.aborted && !interrupted) onParentAbort();
		detachParentAbort();
		checkpoints.settled();
		// Results no boundary took, as after Esc or an error, are reported as for an idle or interrupted parent.
		const leftovers = turnInbox.splice(0);
		const waking = leftovers.filter(payload => !interrupted && !gate.isSilenced(payload.details.jobId));
		for (const payload of leftovers) {
			if (waking.includes(payload)) continue;
			try { deliver(payload, "silent"); } catch { /* stale session */ }
		}
		waking.forEach((payload, index) => {
			// One wake-up carries them all: each waking message would start its own run after settling.
			try {
				if (hasUI && index < waking.length - 1) {
					pi.sendMessage(payload, { triggerTurn: false });
					track(payload);
				} else deliver(payload, "wake");
			} catch { /* stale session */ }
		});
		inRun = false;
		awaitingDelivery(); // Prune what this run committed while that branch is current.
	});
	pi.on("turn_end", async (event, ctx) => {
		const checkpoint = await checkpoints.turnEnd(event, ctx);
		gate.flushHeld(); // A short turn must not outrun a held result.
		if (!turnInbox.length || event.outcome !== "completed") return checkpoint;
		// The run continues even when this turn would have been its last, so the parent reads the results.
		return { entries: [...(checkpoint?.entries ?? event.entries), ...resultEntries(turnInbox.splice(0))], continue: true };
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		bindUi(ctx);
		gate.flushHeld();
		inTurns = false;
		// With a UI, follow-up messages wake the idle parent and the user keeps the prompt.
		if (hasUI) {
			if (!turnInbox.length || event.outcome !== "completed") return;
			return { entries: [...event.entries, ...resultEntries(turnInbox.splice(0))], continue: true };
		}
		outbox.unshift(...turnInbox.splice(0));
		const waiting = (): boolean => !shuttingDown && !interrupted && (gate.hasPending() || scheduler.hasPendingHooks() || scheduler.active().some(snap => snap.background));
		holding = true;
		try {
			while (outbox.length === 0 && waiting()) await new Promise<void>(resolve => { releaseHold = resolve; });
		} finally {
			holding = false;
		}
		if (outbox.length === 0) return;
		return { entries: [...event.entries, ...resultEntries(outbox.splice(0))], continue: true };
	});

	const bindUi = (ctx: { ui?: BoardUi; mode?: string; hasUI?: boolean; isIdle?: () => boolean; sessionManager?: { getBranch?: () => readonly unknown[] } }): void => {
		if (ctx.ui && typeof ctx.ui.setWidget === "function") ui = ctx.ui;
		if (ctx.mode) mode = ctx.mode;
		if (typeof ctx.hasUI === "boolean") hasUI = ctx.hasUI;
		if (typeof ctx.isIdle === "function") sessionCtx = ctx;
		if (ctx.sessionManager) branchCtx = ctx;
	};

	if (typeof pi.registerMessageRenderer === "function") {
		pi.registerMessageRenderer<NotifyDetails>(NOTIFY_CUSTOM_TYPE, (message, { expanded }, theme) => {
			const details = message.details;
			if (!details) return undefined;
			return renderNotifyMessage({ theme, details, expanded });
		});
	}

	if (typeof pi.registerEntryRenderer === "function") {
		pi.registerEntryRenderer(SUMMARY_ENTRY_TYPE, (entry, _options, theme) => {
			const summary = copySummary(entry.data);
			return summary ? renderSummary(summary, theme) : undefined;
		});
	}

	const readRow = (context: ViewContext, stop = false): RowState => {
		const args = context.args ?? (context.state.delegateArgs as Record<string, unknown> | undefined) ?? {};
		const saved = context.state.delegateResult as { details?: CardDetails; content?: RowState["content"] } | undefined;
		const jobId = typeof args.jobId === "string" ? args.jobId.trim() || undefined : undefined;
		const collect = saved?.details?.callType === "collect" || (saved?.details?.callType !== "spawn" && jobId !== undefined);
		const current = !collect ? cards.get(context.toolCallId) : undefined;
		// Accepted failed jobs still receive hook updates; unrelated tool errors stay immutable.
		const failedOrigin = current?.status === "failed" && saved?.details?.status === "failed"
			&& saved.details.callType === "spawn" && saved.details.jobId === current.jobId;
		const snapshot = failedOrigin || (!context.isError && saved?.details?.ok !== false) ? current : undefined;
		const details: CardDetails = { ...saved?.details, ...snapshot };
		// A receipt's live rate must not survive as a finished average the job snapshot omitted.
		if (snapshot && snapshot.tg === undefined) delete details.tg;
		const kind = knownKind(details.kind) ?? knownKind(args.kind);
		details.kind ??= kind;
		details.model ??= args.model ?? (kind && Object.hasOwn(config.agents, kind) ? config.agents[kind].model : undefined);
		details.task ??= args.task;
		details.jobId ??= jobId;
		// Rows from sessions recorded before delegate_stop used jobId, wrap, cancel and timeoutMs on delegate itself.
		details.operation ??= args.cancel === true || args.kill === true ? "cancel" : args.wrap === true || stop ? "wrap" : args.timeoutMs === 0 ? "peek" : "wait";
		if (!snapshot && !collect && !context.isPartial && (details.status === "queued" || details.status === "running")) details.historical = true;
		return { details, content: snapshot ? undefined : saved?.content, collect, expanded: context.expanded,
			live: Boolean(snapshot && cards.isLive(context.toolCallId)),
			isPartial: snapshot ? !isTerminal(snapshot) : context.isPartial, isError: context.isError };
	};

	let busyUnsubscribe: (() => void) | undefined;
	pi.on("session_start", async (_event, ctx) => {
		shuttingDown = false;
		busyUnsubscribe?.();
		const events = pi.events;
		if (events?.on) {
			busyUnsubscribe = events.on("delegate:query-busy", (payload) => {
				respondToBusyQuery(payload, shuttingDown || scheduler.active().length > 0 || scheduler.hasPendingHooks() || gate.hasPending() || turnInbox.length > 0 || awaitingDelivery());
			});
		}
		bindUi(ctx);
		for (const warning of delegateConfigWarnings(configPaths)) {
			if (ctx.hasUI) ctx.ui.notify(warning, "warning");
			else console.error(warning);
		}
		cards.restore(ctx.sessionManager.getBranch?.() ?? []);
		await accounting.activate(ctx.sessionManager.getSessionId(), ctx.hasUI ? ctx.ui : undefined);
		checkpoints.restore(_event, ctx);
	});
	pi.on("session_tree", (event, ctx) => {
		cards.restore(ctx.sessionManager.getBranch());
		checkpoints.restore(event, ctx);
		// Another branch cannot confirm earlier deliveries: only still-queued results stay pending.
		unconfirmed.clear();
		for (const payload of [...turnInbox, ...outbox]) track(payload);
	});
	/** Runs one foreground job whose caller delivers the result itself: checkpoints and role checks. */
	async function runAdvisor(ctx: ExtensionContext, input: {
		kind: string; model: string; agent: AgentConfig; task: string; origin: string; timeoutMs: number; signal?: AbortSignal;
	}): Promise<CheckpointResult> {
		bindUi(ctx);
		const { kind, model, signal, timeoutMs } = input;
		const agent = signedInSpeed(ctx.modelRegistry, model, input.agent);
		signal?.throwIfAborted();
		const accepted = enqueueDelegate({
			scheduler, accounting, agent, task: input.task, config, childRunner, background: false, signal,
			identity: {
				parentSessionId: ctx.sessionManager.getSessionId(), parentSessionFile: ctx.sessionManager.getSessionFile(),
				toolCallId: input.origin, kind, cwd: ctx.cwd, requestedModel: model, thinking: agent.thinking,
			},
		});
		// The caller delivers the result at this boundary, never a follow-up notice.
		gate.consume(accepted.id);
		const snap = await scheduler.wait(accepted.id, { timeoutMs, signal });
		if (snap.status === "queued" || snap.status === "running") {
			scheduler.cancel(snap.id);
			return { failed: true, text: "Advisor wait ended before completion; cancellation requested.", jobId: snap.id, model };
		}
		const text = statusText(snap);
		return { failed: snap.failed || !text.trim(), text, jobId: snap.id, model, durationMs: accounting.durationMs(snap.archive?.runId) };
	}
	const checkpoints = createCheckpointHooks(pi, config, (task, origin, ctx) => {
		const { kind, agent, model } = resolveCheckpointAgent(config);
		return runAdvisor(ctx, { kind, model, agent, task, origin, timeoutMs: config.defaultTimeoutMs, signal: ctx.signal });
	});
	const dialogs = new AbortController();
	registerDelegateCommand(pi, [{
		name: "roles",
		description: "Edit roles, models, reasoning, tools, extensions and prompts",
		handler: (args, ctx) => modelCommand.command(args, ctx, true),
	}, {
		name: "checkpoints",
		description: "Automatic advisory checks during main-agent work (opt-in)",
		handler: (args, ctx) => modelCommand.checkpoints(args, ctx),
	}, {
		name: "models",
		description: "Choose role models and reasoning levels",
		handler: (args, ctx) => modelCommand.command(args, ctx),
	}, {
		name: "summary",
		description: "Table of this session's delegate runs (not sent to model)",
		handler: async (args, ctx) => {
			if (args.trim()) { ctx.ui.notify("Usage: /pi-delegate summary", "warning"); return; }
			const summary = await accounting.summary(ctx.sessionManager.getSessionId(),
				() => new Map(scheduler.list().flatMap(snap => snap.archive ? [[snap.archive.runId, snap.id] as const] : [])));
			if (!summary.rows.length) {
				ctx.ui.notify(summary.warnings ? `No readable delegate runs in this session: ${summaryWarning(summary.warnings)}.` : "No delegate runs in this session yet.", summary.warnings ? "warning" : "info");
				return;
			}
			// A custom entry renders in the TUI transcript but never joins model context.
			if (ctx.mode === "tui" && typeof pi.registerEntryRenderer === "function") pi.appendEntry(SUMMARY_ENTRY_TYPE, summary);
			else ctx.ui.notify(summaryLines(summary, plainBoardTheme).join("\n"), "info");
		},
	}, {
		name: "jobs",
		description: "Browse active and queued delegates",
		handler: async (args, ctx) => {
			if (args.trim()) { ctx.ui.notify("Usage: /pi-delegate jobs", "warning"); return; }
			await showJobs(ctx, () => projectJobBoard(scheduler.active(), { maxLocalConcurrent: config.maxLocalConcurrent }), dialogs.signal);
		},
	}], dialogs.signal);
	// Pi ignores isError on execute() return values. Keep our structured details
	// and mark failed results through the supported result-event hook instead.
	pi.on("tool_result", (event) => {
		if ((event.toolName === "delegate" || event.toolName === "delegate_stop") && (event.details as { ok?: boolean } | undefined)?.ok === false) {
			return { isError: true };
		}
	});
	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		checkpoints.stop();
		clearInterval(boardTimer); boardTimer = undefined;
		dialogs.abort();
		wakeHold();
		busyUnsubscribe?.();
		busyUnsubscribe = undefined;
		detachParentAbort();
		modelCommand.stop();
		gate.shutdown();
		await scheduler.shutdown();
		accounting.close();
		board.close(ui);
		ui = undefined;
		mode = undefined;
		hasUI = false;
		sessionCtx = branchCtx = undefined;
		inRun = inTurns = false;
		turnInbox.length = 0;
		unconfirmed.clear();
		cards.clear();
		origins.clear();
	});

	const enabledRoles = () => Object.keys(config.agents).filter(kind => config.agents[kind].enabled !== false).join(", ");
	const parentGuidelines = () => {
		const agents = Object.values(config.agents).filter(agent => agent.enabled !== false);
		const canImplement = agents.some(agent => hasWriteAccess(agent.tools));
		return [
			canImplement
				? "Before each substantial task, assess delegate: hand isolated work to a child when it saves parent context or time. Small or tightly coupled edits stay with the parent."
				: "No enabled delegate role has write or edit. Implementation stays with the parent. Delegate isolated non-editing work when it saves time or context.",
			"The parent keeps architecture and security decisions, ambiguity resolution, destructive or external actions, integration, final validation and the final answer.",
			...agents.flatMap(agent => agent.parentGuideline ? [agent.parentGuideline] : []),
			"Roles fix the model. Never work around a disabled role or present one model's result as another's; if a different model is needed, tell the user to configure it with /pi-delegate roles.",
			"Give every child a self-contained task: goal, exact cwd/targets, relevant context, required evidence or checks, acceptance criteria and stop rules. Nothing is added automatically, so supply diffs and artifacts as file paths. State which validation commands are allowed."
				+ (canImplement ? " Specify allowed edits and give parallel children disjoint files and scopes." : ""),
			"Child results are evidence, not proof: inspect each result and diff, rerun fast checks and validate the integrated result.",
			...config.parentGuidelines,
		];
	};
	const registerDelegateTool = () => pi.registerTool({
		name: "delegate",
		label: "Delegate",
		renderShell: "self",
		description:
			`Start a background child agent. Roles: ${enabledRoles()}. Returns a jobId at once; the result arrives later as a message that resumes you. Do independent work or end your turn immediately. Never wait within a response, poll or sleep. Long-running children send status check-ins. No nesting.`,
		promptSnippet: "Start a background child agent.",
		promptGuidelines: parentGuidelines(),
		parameters: Type.Object({
			kind: Type.String({ description: `Role: ${enabledRoles()}.` }),
			task: Type.String({ description: "Self-contained task for the child. Max 20000 chars." }),
			cwd: optionalArgument(
				Type.String({ description: "Child working directory. Relative paths resolve against parent cwd." }),
			),
		}),
		async execute(toolCallId, params, _signal, onUpdate, ctx) {
			let capabilities: CapabilityManifest | undefined;
			try {
				assertNotNested(process.env, "delegate");
				bindUi(ctx);
				const parsed = parseDelegateCall(params, config);
				const kind = parsed.kind;
				const cwd = resolveChildCwd(parsed.cwd, ctx.cwd, "delegate");
				const resolved = resolveAgent(kind, config);
				const agent = signedInSpeed(ctx.modelRegistry, resolved.model, resolved.agent);
				const tools = [...resolved.agent.tools];
				capabilities = describeCapabilities(tools);
				const local = isLocalModel(resolved.model);
				try {
					onUpdate?.({
						content: [{ type: "text" as const, text: delegateTargetLine(kind, resolved.model) }, ...capabilityContent(capabilities)],
						details: { kind, model: resolved.model, reasoning: resolved.agent.thinking, ...speedDetail(resolved.model, agent.speed), task: parsed.task, capabilities: copyCapabilities(capabilities) },
					});
				} catch { /* Progress observers must never change job acceptance or outcomes. */ }

				let savingsInfo: ReturnType<typeof loadSavingsSnapshot> = {};
				if (local) {
					const alternative = config.localAlternatives[resolved.model];
					try {
						const slash = alternative?.model.indexOf("/") ?? -1;
						const pricedModel = alternative && ctx.modelRegistry.find(alternative.model.slice(0, slash), alternative.model.slice(slash + 1));
						savingsInfo = alternative && !isLocalModel(alternative.model) ? loadSavingsSnapshot({
							key: { localModel: resolved.model, alternativeModel: alternative.model, kind, localThinking: resolved.agent.thinking,
								alternativeThinking: alternative.thinking, tools, promptHash: fingerprint(agentPrompt(resolved.agent, config.childRules)) },
							files: config.calibrationProfiles, pricing: pricedModel?.cost,
						}) : { reason: "No hosted alternative configured for this local model" };
					} catch { savingsInfo = { reason: "Alternative pricing/calibration unavailable" }; }
				}
				let snap = enqueueDelegate({
					scheduler, accounting, agent, task: parsed.task,
					identity: {
						parentSessionId: ctx.sessionManager.getSessionId(), parentSessionFile: ctx.sessionManager.getSessionFile(),
						toolCallId, kind, cwd, requestedModel: resolved.model, thinking: resolved.agent.thinking,
						savings: savingsInfo.snapshot, savingsUnavailable: savingsInfo.reason,
					},
					background: true, config, childRunner,
					onAccepted: archive => {
						origins.set(archive.data.runId, toolCallId);
						cards.begin(toolCallId, { kind, model: resolved.model, reasoning: resolved.agent.thinking, ...speedDetail(resolved.model, agent.speed), task: parsed.task, status: "queued", capabilities: copyCapabilities(capabilities) });
					},
				});
				updateCard(snap);
				// A job that ended before it started reports here, with its final hook status, never in a second message.
				if (isTerminal(snap)) {
					gate.consume(snap.id);
					await scheduler.hookSettled(snap.id);
					snap = scheduler.get(snap.id);
					return formatOutput({ text: buildNotifyPayload(snap, config.maxOutputBytes).content, failed: snap.failed, kind: snap.kind, model: snap.model,
						details: uiDetails(snap, { exitCode: snap.exitCode ?? (snap.failed ? 1 : 0), answer: statusText(snap) }) });
				}
				return formatOutput({ text: pendingText(snap), failed: false, kind: snap.kind, model: snap.model,
					details: uiDetails(snap) });
			} catch (error) {
				cards.forget(toolCallId);
				const message = error instanceof Error ? error.message : String(error);
				return errorResult(message, capabilities);
			}
		},
		renderCall(args, theme, context) {
			context.state.delegateArgs = args;
			cards.watch(context.toolCallId, context.invalidate);
			return renderChildCall({ theme, read: () => readRow(context) });
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			context.state.delegateResult = result;
			return renderChildResult({ theme, read: () => readRow({ ...context, expanded, isPartial }),
				expandHint: keyHint("app.tools.expand", "full result and tool details") });
		},
	});
	registerDelegateTool();
	pi.registerTool({
		name: "delegate_stop",
		label: "Delegate stop",
		renderShell: "self",
		description:
			"Ask a child to wrap up and report, or kill it. A wrap-up does not interrupt the child's current tool; status check-ins follow every minute until it ends.",
		promptSnippet: "Wrap up or kill a child agent.",
		parameters: Type.Object({
			jobId: Type.String({ description: "Job to stop." }),
			kill: optionalArgument(Type.Boolean({ description: "true: kill now, no report. Default false: wrap up." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			try {
				bindUi(ctx);
				const { jobId, kill } = parseStopCall(params);
				scheduler.get(jobId);
				if (kill) scheduler.cancel(jobId);
				else scheduler.wrap(jobId);
				// A kill reports here once the child is gone; a wrap-up reports through the completion message unless the job already ended.
				let snap = kill ? await scheduler.wait(jobId, { signal }) : scheduler.get(jobId);
				const pending = !isTerminal(snap);
				// Reported: in the session, or already handed to Pi (a deferred wake-up cannot be withdrawn).
				const job = { jobId: snap.id, runId: snap.archive?.runId }, branch = sessionBranch(ctx);
				const queued = [...turnInbox, ...outbox].some(payload => payload.details.jobId === snap.id);
				const reported = !pending && ((branch !== undefined && inBranch(branch, job)) || (unconfirmed.has(resultKey(job)) && !queued));
				if (!pending && !reported) {
					gate.consume(snap.id);
					withdraw({ jobId: snap.id, runId: snap.archive?.runId });
					// This is the job's only report: include the final completion-hook status.
					await scheduler.hookSettled(jobId);
					snap = scheduler.get(jobId);
				}
				updateCard(snap);
				const sent = `delegate ${snap.id} ${snap.status}: its result was already sent to you as a message.`;
				const receipt = reported ? { alreadySent: true } : {};
				const text = pending ? pendingText(snap) : reported ? sent : buildNotifyPayload(snap, config.maxOutputBytes).content;
				return formatOutput({ text, failed: !pending && snap.failed, kind: snap.kind, model: snap.model,
					details: uiDetails(reported ? { ...snap, answer: sent } : snap, { callType: "collect", operation: kill ? "cancel" : "wrap", ...receipt, answer: pending ? snap.answer : reported ? sent : statusText(snap) }) });
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},
		renderCall(args, theme, context) {
			context.state.delegateArgs = args;
			return renderChildCall({ theme, read: () => readRow(context, true) });
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			context.state.delegateResult = result;
			return renderChildResult({ theme, read: () => readRow({ ...context, expanded, isPartial }, true),
				expandHint: keyHint("app.tools.expand", "full result and tool details") });
		},
	});
}
