import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { Accounting } from "../accounting.ts";
import { JobScheduler } from "../jobs.ts";
import { infobar, latestRuns } from "../stats.ts";
import type { RunIdentity } from "../archive.ts";

const identity: RunIdentity = { parentSessionId: "parent-a", toolCallId: "call", kind: "recon", cwd: "/tmp", requestedModel: "local-qwen38/qwen38-q4km", thinking: "off", tools: ["read"] };
function setup(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "delegate-accounting-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const prompt = "prompt";
	const statuses: Array<string | undefined> = [];
	const notices: string[] = [];
	const ui = { setStatus: (key: string, text: string | undefined) => { assert.equal(key, "delegate-usage"); statuses.push(text); }, notify: (text: string) => { notices.push(text); } };
	return { root, prompt, ui, statuses, notices, accounting: new Accounting(root) };
}

test("session infobar updates live, counts final usage once, survives resume, resets on new and stays out of parent usage", async (t) => {
	const { root, prompt, ui, statuses, accounting } = setup(t);
	await accounting.activate("parent-a", ui);
	assert.equal(statuses.at(-1), undefined);
	const run = accounting.create(identity, "task", prompt);
	const message = { role: "assistant", timestamp: 123, provider: "local-qwen38", model: "qwen38-q4km", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } };
	const result = await accounting.run(run, "d0001", async (event) => {
		event({ type: "message_start", message });
		event({ type: "message_update", usage: { ...message.usage, output: 10 } });
		assert.equal(statuses.at(-1), "⑂ 110|100%", "incomplete live usage must not add a warning label");
		appendFileSync(run.paths.session, `${JSON.stringify({ type: "message", id: "a", message })}\n`);
		event({ type: "message_end", message }); event({ type: "agent_end", messages: [message] }); event({ type: "agent_settled" });
		return { text: "answer", exitCode: 0, stderrTail: "", stopReason: "stop" };
	});
	assert.equal("usage" in result, false, "do not mix child tokens into Pi's normal parent footer");
	assert.equal(statuses.at(-1), "⑂ 120|100%");
	accounting.terminal(run.data.runId, "d0001", { status: "done" });
	assert.equal(readFileSync(join(root, "usage.jsonl"), "utf8").trim().split("\n").length, 1);
	accounting.close(); assert.equal(statuses.at(-1), undefined);
	const resumed = new Accounting(root);
	await resumed.activate("parent-a", ui); assert.equal(statuses.at(-1), "⑂ 120|100%");
	await resumed.activate("parent-b", ui); assert.equal(statuses.at(-1), undefined, "zero totals remove the previously visible status slot");
	await resumed.activate("parent-a", ui); assert.equal(statuses.at(-1), "⑂ 120|100%");
	resumed.close();
});

test("shutdown and queued cancellation archive exactly once without background completion notices", async (t) => {
	const { prompt, ui, accounting, root } = setup(t);
	await accounting.activate("parent-a", ui);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 4, onSettled: (s) => accounting.terminal(s.archive?.runId, s.id, { status: s.failed ? "failed" : "done", stopReason: s.stopReason, exitCode: s.exitCode }) });
	for (let i = 0; i < 2; i++) {
		const run = accounting.create(identity, "task", prompt);
		scheduler.enqueue({ archive: { runId: run.data.runId, sessionFile: run.paths.session }, kind: "recon", model: identity.requestedModel, local: true, task: "task",
			run: (job, signal) => accounting.run(run, job.id, async () => new Promise((resolve) => {
				const finish = () => resolve({ text: "cancelled", exitCode: 143, stderrTail: "", stopReason: "aborted" });
				if (signal.aborted) finish(); else signal.addEventListener("abort", finish, { once: true });
			})),
		});
	}
	await scheduler.shutdown();
	const rows = readFileSync(join(root, "usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(rows.length, 2); assert.equal(rows.filter((r) => r.startedAt).length, 1);
	assert.equal(rows.every((r) => r.status === "failed"), true);
	assert.deepEqual((await accounting.summary("parent-a")).rows.map(row => row.status), ["failed", "failed"]);
	accounting.close();
});

test("unreadable archives stay out of the footer and count in the summary only when they may hide this session", async (t) => {
	const { root, prompt, ui, statuses, accounting } = setup(t);
	const other = accounting.create({ ...identity, parentSessionId: "other-parent" }, "task", prompt);
	accounting.terminal(other.data.runId, "d0001", { status: "failed", stopReason: "aborted" });
	const metadata = JSON.parse(readFileSync(other.paths.metadata, "utf8")); metadata.status = "broken";
	writeFileSync(other.paths.metadata, JSON.stringify(metadata));
	const reader = new Accounting(root); await reader.activate("parent-a", ui);
	assert.equal(statuses.at(-1), undefined);
	assert.equal((await reader.summary("parent-a")).warnings, undefined, "another session's broken record is not this session's gap");
	writeFileSync(other.paths.metadata, "not json");
	await reader.activate("parent-a", ui);
	assert.equal(statuses.at(-1), undefined);
	assert.equal((await reader.summary("parent-a")).warnings, 1, "an unattributable record may hide this session's runs");
	reader.close(); accounting.close();
});

test("reactivating while live preserves meter-backed records instead of replacing them with a disk clone", async (t) => {
	const { prompt, ui, statuses, accounting } = setup(t);
	await accounting.activate("parent-a", ui);
	const run = accounting.create(identity, "task", prompt);
	run.start("d0001"); run.observe({ type: "message_update", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } });
	await accounting.activate("parent-a", ui);
	assert.match(statuses.at(-1)!, /⑂ 120\|100%/);
	await run.finish({ status: "failed", stopReason: "aborted" });
	accounting.terminal(run.data.runId, "d0001", { status: "failed" });
	accounting.close();
});

test("queued recording failures are attached before terminal wait/collect snapshots", async (t) => {
	const { root, prompt, ui, accounting } = setup(t);
	await accounting.activate("parent-a", ui);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 2,
		onSettled: (s) => accounting.terminal(s.archive?.runId, s.id, { status: s.failed ? "failed" : "done", stopReason: s.stopReason, exitCode: s.exitCode }),
	});
	let release!: () => void;
	const blocking = scheduler.enqueue({ kind: "recon", model: identity.requestedModel, local: true, task: "block",
		run: () => new Promise((resolve) => { release = () => resolve({ text: "done", exitCode: 0, stderrTail: "", stopReason: "stop" }); }),
	});
	const run = accounting.create(identity, "task", prompt);
	const queued = scheduler.enqueue({ archive: { runId: run.data.runId, sessionFile: run.paths.session }, kind: "recon", model: identity.requestedModel, local: true, task: "task", run: async () => { throw new Error("must stay queued"); } });
	mkdirSync(join(root, "usage.jsonl")); scheduler.cancel(queued.id);
	assert.match(scheduler.get(queued.id).recordingError!, /recording incomplete/);
	assert.match((await scheduler.wait(queued.id)).recordingError!, /recording incomplete/);
	release(); await scheduler.wait(blocking.id); await scheduler.shutdown(); accounting.close();
});

test("rejection cancellation cause agrees with scheduler and archive, and is latched before finalization", async (t) => {
	const { root, prompt, accounting } = setup(t);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 2, onSettled: (s) => accounting.terminal(s.archive?.runId, s.id, { status: s.failed ? "failed" : "done", stopReason: s.stopReason, exitCode: s.exitCode }) });
	const run = accounting.create(identity, "task", prompt);
	const controller = new AbortController();
	const first = scheduler.enqueue({ archive: { runId: run.data.runId, sessionFile: run.paths.session }, kind: "recon", model: identity.requestedModel, local: true, task: "task", cancelOnAbort: controller.signal,
		run: (job, signal) => accounting.run(run, job.id, async () => { controller.abort(); throw new Error("runner rejected"); }, signal),
	});
	const snapshot = await scheduler.wait(first.id);
	const metadata = JSON.parse(readFileSync(run.paths.metadata, "utf8"));
	const ledger = readFileSync(join(root, "usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(snapshot.stopReason, "aborted");
	assert.equal(metadata.stopReason, snapshot.stopReason);
	assert.equal(ledger[0].stopReason, snapshot.stopReason);
	assert.equal(snapshot.answer, "runner rejected");

	const late = accounting.create(identity, "task", prompt);
	const originalFinish = late.finish.bind(late);
	let entered!: () => void;
	let release!: () => void;
	const reached = new Promise<void>((resolve) => { entered = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	late.finish = async (outcome) => { entered(); await gate; await originalFinish(outcome); };
	const abort = new AbortController();
	const second = scheduler.enqueue({ kind: "recon", model: identity.requestedModel, local: true, task: "late abort",
		cancelOnAbort: abort.signal, run: (job, signal) => accounting.run(late, job.id, async () => { throw new Error("earlier error"); }, signal),
	});
	await reached; abort.abort(); release();
	assert.equal((await scheduler.wait(second.id)).stopReason, "error");
	assert.equal(JSON.parse(readFileSync(late.paths.metadata, "utf8")).stopReason, "error");
	const rows = readFileSync(join(root, "usage.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
	assert.deepEqual(rows.map(row => row.stopReason), ["aborted", "error"]);
	await scheduler.shutdown(); accounting.close();
});

test("UI errors cannot turn successful work into failure or strand accounting", async (t) => {
	const { root, prompt, accounting } = setup(t);
	await accounting.activate("parent-a", { setStatus: () => { throw new Error("UI gone"); }, notify: () => { throw new Error("UI gone"); } });
	const run = accounting.create(identity, "task", prompt);
	const result = await accounting.run(run, "d0001", async () => ({ text: "answer", exitCode: 0, stderrTail: "", stopReason: "stop" }));
	assert.equal(result.text, "answer");
	assert.equal(JSON.parse(readFileSync(run.paths.metadata, "utf8")).status, "done");
	accounting.close();
});

test("footer counts each run once, keeps diagnostics out and separates local from hosted", async (t) => {
	const { accounting, prompt } = setup(t);
	const archive = accounting.create(identity, "task", prompt);
	const run = archive.data;
	run.status = "done";
	run.usage.local = { input: 100, output: 10, cacheRead: 5, cacheWrite: 0, total: 115 };
	run.usage.hosted = { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, total: 220 };
	assert.equal(infobar([run, run]), "⑂ 335|34%", "duplicate records never double count");
	assert.equal(infobar([{ ...run, usage: { ...run.usage, incomplete: true }, recordingError: "partial archive" }]), "⑂ 335|34%", "diagnostics stay out of the footer");
	assert.equal(infobar([{ ...run, usage: { ...run.usage, local: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }]), "⑂ 220", "hosted-only usage omits local count and separator");
	assert.equal(infobar([{ ...run, usage: { ...run.usage, local: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } } }]), "⑂ 221|<1%", "tiny positive local share does not appear as zero");
	const terminal = { ...run, revision: 10, status: "done" as const };
	const stale = { ...run, revision: 2, status: "running" as const };
	assert.deepEqual(latestRuns([terminal, stale]), [terminal], "an older revision must not regress a finalized record");
	accounting.terminal(run.runId, "d0001", { status: "failed", stopReason: "aborted" });
	accounting.close();
});
