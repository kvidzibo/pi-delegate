import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobSnapshot } from "../jobs.ts";
import {
	NOTIFY_CUSTOM_TYPE,
	NOTIFY_PREVIEW_MAX,
	NotifyGate,
	buildCheckInPayload,
	buildNotifyPayload,
	notifyPreview,
	paintNotify,
} from "../notify.ts";

function snap(over: Partial<JobSnapshot> = {}): JobSnapshot {
	return {
		id: "d0001",
		kind: "recon",
		model: "local-qwen38/qwen38-q4km",
		local: true,
		task: "map",
		status: "done",
		failed: false,
		activity: [],
		background: true,
		answer: "found files",
		...over,
	};
}

function fakeTimers(): {
	api: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (id: unknown) => void };
	flush: () => void;
	pending: number;
	delays: number[];
} {
	const queued: Array<{ id: number; fn: () => void; ms: number }> = [];
	let seq = 0;
	return {
		api: {
			setTimeout: (fn, ms) => {
				seq += 1;
				queued.push({ id: seq, fn, ms });
				return seq;
			},
			clearTimeout: (id) => {
				const idx = queued.findIndex((item) => item.id === id);
				if (idx >= 0) queued.splice(idx, 1);
			},
		},
		flush: () => {
			const next = queued.shift();
			next?.fn();
		},
		get pending() {
			return queued.length;
		},
		get delays() {
			return queued.map(item => item.ms);
		},
	};
}

test("the notice carries the whole answer; preview truncates and success display is false", () => {
	const long = "x".repeat(NOTIFY_PREVIEW_MAX + 20);
	const payload = buildNotifyPayload(snap({ answer: long }));
	assert.equal(payload.customType, NOTIFY_CUSTOM_TYPE);
	assert.equal(payload.display, false);
	assert.equal(payload.details.failed, false);
	assert.ok(payload.details.preview.endsWith("…"));
	assert.ok(payload.details.preview.length <= NOTIFY_PREVIEW_MAX);
	assert.match(payload.content, /^delegate d0001 done · recon → /);
	assert.ok(payload.content.includes(long));
	const cut = buildNotifyPayload(snap({ answer: "head\n\n[truncated 9 bytes]", archive: { runId: "r", sessionFile: "/archive/session.jsonl" },
		completionHook: { status: "succeeded", durationMs: 1, exitCode: 0 } }));
	assert.match(cut.content, /\[truncated 9 bytes\]\n\nFull session: \/archive\/session\.jsonl\n\nCompletion hook: succeeded/);
	// Small caps leave shorter or clipped markers; each still names the session.
	for (const answer of ["cause [truncated]", "[Responses truncated; see archived session.]\nlast", "[Responses truncated; see archiv"]) {
		assert.match(buildNotifyPayload(snap({ answer, archive: { runId: "r", sessionFile: "/archive/session.jsonl" } })).content, /\n\nFull session: \/archive\/session\.jsonl/);
	}
	assert.doesNotMatch(buildNotifyPayload(snap({ archive: { runId: "r", sessionFile: "/archive/session.jsonl" } })).content, /Full session/);
	assert.equal(notifyPreview({ answer: long }).length <= NOTIFY_PREVIEW_MAX, true);
});

test("failed payload is visible", () => {
	const payload = buildNotifyPayload(
		snap({ status: "failed", failed: true, stopReason: "error", answer: "boom" }),
	);
	assert.equal(payload.display, true);
	assert.equal(payload.details.failed, true);
	assert.match(payload.content, /failed \(error\)/);
});

test("exactly-once terminal notification after hold", () => {
	const sent: ReturnType<typeof buildNotifyPayload>[] = [];
	const timers = fakeTimers();
	const gate = new NotifyGate({
		holdMs: 200,
		send: (payload) => sent.push(payload),
		isLive: () => true,
		timers: timers.api,
	});
	const done = snap();
	gate.observe(done);
	gate.observe(done);
	assert.equal(sent.length, 0);
	assert.equal(timers.pending, 1);
	timers.flush();
	assert.equal(sent.length, 1);
	gate.observe(done);
	assert.equal(timers.pending, 0);
	assert.equal(sent.length, 1);
});

test("a consumed job sends no notice", () => {
	const sent: unknown[] = [];
	const timers = fakeTimers();
	const gate = new NotifyGate({
		send: (payload) => sent.push(payload),
		isLive: () => true,
		timers: timers.api,
	});
	gate.observe(snap());
	gate.consume("d0001");
	timers.flush();
	assert.equal(sent.length, 0);
	gate.observe(snap());
	assert.equal(timers.pending, 0);
});

test("busy parent defers send until idle", () => {
	const sent: unknown[] = [];
	const timers = fakeTimers();
	let busy = true;
	const gate = new NotifyGate({
		send: (payload) => sent.push(payload),
		isLive: () => true,
		isBusy: () => busy,
		timers: timers.api,
	});
	gate.observe(snap());
	timers.flush();
	assert.equal(sent.length, 0);
	assert.equal(timers.pending, 1);
	timers.flush();
	assert.equal(sent.length, 0);
	assert.equal(timers.pending, 1);
	busy = false;
	timers.flush();
	assert.equal(sent.length, 1);
	assert.equal(timers.pending, 0);
	gate.observe(snap());
	assert.equal(sent.length, 1);
});

test("a busy parent mid-run takes results at its next turn, check-ins wait until idle", () => {
	const sent: Array<[string, string]> = [];
	const timers = fakeTimers();
	const gate = new NotifyGate({ send: (payload, mode) => sent.push([payload.details.jobId, mode]), isLive: () => true,
		isBusy: () => true, canJoinTurn: () => true, current: id => snap({ id, status: "running" }), checkInMs: 1000, timers: timers.api });
	gate.observe(snap());
	gate.observe(snap({ id: "d0002", status: "running" }));
	timers.flush();
	assert.deepEqual(sent, [["d0001", "turn"]]);
	timers.flush();
	assert.deepEqual(sent, [["d0001", "turn"]], "the running job's check-in is deferred, not sent");
	assert.equal(timers.pending, 1);
});

test("a starting run or a boundary takes held results at once", () => {
	const sent: Array<[string, string]> = [];
	const timers = fakeTimers();
	let joinable = false;
	const gate = new NotifyGate({ send: (payload, mode) => sent.push([payload.details.jobId, mode]), isLive: () => true,
		isBusy: () => true, canJoinTurn: () => joinable, timers: timers.api });
	gate.observe(snap());
	gate.observe(snap({ id: "d0002" }));
	timers.flush();
	assert.deepEqual(sent, [], "held while the run starts");
	gate.flushHeld("start");
	assert.deepEqual([...sent].sort(), [["d0001", "start"], ["d0002", "start"]]);
	assert.equal(gate.hasPending(), false);
	gate.observe(snap({ id: "d0003" }));
	joinable = true;
	gate.flushHeld();
	assert.deepEqual(sent.at(-1), ["d0003", "turn"]);
});

test("consuming while the parent is busy suppresses the deferred notice", () => {
	const sent: unknown[] = [];
	const timers = fakeTimers();
	let busy = true;
	const gate = new NotifyGate({
		send: (payload) => sent.push(payload),
		isLive: () => true,
		isBusy: () => busy,
		timers: timers.api,
	});
	gate.observe(snap());
	timers.flush();
	assert.equal(sent.length, 0);
	assert.equal(timers.pending, 1);
	gate.consume("d0001");
	assert.equal(timers.pending, 0);
	busy = false;
	timers.flush();
	assert.equal(sent.length, 0);
	gate.observe(snap());
	assert.equal(timers.pending, 0);
});

test("an interrupted parent gets results silently and no check-ins", () => {
	const sent: Array<[string, string]> = [];
	const timers = fakeTimers();
	let busy = true;
	const gate = new NotifyGate({ send: (payload, mode) => sent.push([payload.details.jobId, mode]), isLive: () => true, isBusy: () => busy,
		current: () => snap({ status: "running" }), maxOutputBytes: 64, timers: timers.api });
	gate.observe(snap({ status: "running" }));
	gate.silence("d0001");
	assert.equal(gate.isSilenced("d0001"), true);
	assert.equal(timers.pending, 0);
	gate.observe(snap({ status: "running" }));
	assert.equal(timers.pending, 0);
	gate.observe(snap({ status: "failed", failed: true, stopReason: "aborted", answer: "Cancelled" }));
	timers.flush();
	assert.deepEqual(sent, [], "a run still unwinding or starting would miss a next-turn message");
	busy = false;
	timers.flush();
	assert.deepEqual(sent, [["d0001", "silent"]]);
	assert.match(buildNotifyPayload(snap({ answer: "x".repeat(200) }), 64).content, /\[truncated \d+ bytes\]/);
});

test("isBusy throw still sends", () => {
	const sent: unknown[] = [];
	const timers = fakeTimers();
	const gate = new NotifyGate({
		send: (payload) => sent.push(payload),
		isLive: () => true,
		isBusy: () => {
			throw new Error("ctx gone");
		},
		timers: timers.api,
	});
	gate.observe(snap());
	timers.flush();
	assert.equal(sent.length, 1);
});

test("the result waits for a running completion hook", () => {
	const sent: ReturnType<typeof buildNotifyPayload>[] = [];
	const timers = fakeTimers();
	const gate = new NotifyGate({ send: (payload) => sent.push(payload), isLive: () => true, timers: timers.api });
	gate.observe(snap({ completionHook: { status: "running", durationMs: 0 } }));
	assert.equal(timers.pending, 0);
	assert.equal(gate.hasPending(), false);
	gate.observe(snap({ completionHook: { status: "failed", durationMs: 1, exitCode: 2 } }));
	assert.equal(gate.hasPending(), true);
	timers.flush();
	assert.match(sent[0].content, /Completion hook: failed \(exit 2\)/);
});

test("an idle parent is checked in on a running child, sooner after a wrap-up request", () => {
	const sent: ReturnType<typeof buildNotifyPayload>[] = [];
	const timers = fakeTimers();
	let busy = false;
	let current = snap({ status: "running", answer: undefined, startedAt: 0, quietForMs: 4000,
		activity: [{ mark: "✓", name: "read", args: "a.ts" }], current: { mark: "…", name: "bash", args: "npm test" } });
	const gate = new NotifyGate({ send: (payload) => sent.push(payload), isLive: () => true, isBusy: () => busy,
		current: () => current, checkInMs: 300, wrapCheckInMs: 60, holdMs: 2, timers: timers.api });
	gate.observe({ ...current, status: "queued", startedAt: undefined });
	assert.deepEqual(timers.delays, [], "queue time is not child runtime");
	gate.observe(current);
	gate.observe(current);
	assert.deepEqual(timers.delays, [300]);
	assert.equal(gate.hasPending(), false);

	busy = true;
	timers.flush();
	assert.equal(sent.length, 0);
	assert.deepEqual(timers.delays, [2]);
	busy = false;
	timers.flush();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].display, false);
	assert.equal(sent[0].content, buildCheckInPayload(current).content);
	assert.equal(buildCheckInPayload(current, 605_000).content,
		"delegate d0001 running 10m 5s · recon · quiet 4s\n✓ read a.ts\ncurrent: bash npm test\nResults cannot arrive mid-response. If no independent work remains, end your turn now with a brief status. The result resumes you automatically.\nUse delegate_stop only to wrap up or cancel.");
	assert.deepEqual(timers.delays, [300]);

	current = { ...current, wrapped: true };
	gate.observe(current);
	gate.observe(current);
	assert.deepEqual(timers.delays, [60]);
	timers.flush();
	assert.match(sent[1].content, /Wrap-up requested/);
	assert.deepEqual(timers.delays, [60]);

	current = snap();
	gate.observe(current);
	assert.deepEqual(timers.delays, [2]);
	timers.flush();
	assert.equal(sent.length, 3);
	assert.equal(timers.pending, 0);

	gate.observe(snap({ id: "d0002", status: "running" }));
	gate.consume("d0002");
	assert.equal(timers.pending, 0);
});

test("noninteractive and shutdown suppress send", () => {
	const sent: unknown[] = [];
	const timers = fakeTimers();
	let live = false;
	const gate = new NotifyGate({
		send: (payload) => sent.push(payload),
		isLive: () => live,
		timers: timers.api,
	});
	gate.observe(snap());
	assert.equal(timers.pending, 0);

	live = true;
	gate.observe(snap({ id: "d0002" }));
	assert.equal(timers.pending, 1);
	live = false;
	gate.shutdown();
	assert.equal(timers.pending, 0);
	timers.flush();
	assert.equal(sent.length, 0);
});

test("send throw is isolated", () => {
	const timers = fakeTimers();
	const gate = new NotifyGate({
		send: () => {
			throw new Error("stale session");
		},
		isLive: () => true,
		timers: timers.api,
	});
	gate.observe(snap());
	timers.flush();
});

test("paintNotify marks failure", () => {
	const theme = {
		fg: (_key: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
	};
	const line = paintNotify(
		theme,
		{ jobId: "d0001", kind: "recon", model: "m", status: "failed", failed: true, preview: "boom" },
		true,
	);
	assert.match(line, /✗/);
	assert.match(line, /d0001/);
	assert.match(line, /boom/);
});
