import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CustomEditor, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager } from "@earendil-works/pi-tui";
import delegate from "../../delegate/index.ts";
import { withRoleModels } from "./capabilities.ts";
import { delegateTargetLine, formatDuration, REUSE_HINT } from "../../delegate/display.ts";
import { CARD_STATE_TYPE } from "../../delegate/cards.ts";
import { NOTIFY_CUSTOM_TYPE, NOTIFY_HOLD_MS } from "../../delegate/notify.ts";
import { truncateOutput } from "../../child-runtime/policy.ts";
import type { RunChildInput } from "../../delegate/spawn.ts";
import { DEFAULT_WRAP_MESSAGE, encodeRpc, type ChildControl, type ChildResult } from "../../child-runtime/spawn.ts";
import { mockChild, runMockPiChild } from "../../child-runtime/tests/helpers.ts";

async function wrappedResult(): Promise<ChildResult> {
	const proc = mockChild();
	let control!: ChildControl;
	const pending = runMockPiChild({ cwd: process.cwd(), model: "xai/grok-4.6", task: "mock wrap",
		hardTimeoutMs: 0, maxOutputBytes: 220, env: {}, buildArgs: () => [], spawnFn: () => proc,
		promptSourcePath: fileURLToPath(new URL("../../delegate/config.json", import.meta.url)),
		onControl: next => { control = next; },
	});
	const emit = (message: object) => proc.stdout!.write(encodeRpc({ type: "message_end", message }));
	emit({ role: "user", content: "Task: mock wrap" });
	emit({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Original report: " + "界".repeat(2000) }] });
	control.wrap();
	emit({ role: "user", content: DEFAULT_WRAP_MESSAGE });
	emit({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Correction: use B." }] });
	proc.stdout!.write(encodeRpc({ type: "agent_settled" }));
	const result = await pending;
	assert.match(result.text, /Original report:/);
	assert.match(result.text, /Wrap-up 1/);
	assert.match(result.text, /Correction: use B\./);
	assert.ok(Buffer.byteLength(result.text) <= 220);
	return result;
}

/** Exercise every result path through the real factory, with no provider calls. */
export async function resultProbe(pi: ExtensionAPI, ctx: ExtensionCommandContext) {
	let busy = false, deferAbort = false;
	type Run = { input: RunChildInput; resolve: (result: ChildResult) => void; reject: (error: Error) => void };
	const instance = () => {
		const handlers = new Map<string, Function>(), tools = new Map<string, any>();
		const entries: any[] = [], notices: any[] = [], runs: Run[] = [];
		delegate({ ...pi, registerTool: (next: any) => { tools.set(next.name, next); }, registerCommand() {}, registerMessageRenderer() {},
			on: (name: string, handler: Function) => handlers.set(name, handler),
			appendEntry: (customType: string, data: any) => entries.push({ customType, data }),
			sendMessage: (message: any, options: any) => notices.push({ ...message, options }),
		} as unknown as ExtensionAPI, (input) => new Promise((resolve, reject) => {
			runs.push({ input, resolve, reject });
			input.signal?.addEventListener("abort", () => {
				if (!deferAbort) resolve({ text: "Cancelled", exitCode: 1, stopReason: "aborted", stderrTail: "" });
			}, { once: true });
		}));
		return { handlers, tools, entries, notices, runs };
	};
	const [{ handlers, tools, entries, notices, runs }, headless] = withRoleModels({ review: "xai/grok-4.6", recon: "local-qwen38/qwen38-q4km" }, () => [instance(), instance()]);
	const testCtx: any = { ...ctx, hasUI: true, isIdle: () => !busy,
		ui: { ...ctx.ui, setWidget() {}, setStatus() {} },
		sessionManager: { getSessionId: () => "result-probe", getSessionFile: () => undefined, getBranch: () => [] },
	};
	const model = "xai/grok-4.6";
	const success: ChildResult = { text: "Complete answer", model, exitCode: 0, stderrTail: "" };
	const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
	let seq = 0;
	const call = (params: object) => tools.get("delegate").execute(`result-${++seq}`, params, undefined, undefined, testCtx);
	const halt = (params: object) => tools.get("delegate_stop").execute(`stop-${++seq}`, params, undefined, undefined, testCtx);
	const untilRun = async (ready: () => boolean) => {
		for (let i = 0; i < 500 && !ready(); i++) await sleep(10);
		assert.ok(ready(), "expected child dispatch after asynchronous review preparation");
	};
	const launch = async (options: object = {}) => {
		const result = await call({ kind: "review", task: "Mock result contract", ...options });
		if (result.details.status === "running") await untilRun(() => runs.some(run => run.input.sessionFile === result.details.sessionFile));
		return result;
	};
	/** The message that resumes the parent with a finished job's result. */
	const resultMessage = async (jobId: string) => {
		const find = () => notices.find(notice => notice.details.jobId === jobId && /^delegate \S+ (done|failed)/.test(notice.content));
		for (let i = 0; i < 300 && !find(); i++) await sleep(10);
		assert.ok(find(), `expected a result message for ${jobId}`);
		return find();
	};
	const cards = (job: any) => entries.filter(e => e.customType === CARD_STATE_TYPE && e.data.runId === job.details.runId);
	const pending = (result: any, status: string, callType: string, operation?: string) => {
		assert.equal(result.details.ok, true);
		assert.equal(result.isError, false);
		assert.equal(result.details.status, status);
		assert.equal(result.details.callType, callType);
		assert.equal(result.details.operation, operation);
		assert.equal(result.details.answer, undefined);
		assert.equal(result.details.exitCode, undefined);
		assert.equal(result.details.durationMs, undefined);
		assert.ok(result.content[0].text.startsWith(`${delegateTargetLine(result.details.kind, result.details.model)}\n\ndelegate ${result.details.jobId} ${status}`));
		assert.doesNotMatch(result.content[0].text, /jobId waits|timeoutMs/);
		assert.ok(result.details.runId && result.details.sessionFile && result.details.originToolCallId);
	};
	assert.equal(formatDuration(276000), "4m 36s");
	await handlers.get("session_start")?.({}, testCtx);
	try {
		// Every spawn returns at once; the whole result arrives in one message that resumes the idle parent.
		let reviewed: any;
		for (const outcome of [success, await wrappedResult(), { ...success, model: undefined },
			{ ...success, model: "hosted/actual-model", text: "Partial answer", exitCode: 1, stopReason: "error" },
			{ ...success, text: "Partial limit", stopReason: "length" },
			{ ...success, text: "", stderrTail: "Provider unavailable", exitCode: 1, stopReason: "error" },
			{ ...success, text: "", exitCode: 1, stopReason: "hard_timeout" },
			{ ...success, text: "" },
			{ ...success, text: "界".repeat(24000) },
		]) {
			const accepted = await launch();
			pending(accepted, "running", "spawn");
			const run = runs.at(-1)!;
			run.resolve(outcome);
			const message = await resultMessage(accepted.details.jobId);
			reviewed ??= message;
			const failed = outcome.exitCode !== 0 || outcome.stopReason === "length" || !outcome.text;
			const rawText = outcome.text || outcome.stderrTail || outcome.stopReason || "(no output)";
			const truncated = /\[truncated \d+ bytes\]/.test(truncateOutput(rawText, run.input.maxOutputBytes));
			assert.equal(run.input.maxOutputBytes, 32768);
			assert.ok(message.content.startsWith(`delegate ${accepted.details.jobId} ${failed ? "failed" : "done"}`));
			assert.match(message.content, /\nWorker state only; task correctness was not assessed by delegate\.\n\n/);
			assert.ok(message.content.includes(`\n\n${truncateOutput(rawText, run.input.maxOutputBytes)}`));
			assert.equal(message.content.includes(`\n\nFull session: ${accepted.details.sessionFile}`), truncated);
			if (failed) assert.match(message.content, /Worker execution: /);
			assert.deepEqual(message.options, { deliverAs: "followUp", triggerTurn: true });
			assert.equal(message.display, failed); assert.equal(message.details.failed, failed);
			assert.equal(notices.filter(notice => notice.details.jobId === accepted.details.jobId).length, 1);
			assert.equal(cards(accepted).length, 1);
			const card = cards(accepted)[0].data;
			assert.equal(card.ok, !failed);
			assert.equal(card.model, outcome.model || model);
			assert.equal(card.status, failed ? "failed" : "done");
			assert.equal(card.exitCode, outcome.exitCode);
			assert.equal(card.stopReason, outcome.stopReason);
			assert.equal(card.stderrTail, outcome.stderrTail || undefined);
			assert.equal(card.answer, rawText);
			const metadata = JSON.parse(readFileSync(join(dirname(card.sessionFile), "metadata.json"), "utf8"));
			assert.ok(Number.isFinite(card.durationMs) && card.durationMs >= 0);
			assert.equal(card.durationMs, metadata.durationMs, "result timing must match the archive");
		}

		const rejected = await launch();
		runs.at(-1)!.reject(new Error("Runner failed"));
		assert.match((await resultMessage(rejected.details.jobId)).content, /^delegate \S+ failed[\s\S]*Runner failed/);
		assert.equal(cards(rejected)[0].data.status, "failed");
		for (const retired of [{ jobId: rejected.details.jobId }, { background: false }, { timeoutMs: 0 }, { wrap: null }, { cancel: "" }]) {
			const refused = await call({ kind: "review", task: "Mock result contract", ...retired });
			assert.equal(refused.details.ok, false); assert.match(refused.content[0].text, /no longer supported/);
		}
		const unknown = await halt({ jobId: "dffff" });
		assert.equal(unknown.details.ok, false); assert.match(unknown.content[0].text, /unknown jobId dffff/);

		// A wrap-up steers without killing and reports live progress; the result still arrives as a message.
		const accepted = await launch();
		const running = runs.at(-1)!;
		let wraps = 0;
		running.input.onControl?.({ wrap() { wraps++; return true; } });
		running.input.onEvent?.({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "one.ts" } });
		running.input.onEvent?.({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read" });
		running.input.onEvent?.({ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "echo mock" } });
		for (const kill of [undefined, false, null]) {
			const result = await halt({ jobId: accepted.details.jobId, kill });
			pending(result, "running", "collect", "wrap");
			assert.match(result.content[0].text, /✓ read one.ts/);
			assert.match(result.content[0].text, /current: bash echo mock/);
			assert.match(result.content[0].text, /Wrap-up requested/);
			assert.equal(result.details.wrapped, true); assert.equal(wraps, 1);
			assert.equal(running.input.signal?.aborted, false);
		}
		running.resolve(success);
		assert.match((await resultMessage(accepted.details.jobId)).content, /Complete answer/);

		// Optional guarded runners distinguish request from enforcement in live receipts and terminal details.
		const guarded = await launch(); const guardedRun = runs.at(-1)!;
		for (const [state, expected] of [
			[{ phase: "requested", reason: "wrap" }, /enforcement not yet acknowledged/],
			[{ phase: "draining", reason: "wrap", activeTools: 1 }, /finalization enforced; 1 current tools draining/],
			[{ phase: "answering", reason: "wrap", activeTools: 0 }, /finalization enforced; waiting for the final answer/],
		] as const) {
			guardedRun.input.onEvent?.({ type: "delegate_finalization", state });
			const receipt = await halt({ jobId: guarded.details.jobId });
			assert.deepEqual(receipt.details.finalization, state); assert.match(receipt.content[0].text, expected);
		}
		guardedRun.resolve({ ...success, stopReason: "finalization_timeout", text: "Grace expired; partial evidence.",
			finalization: { phase: "answering", reason: "wrap", activeTools: 0 } });
		const guardMessage = await resultMessage(guarded.details.jobId);
		assert.match(guardMessage.content, /^delegate \S+ failed \(finalization_timeout\)[\s\S]*partial evidence/);
		assert.equal(cards(guarded)[0].data.ok, false); assert.equal(cards(guarded)[0].data.finalization.phase, "answering");

		// Situational guidance rides on the result that needs it, not on every message.
		const editing = await launch({ kind: "implement" });
		assert.ok(!editing.content.some((part: any) => part.text.includes(REUSE_HINT)));
		runs.at(-1)!.resolve(success);
		assert.ok((await resultMessage(editing.details.jobId)).content.endsWith(`\n\n${REUSE_HINT}`));
		assert.ok(!reviewed.content.includes(REUSE_HINT));

		// A stopped job reports in the stop result, never in a second message.
		const local = { kind: "recon" };
		const blocker = await launch(local);
		const stoppedIds: string[] = [];
		for (const kill of [true, false]) {
			const queued = await launch(local);
			pending(queued, "queued", "spawn");
			assert.equal(queued.details.reason, "gpu"); assert.match(queued.content[0].text, /Waiting for gpu/);
			const stopped = await halt({ jobId: queued.details.jobId, kill });
			assert.equal(stopped.details.ok, false); assert.equal(stopped.isError, true); assert.equal(stopped.details.answer, "aborted");
			assert.equal(stopped.details.stopReason, "aborted");
			assert.equal(stopped.details.operation, kill ? "cancel" : "wrap");
			stoppedIds.push(queued.details.jobId);
		}
		const cancelled = await halt({ jobId: blocker.details.jobId, kill: true });
		assert.equal(cancelled.details.answer, "Cancelled"); assert.equal(cancelled.details.operation, "cancel");
		assert.equal(cancelled.details.ok, false); assert.equal(cancelled.details.stopReason, "aborted");
		assert.match(cancelled.content[0].text, /\n\ndelegate \S+ failed \(aborted\) · recon[\s\S]*\n\nCancelled/);
		stoppedIds.push(blocker.details.jobId);
		await sleep(NOTIFY_HOLD_MS * 2);
		assert.ok(!notices.some(notice => stoppedIds.includes(notice.details.jobId)));

		// With a UI the run settles at once: follow-up messages wake the idle parent.
		const survivor = await launch(local), survivorRun = runs.at(-1)!;
		assert.equal(await handlers.get("agent_before_settle")?.({ entries: [] }, testCtx), undefined);

		// A busy parent takes results at its next completed turn boundary, even a final one, without a follow-up.
		busy = true;
		await handlers.get("agent_start")?.({}, { ...testCtx, signal: new AbortController().signal });
		const finish = async () => {
			const job = await launch();
			runs.at(-1)!.resolve(success);
			for (let i = 0; i < 100 && !cards(job).length; i++) await sleep(10);
			await sleep(NOTIFY_HOLD_MS * 2);
			assert.ok(!notices.some(notice => notice.details.jobId === job.details.jobId), "no follow-up for a busy parent");
			return job;
		};
		const joined = (result: any, job: any, kept?: unknown) => {
			assert.equal(result.continue, true);
			assert.equal(result.entries.length, kept ? 2 : 1); if (kept) assert.equal(result.entries[0], kept);
			assert.equal(result.entries.at(-1).type, "custom_message"); assert.equal(result.entries.at(-1).customType, NOTIFY_CUSTOM_TYPE);
			assert.match(result.entries.at(-1).content, new RegExp(`^delegate ${job.details.jobId} done[\\s\\S]*Complete answer`));
		};
		const turnEnd = (outcome: string, entries: unknown[] = []) => handlers.get("turn_end")!({ entries, outcome }, testCtx);
		const midRun = await finish();
		assert.equal(await turnEnd("error"), undefined, "only a completed turn takes results");
		const kept = { type: "custom", customType: "kept" };
		joined(await turnEnd("completed", [kept]), midRun, kept);
		assert.equal(await turnEnd("completed"), undefined);
		await handlers.get("turn_start")?.({}, testCtx);
		const stopped = await halt({ jobId: midRun.details.jobId });
		assert.equal(stopped.details.ok, true); assert.match(stopped.content[0].text, /result was already sent to you as a message/);
		const collected = await finish();
		assert.match((await halt({ jobId: collected.details.jobId })).content[0].text, /Complete answer/, "a queued result is not reported yet");
		assert.equal(await turnEnd("completed"), undefined, "a stopped job's queued result is withdrawn");
		// After the boundary, Pi's steering queue carries it to the next request.
		const steeredJob = await (async () => {
			const job = await launch();
			runs.at(-1)!.resolve(success);
			return job;
		})();
		const steer = await resultMessage(steeredJob.details.jobId);
		assert.deepEqual(steer.options, { deliverAs: "steer" });
		assert.match((await halt({ jobId: steeredJob.details.jobId })).content[0].text, /result was already sent to you as a message/);
		await handlers.get("turn_start")?.({}, testCtx);
		await handlers.get("message_end")?.({ message: { role: "custom", ...steer } }, testCtx); // Pi delivers it before the request
		const lastTurn = await finish();
		await handlers.get("agent_end")?.({}, testCtx);
		joined(await handlers.get("agent_before_settle")!({ entries: [], outcome: "completed" }, testCtx), lastTurn);
		// A run that ends in an error skips both boundaries: one message wakes its parent for all of them, as before.
		await handlers.get("agent_start")?.({}, { ...testCtx, signal: new AbortController().signal });
		const failedRuns = [await finish(), await finish()];
		assert.equal(await handlers.get("agent_before_settle")!({ entries: [], outcome: "error" }, testCtx), undefined);
		await handlers.get("agent_settled")?.({ aborted: false }, testCtx);
		assert.deepEqual((await resultMessage(failedRuns[0].details.jobId)).options, { triggerTurn: false });
		assert.deepEqual((await resultMessage(failedRuns[1].details.jobId)).options, { deliverAs: "followUp", triggerTurn: true });
		busy = false;

		// A finished parent run leaves its children running.
		busy = true;
		const firstParent = new AbortController();
		await handlers.get("agent_start")?.({}, { ...testCtx, signal: firstParent.signal });
		await handlers.get("agent_settled")?.({}, testCtx);
		firstParent.abort();
		assert.equal(survivorRun.input.signal?.aborted, false, "finished parent signals must be detached");

		// Esc interrupts the parent run: every child stops and nothing restarts the parent.
		const parent = new AbortController();
		await handlers.get("agent_start")?.({}, { ...testCtx, signal: parent.signal });
		const queued = await launch(local);
		pending(queued, "queued", "spawn");
		const completed = await launch();
		runs.at(-1)!.resolve(success);
		for (let i = 0; i < 100 && !cards(completed).length; i++) await sleep(10);
		await sleep(NOTIFY_HOLD_MS * 2);
		assert.ok(!notices.some(notice => notice.details.jobId === completed.details.jobId), "a busy parent's result waits for its next turn");
		const started = runs.length, wakeUps = notices.filter(notice => notice.options.triggerTurn).length;
		const keybindings = new KeybindingsManager({ "app.interrupt": { defaultKeys: "escape" } });
		const editor = new CustomEditor({ requestRender() {} } as any, {} as any, keybindings as any);
		editor.onEscape = () => parent.abort(); // Pi's interrupt handler aborts this same run signal.
		deferAbort = true; // Keep the worker alive until cleanup is explicitly released below.
		editor.handleInput("\x1b");
		assert.equal(parent.signal.aborted, true, "the editor must issue the parent interrupt");
		assert.equal(survivorRun.input.signal?.aborted, true, "Esc must stop every running child, including prior-turn jobs");
		assert.equal(cards(survivor).length, 0, "cancellation is not completion before cleanup");
		const blocked = await launch(local);
		assert.equal(blocked.details.status, "queued", "cancelled workers retain capacity through cleanup");
		await halt({ jobId: blocked.details.jobId, kill: true });
		deferAbort = false;
		survivorRun.resolve({ text: "Cancelled", exitCode: 1, stopReason: "aborted", stderrTail: "" });
		await handlers.get("agent_settled")?.({}, testCtx);
		busy = false;
		for (const job of [survivor, queued, completed]) {
			const message = await resultMessage(job.details.jobId);
			assert.deepEqual(message.options, { deliverAs: "nextTurn" }, "interrupted results wait for the user's next prompt");
		}
		// The next prompt carries them; a stop then acknowledges instead of repeating.
		await handlers.get("message_end")?.({ message: { role: "custom", ...(await resultMessage(completed.details.jobId)) } }, testCtx);
		assert.match((await halt({ jobId: completed.details.jobId })).content[0].text, /result was already sent to you as a message/);
		assert.equal(notices.filter(notice => notice.options.triggerTurn).length, wakeUps, "nothing restarts the parent after Esc");
		assert.equal(cards(survivor)[0].data.stopReason, "aborted"); assert.equal(cards(queued)[0].data.stopReason, "aborted");
		assert.equal(cards(completed)[0].data.status, "done", "keep earlier completed outcomes");
		assert.equal(runs.length, started, "queued jobs must be cancelled without starting");

		// An abort after the run's turns, during retry backoff or compaction, never reaches the run signal.
		await handlers.get("agent_start")?.({}, { ...testCtx, signal: new AbortController().signal });
		await handlers.get("agent_end")?.({}, testCtx);
		const late = await launch(), lateRun = runs.at(-1)!, ready = await launch();
		runs.at(-1)!.resolve(success);
		for (let i = 0; i < 100 && !cards(ready).length; i++) await sleep(10);
		await sleep(NOTIFY_HOLD_MS * 2);
		assert.ok(!notices.some(notice => notice.details.jobId === ready.details.jobId), "an idle session still settling does not wake the parent");
		await handlers.get("agent_settled")?.({ aborted: true }, testCtx);
		assert.equal(lateRun.input.signal?.aborted, true, "an aborted settle stops every child");
		for (const job of [late, ready]) assert.deepEqual((await resultMessage(job.details.jobId)).options, { deliverAs: "nextTurn" });
	} finally { await handlers.get("session_shutdown")?.(); }

	// Without a UI nothing wakes an idle parent: its run stays open and continues with each result.
	const headlessCtx: any = { ...testCtx, hasUI: false, isIdle: undefined,
		sessionManager: { getSessionId: () => "result-probe-headless", getSessionFile: () => undefined, getBranch: () => [] } };
	const settle = (entries: unknown[]) => headless.handlers.get("agent_before_settle")!({ entries }, headlessCtx);
	await headless.handlers.get("session_start")?.({}, headlessCtx);
	try {
		assert.equal(await settle([]), undefined, "no children: settle at once");
		const job = await headless.tools.get("delegate").execute("headless-1", { kind: "review", task: "Mock result contract" }, undefined, undefined, headlessCtx);
		for (let i = 0; i < 500 && !headless.runs.length; i++) await sleep(10);
		let settled = false;
		const kept = { type: "custom", customType: "kept" };
		const hold = settle([kept]).then((value: any) => { settled = true; return value; });
		await sleep(NOTIFY_HOLD_MS * 2);
		assert.equal(settled, false, "the run stays open while a child works");
		headless.runs[0].resolve(success);
		const continued = await hold;
		assert.equal(continued.continue, true);
		assert.equal(continued.entries.length, 2); assert.equal(continued.entries[0], kept);
		assert.equal(continued.entries[1].type, "custom_message"); assert.equal(continued.entries[1].customType, NOTIFY_CUSTOM_TYPE);
		assert.match(continued.entries[1].content, new RegExp(`^delegate ${job.details.jobId} done[\\s\\S]*Complete answer`));
		assert.equal(await settle([]), undefined, "every result delivered: settle");
		assert.equal(headless.notices.length, 0);

		// An interrupted run has no later turn: its held settle is released without continuing.
		const parent = new AbortController();
		await headless.handlers.get("agent_start")?.({}, { ...headlessCtx, signal: parent.signal });
		await headless.tools.get("delegate").execute("headless-2", { kind: "review", task: "Mock result contract" }, undefined, undefined, headlessCtx);
		for (let i = 0; i < 500 && headless.runs.length < 2; i++) await sleep(10);
		const interrupted = settle([]);
		await sleep(NOTIFY_HOLD_MS / 2);
		parent.abort();
		assert.equal(await Promise.race([interrupted, sleep(NOTIFY_HOLD_MS * 10).then(() => "held")]), undefined);
		// A run started before the dropped result's delivery must not be held on it forever.
		await headless.handlers.get("agent_start")?.({}, { ...headlessCtx, signal: new AbortController().signal });
		assert.equal(await Promise.race([settle([]), sleep(NOTIFY_HOLD_MS * 10).then(() => "held")]), undefined);
	} finally { await headless.handlers.get("session_shutdown")?.(); }
	return { terminalContracts: true, pendingContracts: true, headlessHold: true, notificationConsumption: true, parentInterrupt: true, wrapPreservation: true, finalizationProgress: true, noModelCalls: true };
}
