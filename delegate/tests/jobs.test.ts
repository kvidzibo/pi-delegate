import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChildResult } from "../../child-runtime/spawn.ts";
import { parseDelegateCall, parseStopCall, JobScheduler, type EnqueueInput, type JobRun } from "../jobs.ts";

const limits = { maxConcurrent: 4, maxLocalConcurrent: 1, maxQueued: 16 };
const ok: ChildResult = { text: "ok", exitCode: 0, stderrTail: "" };
const callConfig = { maxTaskChars: 20000, defaultTimeoutMs: 300000, maxTimeoutMs: 900000 };

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn: () => boolean, ms = 500): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (fn()) return;
		await sleep(5);
	}
	throw new Error("waitUntil timeout");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function runOk(delay = 15): JobRun {
	return async (_job, signal) => {
		await Promise.race([
			sleep(delay),
			new Promise<void>((_, reject) => {
				if (signal.aborted) {
					reject(new Error("aborted"));
					return;
				}
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
		]);
		if (signal.aborted) return { text: "", exitCode: 1, stderrTail: "", stopReason: "aborted" };
		return ok;
	};
}

function enq(
	input: Pick<EnqueueInput, "task" | "run"> & Partial<Omit<EnqueueInput, "task" | "run">>,
): EnqueueInput {
	return {
		kind: "recon",
		model: "local-qwen38/qwen38-q4km",
		local: true,
		timeoutMs: 5000,
		...input,
	};
}

function hosted(input: Pick<EnqueueInput, "task" | "run"> & Partial<Omit<EnqueueInput, "task" | "run">>): EnqueueInput {
	return enq({
		kind: "implement",
		model: "openai-codex/gpt-5.6-luna",
		local: false,
		...input,
	});
}

test("parse spawn and stop calls; retired job-control fields are refused", () => {
	assert.deepEqual(parseDelegateCall({ kind: "recon", task: "map files" }, callConfig), { kind: "recon", task: "map files" });
	// Some providers fill unused optional fields with null or blank strings.
	for (const cwd of [undefined, null, "", " \t\n"]) {
		assert.deepEqual(parseDelegateCall({ kind: "implement", task: "edit", cwd }, callConfig), { kind: "implement", task: "edit" });
	}
	assert.deepEqual(parseDelegateCall({ kind: "recon", task: "map", cwd: "sub" }, callConfig), { kind: "recon", task: "map", cwd: "sub" });
	assert.throws(() => parseDelegateCall({ kind: "recon" }, callConfig), /task is required/);
	for (const retired of [{ jobId: "d0001" }, { wrap: true }, { cancel: true }, { background: false }, { timeoutMs: 0 }]) {
		assert.throws(() => parseDelegateCall({ kind: "recon", task: "map", ...retired }, callConfig), /no longer supported.*delegate_stop/);
	}

	assert.deepEqual(parseStopCall({ jobId: " d0001 " }), { jobId: "d0001", kill: false });
	assert.deepEqual(parseStopCall({ jobId: "d0001", kill: null }), { jobId: "d0001", kill: false });
	assert.deepEqual(parseStopCall({ jobId: "d0001", kill: true }), { jobId: "d0001", kill: true });
	assert.throws(() => parseStopCall({ kill: true }), /jobId is required/);
	assert.throws(() => parseStopCall({ jobId: "d0001", kill: "yes" }), /kill must be boolean/);
});

test("model parameters are rejected for every role", () => {
	const calls = ["recon", "implement", "review", "oracle", "custom"].map(kind => ({ kind, task: "fixture" }));
	for (const call of calls) {
		for (const model of ["hosted/override", " ", "", null, undefined, 42]) {
			assert.throws(() => parseDelegateCall({ ...call, model }, callConfig), /model is not a supported parameter.*\/pi-delegate roles/);
		}
	}
});

test("activity snapshots are detached from the scheduler and other wait observers", async () => {
	const finish = deferred();
	let emit!: (event: unknown) => void;
	const scheduler = new JobScheduler(limits);
	const job = scheduler.enqueue(enq({ task: "isolated activity", run: async (_job, _signal, onEvent) => {
		emit = onEvent;
		await finish.promise;
		return ok;
	} }));
	try {
		emit({ type: "tool_execution_start", toolName: "read", toolCallId: "a", args: { path: "one" } });
		emit({ type: "tool_execution_end", toolName: "read", toolCallId: "a" });
		emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "b", args: { command: "two" } });
		for (const snap of [scheduler.get(job.id), scheduler.list()[0], scheduler.active()[0], await scheduler.wait(job.id, { timeoutMs: 0 })]) {
			snap.current!.name = "corrupted";
			snap.activity[0].args = "corrupted";
		}
		assert.equal(scheduler.get(job.id).current!.name, "bash");
		assert.equal(scheduler.get(job.id).activity[0].args, "one");
		const mutating = scheduler.wait(job.id, { onSnapshot: snap => {
			snap.activity[0].name = "corrupted";
			if (snap.current) snap.current.name = "corrupted";
			snap.status = "failed";
		} });
		const observed: ReturnType<JobScheduler["get"]>[] = [];
		const observing = scheduler.wait(job.id, { onSnapshot: snap => { observed.push(snap); } });
		emit({ type: "tool_execution_update", toolName: "bash", toolCallId: "b" });
		finish.resolve();
		const results = await Promise.all([mutating, observing]);
		for (const snap of results) assert.equal(snap.status, "done");
		for (const snap of [...observed, ...results]) {
			assert.equal(snap.activity[0].name, "read");
			if (snap.current) assert.equal(snap.current.name, "bash");
		}
	} finally {
		finish.resolve();
		await scheduler.shutdown();
	}
});

test("snapshots carry thinking presence while every raw delta updates hosted generation rate; finished jobs keep the average", async (t) => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	const finish = deferred();
	let emit!: (event: unknown) => void;
	const scheduler = new JobScheduler(limits);
	const job = scheduler.enqueue(hosted({ task: "phase only", run: async (_job, _signal, onEvent) => {
		emit = onEvent;
		await finish.promise;
		return ok;
	} }));
	const delta = (type: string, text: string) => emit({ type: "message_update", assistantMessageEvent: { type, delta: text } });
	try {
		delta("thinking_delta", "PRIVATE first");
		now = 2000;
		delta("thinking_delta", "PRIVATE second");
		let snap = scheduler.get(job.id);
		assert.equal(snap.thinking, true);
		assert.equal(snap.tg, "~tg 7.0/s", "unchanged phase must not skip token metering");
		assert.doesNotMatch(JSON.stringify(snap), /PRIVATE/);
		now = 3000;
		delta("text_delta", "answer");
		snap = scheduler.get(job.id);
		assert.equal(snap.thinking, undefined);
		assert.equal(snap.current?.name, "writing");
		assert.equal(snap.tg, "~tg 4.5/s");
		finish.resolve();
		await scheduler.wait(job.id);
		now = 60_000;
		assert.equal(scheduler.get(job.id).tg, "~tg 4.5/s", "finished rate must not decay with wall time");
	} finally {
		finish.resolve();
		await scheduler.wait(job.id);
		await scheduler.shutdown();
	}
});

test("ten local jobs never overlap with maxLocalConcurrent 1", async () => {
	let current = 0;
	let maxSeen = 0;
	const scheduler = new JobScheduler(limits);
	const run: JobRun = async () => {
		current += 1;
		maxSeen = Math.max(maxSeen, current);
		await sleep(20);
		current -= 1;
		return ok;
	};
	const ids: string[] = [];
	for (let i = 0; i < 10; i++) {
		ids.push(scheduler.enqueue(enq({ task: `t${i}`, run })).id);
	}
	assert.equal(scheduler.active().filter((job) => job.status === "running").length, 1);
	assert.equal(scheduler.active().filter((job) => job.status === "queued").length, 9);
	assert.ok(scheduler.active().some((job) => job.reason === "gpu"));
	await Promise.all(ids.map((id) => scheduler.wait(id)));
	assert.equal(maxSeen, 1);
	assert.equal(scheduler.active().length, 0);
});

test("hosted is not blocked by local gpu queue", async () => {
	const localGate = deferred();
	const hostedStarted = deferred();
	const scheduler = new JobScheduler({ ...limits, maxConcurrent: 3 });
	scheduler.enqueue(
		enq({
			task: "local",
			run: async () => {
				await localGate.promise;
				return ok;
			},
		}),
	);
	await waitUntil(() => scheduler.list().some((job) => job.local && job.status === "running"));
	scheduler.enqueue(enq({ task: "local-2", run: runOk(10) }));
	const hostedJob = scheduler.enqueue(
		hosted({
			task: "hosted",
			run: async () => {
				hostedStarted.resolve();
				await sleep(10);
				return ok;
			},
		}),
	);
	await hostedStarted.promise;
	const snap = scheduler.get(hostedJob.id);
	assert.equal(snap.status, "running");
	assert.equal(scheduler.list().filter((job) => job.status === "queued" && job.local)[0]?.reason, "gpu");
	localGate.resolve();
	await scheduler.wait(hostedJob.id);
	await scheduler.shutdown();
});

test("child run starts only after slot; timeout is not queue time", async () => {
	const starts: number[] = [];
	const gate = deferred();
	const scheduler = new JobScheduler(limits);
	scheduler.enqueue(
		enq({
			task: "first",
			run: async () => {
				starts.push(Date.now());
				await gate.promise;
				return ok;
			},
		}),
	);
	await waitUntil(() => starts.length === 1);
	const queuedAt = Date.now();
	const second = scheduler.enqueue(
		enq({
			task: "second",
			run: async () => {
				starts.push(Date.now());
				return ok;
			},
		}),
	);
	assert.equal(scheduler.get(second.id).status, "queued");
	await sleep(40);
	assert.equal(starts.length, 1);
	gate.resolve();
	await scheduler.wait(second.id);
	assert.equal(starts.length, 2);
	assert.ok(starts[1]! - queuedAt >= 30);
});

test("peek does not wait; wait timeout leaves job running", async () => {
	const gate = deferred();
	const scheduler = new JobScheduler(limits);
	const job = scheduler.enqueue(
		enq({
			task: "hold",
			run: async () => {
				await gate.promise;
				return ok;
			},
		}),
	);
	await waitUntil(() => scheduler.get(job.id).status === "running");
	const peeked = await scheduler.wait(job.id, { timeoutMs: 0 });
	assert.equal(peeked.status, "running");
	const timed = await scheduler.wait(job.id, { timeoutMs: 20 });
	assert.equal(timed.status, "running");
	gate.resolve();
	const done = await scheduler.wait(job.id);
	assert.equal(done.status, "done");
	assert.equal(done.answer, "ok");
});

test("maxQueued refuses extra waiting jobs", async () => {
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 2 });
	const gate = deferred();
	const run: JobRun = async () => {
		await gate.promise;
		return ok;
	};
	scheduler.enqueue(enq({ task: "run", run }));
	scheduler.enqueue(enq({ task: "q1", run }));
	scheduler.enqueue(enq({ task: "q2", run }));
	assert.throws(() => scheduler.enqueue(enq({ task: "q3", run })), /already queued/);
	gate.resolve();
	await scheduler.shutdown();
});

test("shutdown drops queue and aborts running", async () => {
	const scheduler = new JobScheduler(limits);
	const gate = deferred();
	let aborted = false;
	scheduler.enqueue(
		enq({
			task: "run",
			run: async (_job, signal) => {
				await Promise.race([
					gate.promise,
					new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => {
							aborted = true;
							resolve();
						});
					}),
				]);
				return { text: "", exitCode: 1, stderrTail: "", stopReason: "aborted" };
			},
		}),
	);
	await waitUntil(() => scheduler.list()[0]?.status === "running");
	const queued = scheduler.enqueue(enq({ task: "wait", run: runOk() }));
	await scheduler.shutdown();
	assert.equal(aborted, true);
	assert.equal(scheduler.get(queued.id).status, "failed");
	assert.equal(scheduler.get(queued.id).stopReason, "aborted");
	assert.throws(() => scheduler.enqueue(enq({ task: "late", run: runOk() })), /shutdown/);
});

test("fg abort cancels queued job", async () => {
	const scheduler = new JobScheduler(limits);
	const gate = deferred();
	scheduler.enqueue(
		enq({
			task: "hold",
			run: async () => {
				await gate.promise;
				return ok;
			},
		}),
	);
	const ac = new AbortController();
	const queued = scheduler.enqueue(enq({ task: "fg", run: runOk(), cancelOnAbort: ac.signal }));
	assert.equal(queued.status, "queued");
	ac.abort();
	await waitUntil(() => scheduler.get(queued.id).status === "failed");
	assert.equal(scheduler.get(queued.id).stopReason, "aborted");
	gate.resolve();
	await scheduler.shutdown();
});

test("collect wait abort does not kill a background job", async () => {
	const gate = deferred();
	const scheduler = new JobScheduler(limits);
	const job = scheduler.enqueue(
		enq({
			task: "bg",
			run: async () => {
				await gate.promise;
				return ok;
			},
		}),
	);
	await waitUntil(() => scheduler.get(job.id).status === "running");

	const already = new AbortController();
	already.abort();
	const peeked = await scheduler.wait(job.id, { signal: already.signal });
	assert.equal(peeked.status, "running");

	const ac = new AbortController();
	const waiting = scheduler.wait(job.id, { signal: ac.signal });
	ac.abort();
	assert.equal((await waiting).status, "running");
	assert.equal(scheduler.get(job.id).status, "running");

	gate.resolve();
	const done = await scheduler.wait(job.id);
	assert.equal(done.status, "done");
	await scheduler.shutdown();
});

test("fg abort kills a running local job; bg has no cancelOnAbort", async () => {
	const scheduler = new JobScheduler(limits);
	const ac = new AbortController();
	let sawAbort = false;
	const fg = scheduler.enqueue(
		enq({
			task: "fg-run",
			cancelOnAbort: ac.signal,
			run: async (_job, signal) => {
				await new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => {
						sawAbort = true;
						resolve();
					});
				});
				return { text: "", exitCode: 1, stderrTail: "", stopReason: "aborted" };
			},
		}),
	);
	await waitUntil(() => scheduler.get(fg.id).status === "running");
	ac.abort();
	await waitUntil(() => scheduler.get(fg.id).status === "failed");
	assert.equal(sawAbort, true);
	assert.equal(scheduler.get(fg.id).stopReason, "aborted");
	await scheduler.shutdown();
});

test("fg plus bg local never overlap", async () => {
	let current = 0;
	let maxSeen = 0;
	const scheduler = new JobScheduler(limits);
	const run: JobRun = async (_job, signal) => {
		current += 1;
		maxSeen = Math.max(maxSeen, current);
		await Promise.race([
			sleep(20),
			new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			}),
		]);
		current -= 1;
		return ok;
	};
	const fg = scheduler.enqueue(enq({ task: "fg", run, cancelOnAbort: new AbortController().signal }));
	const bg = scheduler.enqueue(enq({ task: "bg", run }));
	await Promise.all([scheduler.wait(fg.id), scheduler.wait(bg.id)]);
	assert.equal(maxSeen, 1);
	await scheduler.shutdown();
});

test("onChange throw still starts the next eligible job", async () => {
	let paints = 0;
	const hostedStarted = deferred();
	const localGate = deferred();
	const scheduler = new JobScheduler({
		...limits,
		maxConcurrent: 3,
		onChange: () => {
			paints += 1;
			if (paints === 1) throw new Error("widget boom");
		},
	});
	scheduler.enqueue(
		enq({
			task: "local",
			run: async () => {
				await localGate.promise;
				return ok;
			},
		}),
	);
	await waitUntil(() => scheduler.list().some((job) => job.status === "running"));
	const hostedJob = scheduler.enqueue(
		hosted({
			task: "hosted",
			run: async () => {
				hostedStarted.resolve();
				return ok;
			},
		}),
	);
	await hostedStarted.promise;
	assert.equal(scheduler.get(hostedJob.id).status === "running" || scheduler.get(hostedJob.id).status === "done", true);
	localGate.resolve();
	await scheduler.shutdown();
});

test("fg wait budget includes queue time", async () => {
	const gate = deferred();
	const scheduler = new JobScheduler(limits);
	scheduler.enqueue(
		enq({
			task: "hold",
			run: async () => {
				await gate.promise;
				return ok;
			},
		}),
	);
	const second = scheduler.enqueue(enq({ task: "queued", run: runOk() }));
	assert.equal(second.status, "queued");
	const timed = await scheduler.wait(second.id, { timeoutMs: 30 });
	assert.equal(timed.status, "queued");
	gate.resolve();
	await scheduler.shutdown();
});

test("wrap steers running job; queued wrap cancels", async () => {
	const gate = deferred();
	const scheduler = new JobScheduler(limits);
	let wrapped: string | undefined;
	let ready = false;
	const running = scheduler.enqueue(
		enq({
			task: "run",
			run: async (_job, _signal, _onEvent, onControl) => {
				onControl({
					wrap: (message) => {
						wrapped = message;
						return true;
					},
				});
				ready = true;
				await gate.promise;
				return ok;
			},
		}),
	);
	await waitUntil(() => ready);
	const queued = scheduler.enqueue(enq({ task: "later", run: runOk() }));
	const steered = scheduler.wrap(running.id, "wrap now");
	assert.equal(steered.wrapped, true);
	assert.equal(steered.status, "running");
	assert.equal(wrapped, "wrap now");
	const cancelled = scheduler.wrap(queued.id);
	assert.equal(cancelled.status, "failed");
	assert.equal(cancelled.stopReason, "aborted");
	gate.resolve();
	await scheduler.wait(running.id);
	await scheduler.shutdown();
});


test("hookSettled waits for the job's own completion hook, not others", async () => {
	const scheduler = new JobScheduler(limits);
	const slow = deferred(), fast = deferred();
	const hook = (gate: { promise: Promise<void> }) => async () => { await gate.promise; return { status: "succeeded" as const, durationMs: 1 }; };
	const other = scheduler.enqueue(hosted({ task: "other", run: runOk(), onComplete: hook(slow) }));
	const stopped = scheduler.enqueue(hosted({ task: "stopped", run: runOk(), onComplete: hook(fast) }));
	await scheduler.wait(other.id); await scheduler.wait(stopped.id);
	await scheduler.hookSettled("d-none");
	assert.equal(scheduler.get(stopped.id).completionHook?.status, "running");
	fast.resolve();
	await scheduler.hookSettled(stopped.id);
	assert.equal(scheduler.get(stopped.id).completionHook?.status, "succeeded");
	assert.equal(scheduler.get(other.id).completionHook?.status, "running");
	slow.resolve();
	await scheduler.shutdown();
});
