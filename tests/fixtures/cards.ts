import assert from "node:assert/strict";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { parseDelegateCall, parseStopCall } from "../../delegate/jobs.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import delegate from "../../delegate/index.ts";
import { withRoleModels } from "./capabilities.ts";
import { CARD_STATE_TYPE } from "../../delegate/cards.ts";
import type { RunChildInput } from "../../delegate/spawn.ts";
import type { ChildResult } from "../../child-runtime/spawn.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, italic: (text: string) => text };
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const success: ChildResult = { text: "**Review complete.**\n\nNo important findings.\n\nMore detail.\nLast detail.", model: "xai/grok-4.6", exitCode: 0, stderrTail: "" };
const cancelledOutput = "Task response (assistant 7):\n[No assistant text]\n\nWrap-up 1 (assistant 13):\n[No assistant text]";

export async function cardProbe(pi: ExtensionAPI, ctx: ExtensionCommandContext) {
	const entries: any[] = [];
	const runs: Array<{ input: RunChildInput; resolve: (result: ChildResult) => void }> = [];
	let failPersistence = false;
	const make = () => {
		let tool: any, stop: any; const handlers = new Map<string, Function>();
		withRoleModels({ review: "xai/grok-4.6", recon: "local-qwen38/qwen38-q4km" }, () => delegate({ ...pi, registerTool: (t: any) => { if (t.name === "delegate") tool = t; else stop = t; }, registerCommand: () => {}, registerMessageRenderer: () => {},
			on: (name: string, fn: Function) => handlers.set(name, fn),
			appendEntry: (customType: string, data: any) => { if (failPersistence) throw new Error("disk error"); entries.push({ type: "custom", customType, data }); },
			sendMessage: () => { throw new Error("busy parent should not notify"); },
		} as unknown as ExtensionAPI, (input) => new Promise((resolve) => {
			runs.push({ input, resolve });
			input.signal?.addEventListener("abort", () => resolve({ text: cancelledOutput, exitCode: 1, stopReason: "aborted", stderrTail: "" }), { once: true });
		})));
		return { tool, stop, handlers };
	};
	const testCtx: any = { ...ctx, isIdle: () => false, hasUI: true,
		ui: { ...ctx.ui, setWidget: () => {}, setStatus: () => {}, notify: () => {} },
		sessionManager: { getSessionId: () => "card-probe", getSessionFile: () => undefined, getBranch: () => entries },
	};
	const first = make(); await first.handlers.get("session_start")?.({}, testCtx);
	assert.equal(first.tool.renderShell, "self", "background receipts must not inherit a success-green shell");
	const callConfig = { maxTaskChars: 20000 };
	const validate = (tool: any, args: any) => validateToolArguments(tool, { type: "toolCall", id: "empty-args", name: tool.name, arguments: args });
	// Some providers fill unused optional fields with null or blank strings: admit them at the schema boundary too.
	for (const empty of [null, "", " \t\n"]) {
		assert.deepEqual(parseDelegateCall(validate(first.tool, { kind: "review", task: "Review", cwd: empty }), callConfig), { kind: "review", task: "Review" });
		assert.deepEqual(parseStopCall(validate(first.stop, { jobId: "d0001", kill: empty })), { jobId: "d0001", kill: false });
		assert.throws(() => parseDelegateCall({ kind: "review", task: empty }, callConfig), /task is required/);
	}
	for (const args of [{ kind: "review" }, { task: "Review" }, { kind: "review", task: "Review", cwd: {} }]) assert.throws(() => validate(first.tool, args));
	for (const args of [{}, { jobId: "d0001", kill: "nope" }, { jobId: "d0001", kill: {} }]) assert.throws(() => validate(first.stop, args));
	const rows = new Map<string, any>();
	const row = (tool: any, id: string, args: object) => {
		let invalidations = 0;
		const context: any = { toolCallId: id, args, state: {}, expanded: false, isPartial: true, isError: false, invalidate: () => { invalidations++; } };
		let result: any;
		const render = (width = 100) => {
			const header = tool.renderCall(args, theme, context);
			const body = result ? tool.renderResult(result, { expanded: context.expanded, isPartial: context.isPartial }, theme, context) : undefined;
			const lines = [...header.render(width), ...(body?.render(width) ?? [])];
			assert.ok(lines.every((s: string) => visibleWidth(s) <= width), `row exceeds width ${width}`);
			return plain(lines.join("\n"));
		};
		const update = (next: any, partial = true) => { result = next; context.isPartial = partial; context.isError = next.details?.ok === false; render(); };
		const api = { render, update, context, invalidations: () => invalidations };
		rows.set(id, api); return api;
	};
	// Saved-response cards from sessions recorded before 0.44 wrap a bounded task preview without duplicating completion or exposing paths.
	const savedTask = "Read-only test mapping for Electron inline task-row actions implementation. Scope /tmp/pinote-inline-actions/electron/tests/e2e.mjs and related tests. Include 界面 checks.";
	const responseFile = "/tmp/pi-delegate-result-example/response.json";
	const savedAnswer = `Response saved to: ${responseFile}`;
	const saved = row(first.tool, "saved-response", { kind: "recon", task: savedTask });
	const savedResult = { details: { ok: true, status: "done", kind: "recon", jobId: "d0000", task: savedTask,
		model: "openai-codex/gpt-6.1-terra", reasoning: "low", speed: "fast", durationMs: 22000, responseFile, answer: savedAnswer },
		content: [{ type: "text", text: savedAnswer }] };
	saved.update(savedResult, false);
	const compact = saved.render(80);
	assert.match(compact.split("\n")[0], /Terra · low · fast · 22s/, "requested speed shows in the card header");
	assert.equal((compact.match(/Finished/g) ?? []).length, 1);
	assert.match(compact, /Finished/);
	assert.doesNotMatch(compact, /Worker finished|task unverified|Response saved to:|pi-delegate-result-example/);
	assert.match(compact, /Response saved to file/);
	const taskStart = compact.split("\n").findIndex(line => line.startsWith("Task:"));
	assert.ok(compact.split("\n")[taskStart + 1].endsWith("…"), "two-line task preview must signal omitted text");
	assert.ok(compact.split("\n")[taskStart + 1].includes("Scope"), "task must wrap beyond the first line");
	for (const expanded of [false, true]) {
		saved.context.expanded = expanded;
		for (const width of [1, 2, 8, 16, 40, 80, 160]) saved.render(width);
	}
	const full = saved.render(300);
	assert.ok(full.includes(savedTask));
	assert.ok(full.includes(savedAnswer));
	assert.match(full, /○ Finished/);
	assert.equal(savedResult.details.answer, savedAnswer, "rendering must not rewrite collected evidence");
	saved.context.expanded = false;
	saved.update({ ...savedResult, details: { ...savedResult.details, answer: "A report with additional evidence" } }, false);
	assert.match(saved.render(80), /A report with additional evidence/, "responseFile must not hide other report text");
	const jsonAnswer = '{\n  "scope": "Reviewed the\\nfull diff",\n  "findings": [],\n  "checks": [{ "command": "npm test" }],\n  "id": 9007199254740993,\n  "verdict": "**approve**"\n}';
	saved.update({ ...savedResult, details: { ...savedResult.details, answer: jsonAnswer } }, false);
	const jsonCard = saved.render(80);
	for (const line of ["scope: Reviewed the full diff", "findings: none", "checks: 1 item", "id: 9007199254740993", "verdict: **approve**"]) assert.ok(jsonCard.includes(line), line);
	assert.doesNotMatch(jsonCard, /[{}"]|more lines/, "JSON results preview as fields");
	saved.context.expanded = true;
	assert.ok(saved.render(80).includes('"verdict": "**approve**"'), "expanded cards keep the exact JSON");
	saved.context.expanded = false;
	saved.update({ ...savedResult, details: { ...savedResult.details, ok: false, status: "failed", stopReason: "error", answer: "Could not save response" } }, false);
	assert.match(saved.render(80), /Could not save response/);

	// Unconfigured roles may arrive before validation or survive in saved results.
	for (const kind of ["verify", "removed-role", "constructor"]) {
		const args = { kind, task: "Unknown role" };
		const rejected = row(first.tool, `unknown-${kind}`, args);
		assert.match(rejected.render(), new RegExp(kind));
		const error = await first.tool.execute(`unknown-${kind}`, args, undefined, undefined, testCtx);
		rejected.update(error, false);
		assert.match(rejected.render(), /unknown role/);
		const historical = row(first.tool, `saved-${kind}`, {});
		historical.update({ details: { kind, status: "done", answer: "Archived answer" } }, false);
		for (const expanded of [false, true]) {
			historical.context.expanded = expanded;
			assert.match(historical.render(), /Archived answer/);
			assert.doesNotMatch(historical.render(), /effort/, "legacy cards must not invent a thinking level");
			for (const width of [1, 16, 80]) historical.render(width);
		}
		historical.update({ details: { kind, model: "archive/original-model", status: "done" } }, false);
		assert.match(historical.render(), /archive\/original-model/);
	}
	assert.equal(runs.length, 0, "unknown roles must never dispatch a child");
	for (const model of [undefined, null, "", " \t\n", "hosted/override"]) {
		const rejected = await first.tool.execute("removed-model", { kind: "review", task: "Review", model }, undefined, undefined, testCtx);
		assert.equal(rejected.details.ok, false);
		assert.match(rejected.content[0].text, /model/);
	}
	assert.equal(runs.length, 0, "own model properties must be rejected before child dispatch");
	const untilRun = async (ready: () => boolean) => {
		for (let i = 0; i < 500 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10));
		assert.ok(ready(), "expected child dispatch after asynchronous review preparation");
	};
	const launch = async (tool: any, id: string, options: object = {}) => {
		const args = { kind: "review", task: "Review timeout and abort handling", ...options };
		const r = row(tool, id, args);
		const result = await tool.execute(id, args, undefined, (r: any) => rows.get(id).update(r), testCtx);
		r.update(result, false);
		if (result.details.status === "running") await untilRun(() => runs.some(run => run.input.sessionFile === result.details.sessionFile));
		entries.push({ type: "message", message: { role: "toolResult", toolName: "delegate", toolCallId: id, details: result.details } });
		return { row: r, result };
	};
	/** Children report through their origin row: wait for the terminal state recorded for it. */
	const finished = async (id: string) => {
		const find = () => entries.findLast((e) => e.customType === CARD_STATE_TYPE && e.data.originToolCallId === id)?.data;
		for (let attempt = 0; attempt < 200 && !find(); attempt++) await new Promise((r) => setTimeout(r, 5));
		assert.ok(find(), `expected a terminal card for ${id}`);
		return find();
	};
	// A dead progress observer must not hide an accepted job or strand its archive.
	for (const throwAt of [1, 2]) {
		let updates = 0;
		const beforeRuns = runs.length;
		const accepted = await first.tool.execute(`throwing-${throwAt}`, {
			kind: "review", task: "mock observer",
		}, undefined, () => { if (++updates === throwAt) throw new Error("dead observer"); }, testCtx);
		assert.equal(accepted.details.ok, true);
		assert.ok(accepted.details.jobId);
		await untilRun(() => runs.length === beforeRuns + 1);
		assert.equal(runs.length, beforeRuns + 1);
		runs.at(-1)!.resolve(success);
		const done = await finished(`throwing-${throwAt}`);
		assert.equal(done.ok, true);
		assert.match(done.answer, /Review complete/);
	}
	for (const cwd of [null, "", " \t"]) {
		const id = `empty-cwd-${String(cwd)}`;
		const spawned = await launch(first.tool, id, { cwd });
		assert.match(spawned.row.render(), /accepted — card pinned above editor/);
		runs.at(-1)!.resolve(success);
		await finished(id);
		assert.match(spawned.row.render(), /Task: Review timeout and abort handling/);
		assert.match(spawned.row.render(), /Review complete/);
	}
	// Job-control rows from sessions recorded before 0.44 used jobId on delegate itself.
	for (const field of ["cancel", "wrap"]) {
		const pending = row(first.tool, `empty-${field}`, { jobId: "dffff", [field]: " \t" });
		assert.match(pending.render(), /waiting/);
		assert.doesNotMatch(pending.render(), /cancelling|wrapping up/);
	}
	const completedBeforeOriginal = entries.filter((e) => e.customType === CARD_STATE_TYPE).length;
	const original = await launch(first.tool, "origin", { cwd: null });
	const jobId = original.result.details.jobId;
	assert.match(original.row.render(), /accepted — card pinned above editor/);
	assert.doesNotMatch(original.row.render(), /Task:|grok-4.6/, "the full active card belongs in the pinned widget, not a duplicate transcript card");
	const child = runs.at(-1)!;
	assert.equal(original.result.details.reasoning, child.input.thinking);
	child.input.onEvent?.({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "SECRET raw **File/line:** reasoning" } });
	assert.doesNotMatch(original.row.render(), /SECRET|File\/line/);
	child.input.onEvent?.({ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "cat > /tmp/test.mjs << 'EOF'" } });
	assert.doesNotMatch(original.row.render(), /executing command/, "live activity must not mutate transcript history");
	child.input.onEvent?.({ type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: true });
	assert.doesNotMatch(original.row.render(), /test.mjs/);
	// Check receipts from sessions recorded before 0.44 still render, frozen at their check.
	const peekArgs = { jobId, timeoutMs: 0 };
	const peekRow = row(first.tool, "peek", peekArgs);
	const peek = { details: { ...original.result.details, callType: "collect", operation: "peek", elapsedMs: 1000,
		pending: true, terminal: false, background: true, quietForMs: 4, checkedAt: Date.now() } }; // fields older versions recorded
	peekRow.update(peek, false);
	assert.match(peekRow.render(), /grok-4\.6 · \w+ · \d+s · checked · running at check/);
	const frozenCheck = peekRow.render(200);
	const timedRow = row(first.tool, "timed-check", peekArgs);
	timedRow.update({ details: { ...peek.details, elapsedMs: 192000, sincePreviousCheckMs: 60000 } }, false);
	assert.match(timedRow.render(200), /3m 12s · checked · running at check · since previous check 1m 0s/);
	for (const width of [1, 16, 80, 120]) timedRow.render(width);
	assert.equal(peekRow.render(200), frozenCheck, "later checks cannot change a frozen receipt");
	assert.match(peekRow.render(), /review · ● Running · grok-4\.6/);
	assert.doesNotMatch(peekRow.render(), /test.mjs|Task:/);
	const before = original.row.invalidations();
	child.resolve(success);
	// Wait through the real scheduler/accounting, but do not collect through the tool yet.
	for (let attempt = 0; attempt < 100 && !entries.some((e) => e.customType === CARD_STATE_TYPE && e.data.originToolCallId === "origin"); attempt++) await new Promise((r) => setTimeout(r, 5));
	assert.equal(entries.filter((e) => e.customType === CARD_STATE_TYPE).length, completedBeforeOriginal + 1);
	assert.ok(original.row.invalidations() > before, "returned spawn must be invalidated at completion without a collect call");
	original.row.context.state.delegateResult.details.tg = "~tg 10.0/s"; // live rate from an earlier receipt
	const completed = original.row.render();
	assert.match(completed, /○ Finished/); assert.match(completed, /Review complete/);
	assert.match(completed.split("\n")[0], /grok-4\.6 · \w+ · \d+s$/, "completed compact headers keep frozen archive duration");
	assert.doesNotMatch(completed, /effort|Duration:/);
	assert.match(completed, /\+\d+ more lines/);
	assert.match(completed, /Task: Review timeout and abort handling/);
	assert.ok(completed.includes(`grok-4.6 · ${child.input.thinking}`));
	assert.doesNotMatch(completed, /xai\//);
	assert.equal((completed.match(/grok-4.6/g) ?? []).length, 1);
	assert.doesNotMatch(completed, /Running|\*\*|test.mjs|Last detail/);
	original.row.context.expanded = true;
	assert.match(original.row.render(), /Last detail/); assert.match(original.row.render(), /✗ bash/);
	assert.match(original.row.render(), /Session:/);
	assert.ok(original.row.render().includes(` · ${child.input.thinking} · `));
	assert.match(original.row.render(), /xai\/grok-4\.6/);
	for (const width of [1, 2, 8, 16, 80]) original.row.render(width);
	const collectArgs = { jobId }; const collectRow = row(first.tool, "collect", collectArgs);
	collectRow.update({ details: { ...(await finished("origin")), callType: "collect", operation: "wait" } }, false);
	assert.match(collectRow.render(), /review · ○ Finished · grok-4\.6/);
	assert.match(collectRow.render(), /result collected/); assert.doesNotMatch(collectRow.render(), /Review complete|test.mjs/);
	assert.equal(entries.filter((e) => e.customType === CARD_STATE_TYPE).length, completedBeforeOriginal + 1);
	await first.handlers.get("session_shutdown")?.();

	const restored = make(); await restored.handlers.get("session_start")?.({}, testCtx);
	const oldRow = row(restored.tool, "origin", { kind: "review", task: "Review timeout and abort handling" }); oldRow.update(original.result, false);
	assert.match(oldRow.render(), /○ Finished/); assert.doesNotMatch(oldRow.render(), /Running/);
	assert.ok(oldRow.render().includes(` · ${child.input.thinking} · `));
	for (const id of ["seed-1", "seed-2", "seed-3", "seed-4", "seed-5"]) {
		const seed = await launch(restored.tool, id);
		runs.at(-1)!.resolve(success);
		await finished(id);
	}
	const local = { kind: "recon" };
	const next = await launch(restored.tool, "new-origin", local);
	assert.equal(next.result.details.jobId, jobId, "fixture must exercise reused short job IDs");
	assert.match(oldRow.render(), /○ Finished/); assert.match(next.row.render(), /accepted — card pinned above editor/);
	runs.at(-1)!.input.onEvent?.({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "delegate/jobs.ts" } });
	runs.at(-1)!.input.onEvent?.({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read" });
	const cancelledArgs = { jobId, kill: true }; const cancelledRow = row(restored.stop, "cancel", cancelledArgs);
	const cancelled = await restored.stop.execute("cancel", cancelledArgs, undefined, undefined, testCtx); cancelledRow.update(cancelled, false);
	assert.match(next.row.render(), /Cancelled/);
	const receipt = cancelledRow.render(160);
	assert.ok(receipt.includes(`${jobId} · recon · ○ Cancelled · Qwen · ${next.result.details.reasoning} · `));
	assert.match(receipt.split("\n")[0], / · \d+s · cancelled$/);
	assert.doesNotMatch(receipt, /local-qwen38/, "compact receipts omit full model details");
	assert.match(receipt, /Task: Review timeout and abort handling/);
	assert.match(receipt, /Last recorded tool: ✓ read\s+delegate\/jobs.ts/);
	assert.doesNotMatch(receipt, /failure collected|Task response|No assistant text/);
	assert.doesNotMatch(next.row.render(), /Task response|No assistant text/);
	assert.equal(cancelled.details.ok, false);
	assert.equal(cancelled.details.answer, cancelledOutput, "the display must not rewrite the collected evidence");
	cancelledRow.context.expanded = true;
	assert.match(cancelledRow.render(), /Task response \(assistant 7\)/);
	assert.match(cancelledRow.render(), /No assistant text/);
	assert.match(cancelledRow.render(), /Recent tools.*\n✓ read\s+delegate\/jobs.ts/);
	assert.match(cancelledRow.render(), /Session:/);
	for (const expanded of [false, true]) {
		cancelledRow.context.expanded = expanded;
		for (const width of [1, 2, 8, 16, 80]) cancelledRow.render(width);
	}

	// Queued jobs have no child answer: cancel/wrap must still preserve their stop reason.
	const blocker = await launch(restored.tool, "blocker", local);
	const failedCards: Array<{ id: string; row: any; result: any }> = [];
	for (const action of ["cancel", "wrap"]) {
		const id = `queued-${action}`;
		const queued = await launch(restored.tool, id, local);
		assert.match(queued.row.render(), /accepted — card pinned above editor/);
		const stopped = await restored.stop.execute(`${id}-control`, { jobId: queued.result.details.jobId, kill: action === "cancel" }, undefined, undefined, testCtx);
		assert.equal(stopped.details.ok, false);
		assert.match(queued.row.render(), /Cancelled/);
		assert.match(queued.row.render().split("\n")[0], / · 0s$/, "cancellation before start has zero runtime");
		assert.doesNotMatch(queued.row.render(), /no error details/);
		queued.row.context.expanded = true;
		assert.match(queued.row.render(), /aborted/);
		failedCards.push({ id, ...queued });
	}
	for (const [id, stderrTail, stopReason] of [["stderr-only", "Provider connection refused", "error"], ["reason-only", "", "hard_timeout"]]) {
		const failed = await launch(restored.tool, id);
		runs.at(-1)!.resolve({ text: "", stderrTail, stopReason, exitCode: 1 });
		for (let attempt = 0; attempt < 100 && !entries.some((e) => e.customType === CARD_STATE_TYPE && e.data.originToolCallId === id); attempt++) await new Promise((r) => setTimeout(r, 5));
		assert.ok(failed.row.render().includes(stderrTail || stopReason));
		assert.doesNotMatch(failed.row.render(), /no error details/);
		failedCards.push({ id, ...failed });
	}
	// A wrap-up request on a running job returns a compact receipt.
	const wrapArgs = { jobId: blocker.result.details.jobId };
	const wrapRow = row(restored.stop, "running-wrap", wrapArgs);
	assert.match(wrapRow.render(), /wrapping up/);
	wrapRow.update(await restored.stop.execute("running-wrap", wrapArgs, undefined, undefined, testCtx), false);
	assert.match(wrapRow.render(), /wrap requested/);
	assert.doesNotMatch(wrapRow.render(), /Task:|grok|Recent tools/);

	// A failed persistence observer must not change outcomes or suppress accounting.
	failPersistence = true;
	const noSave = await launch(restored.tool, "no-save"); runs.at(-1)!.resolve(success);
	for (let attempt = 0; attempt < 200 && !/Finished/.test(noSave.row.render()); attempt++) await new Promise((r) => setTimeout(r, 5));
	assert.match(noSave.row.render(), /○ Finished/);
	assert.match(noSave.row.render(), /Could not save delegate display state/);
	failPersistence = false;
	await restored.handlers.get("session_shutdown")?.();
	const unfinished = { ...original.result.details, originToolCallId: "unfinished-history", status: "running",
		activity: [{ mark: "✓", name: "read", args: "recorded-file.ts" }], current: { mark: "→", name: "bash", args: "unfinished-command" } };
	entries.push({ type: "message", message: { role: "toolResult", toolName: "delegate", details: unfinished } });
	const reloaded = make(); await reloaded.handlers.get("session_start")?.({}, testCtx);
	const historical = row(reloaded.tool, "unfinished-history", original.row.context.args);
	historical.update({ details: unfinished }, false); historical.context.expanded = true;
	assert.match(historical.render(), /Historical job — live status unavailable/);
	assert.match(historical.render(), /✓ read.*recorded-file.ts/, "restored history retains recorded tools; only live cards suppress activity");
	assert.doesNotMatch(historical.render(), /unfinished-command/);
	for (const failed of failedCards) {
		const r = row(reloaded.tool, failed.id, failed.row.context.args); r.update(failed.result, false);
		assert.match(r.render(), /Cancelled|Failed/);
		assert.doesNotMatch(r.render(), /no error details|live status unavailable/);
		if (failed.id.startsWith("queued-")) r.context.expanded = true;
		assert.match(r.render(), /aborted|Provider connection refused|hard_timeout/);
	}
	const branchRow = row(reloaded.tool, "origin", original.row.context.args); branchRow.update(original.result, false);
	await reloaded.handlers.get("session_tree")?.({}, { ...testCtx, sessionManager: { ...testCtx.sessionManager, getBranch: () => [] } });
	assert.match(branchRow.render(), /Historical job — live status unavailable/);
	await reloaded.handlers.get("session_tree")?.({}, testCtx);
	assert.match(branchRow.render(), /○ Finished/);
	await reloaded.handlers.get("session_shutdown")?.();
	return { liveCard: true, receipts: true, previews: true, restoration: true, cancellation: true, emptyFailures: true, noModelCalls: true };
}
