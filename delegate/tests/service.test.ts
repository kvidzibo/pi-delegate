import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Accounting } from "../accounting.ts";
import type { AgentConfig } from "../config.ts";
import { JobScheduler } from "../jobs.ts";
import { agentPrompt, enqueueDelegate, signedInSpeed } from "../service.ts";
import { buildNotifyPayload } from "../notify.ts";
import { formatTg } from "../tg.ts";

test("role response policy is snapshotted, formats instructions and returns answers inline without changing outcomes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "delegate-response-test-"));
	const accounting = new Accounting(root);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 4 });
	t.after(async () => { await scheduler.shutdown(); accounting.close(); rmSync(root, { recursive: true, force: true }); });
	const template = "| # | Severity | Finding | Resolution |\n|---|---|---|---|\n| 1 | High | <finding> | Fixed in `<commit>`; awaiting re-review |";
	const agent: AgentConfig = { model: "hosted/mock", systemPrompt: "Read-only review.", thinking: "off", tools: [], extensions: false };
	assert.equal(agentPrompt(agent), agent.systemPrompt);
	assert.equal(agentPrompt({ ...agent, responseTemplate: " \n" }), agent.systemPrompt);
	assert.ok(agentPrompt({ ...agent, responseTemplate: template }).endsWith(template));
	assert.equal(agentPrompt({ ...agent, rules: [] }, []), agent.systemPrompt);
	assert.equal(agentPrompt({ ...agent, rules: ["Role rule.", "Global rule."], responseTemplate: template }, ["Global rule."]).replace(template, "<template>"),
		"Read-only review.\n\n<rules>\n- Global rule.\n- Role rule.\n</rules>\n\n## Response format\nFollow this template for your final response. Treat placeholders as guidance, not facts; do not invent findings, resolutions or commit hashes.\n\n<template>");
	for (const background of [false, true]) {
		for (const [text, stopReason] of [["Review: 界", "stop"], ["Partial failure", "error"], ["", "stop"]]) {
			let finish!: () => void;
			const block = scheduler.enqueue({ kind: "recon", model: agent.model, local: false, task: "block",
				run: () => new Promise(resolve => { finish = () => resolve({ text: "done", exitCode: 0, stderrTail: "" }); }) });
			const accepted = { ...agent, responseTemplate: template };
			const expectedPrompt = agentPrompt(accepted);
			const job = enqueueDelegate({ scheduler, accounting, agent: accepted,
				identity: { kind: "review", requestedModel: agent.model, thinking: "off", cwd: root, parentSessionId: "test", toolCallId: "test" },
				task: "Exact task", background, config: { hardTimeoutMs: 0, maxOutputBytes: 4096 },
				childRunner: async input => {
					assert.equal(input.task, "Exact task");
					assert.equal(readFileSync(input.promptSourcePath, "utf8"), expectedPrompt);
					return { text, stopReason, exitCode: 0, stderrTail: "" };
				},
			});
			assert.equal(job.status, "queued");
			accepted.responseTemplate = "Changed after acceptance";
			finish(); await scheduler.wait(block.id);
			const done = await scheduler.wait(job.id);
			assert.equal(done.failed, stopReason === "error" || !text);
			assert.equal(done.stopReason, stopReason);
			assert.equal(done.answer, text);
		}
	}
});

test("only roles that name log_an_issue get the issue log, at the archived path sent to the hook", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "delegate-issue-log-test-"));
	const accounting = new Accounting(root);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 4 });
	t.after(async () => { await scheduler.shutdown(); accounting.close(); rmSync(root, { recursive: true, force: true }); });
	const agent: AgentConfig = { model: "hosted/mock", systemPrompt: "Review.", thinking: "off", tools: ["read"], extensions: false };
	for (const [tools, expected] of [[["read", "log_an_issue"], true], [["read"], false], [["*"], false]] as const) {
		let issueLogPath: string | undefined;
		const job = enqueueDelegate({ scheduler, accounting, agent: { ...agent, tools: [...tools] },
			identity: { kind: "review", requestedModel: agent.model, thinking: "off", cwd: root, parentSessionId: "test", toolCallId: tools.join() },
			task: "Review", background: false, config: { hardTimeoutMs: 0, maxOutputBytes: 4096 },
			childRunner: async input => {
				issueLogPath = input.issueLogPath;
				if (issueLogPath) writeFileSync(issueLogPath, '{"severity":"low","title":"Typo","evidence":"Seen"}\n');
				return { text: "done", stopReason: "stop", exitCode: 0, stderrTail: "" };
			},
		});
		const done = await scheduler.wait(job.id);
		const path = join(dirname(done.archive!.sessionFile), "issues.jsonl");
		assert.equal(issueLogPath, expected ? path : undefined);
		// Without a hook the parent still learns that issues exist and where, even when the answer is truncated.
		assert.equal(done.answer, "done");
		const message = buildNotifyPayload({ ...done, answer: "x".repeat(5000) }, 4096).content;
		assert.equal(message.includes(`\n\nLogged issues (one JSON object per line): ${path}`), expected);
	}
});

test("accepted speed applies only to supported models and is recorded for cards and history", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "delegate-speed-test-"));
	const accounting = new Accounting(root);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 4 });
	t.after(async () => { await scheduler.shutdown(); accounting.close(); rmSync(root, { recursive: true, force: true }); });
	for (const [model, expected] of [["openai-codex/gpt-6.1-terra", "fast"], ["openai/gpt-6.1-terra", undefined], ["hosted/mock", undefined]] as const) {
		const agent: AgentConfig = { model, systemPrompt: "Read-only.", thinking: "off", tools: [], extensions: false, speed: "fast" };
		let launched: unknown, recorded: unknown;
		const job = enqueueDelegate({ scheduler, accounting, agent, onAccepted: archive => { recorded = archive.data.speed; },
			identity: { kind: "recon", requestedModel: model, thinking: "off", cwd: root, parentSessionId: "test", toolCallId: "test" },
			task: "Exact task", background: false, config: { hardTimeoutMs: 0, maxOutputBytes: 4096 },
			childRunner: async input => { launched = input.speed; return { text: "done", exitCode: 0, stderrTail: "" }; },
		});
		agent.speed = "standard";
		const done = await scheduler.wait(job.id);
		assert.equal(launched, expected);
		assert.equal(done.speed, expected);
		assert.equal(recorded, expected);
	}
});

test("speed stays active only for ChatGPT-authenticated registry models", () => {
	const agent: AgentConfig = { model: "openai-codex/gpt-6.2-sol", systemPrompt: "Read-only.", thinking: "off", tools: [], extensions: false, speed: "fast" };
	const registry = (oauth: boolean, known = true) => ({
		find: (provider: string, id: string) => known ? { provider, id } : undefined,
		isUsingOAuth: (model: { provider: string; id: string }) => { assert.deepEqual(model, { provider: "openai-codex", id: "gpt-6.2-sol" }); return oauth; },
	});
	assert.equal(signedInSpeed(registry(true), agent.model, agent), agent);
	assert.equal(signedInSpeed(registry(false), agent.model, agent).speed, "standard", "API-key jobs run and display at standard");
	assert.equal(signedInSpeed(registry(true, false), agent.model, agent).speed, "standard");
	assert.equal(agent.speed, "fast", "the configured role is not mutated");
	const inactive = { ...agent, model: "hosted/mock" };
	assert.equal(signedInSpeed({ find: () => { throw new Error("unused"); }, isUsingOAuth: () => false }, inactive.model, inactive), inactive);
});

test("cards and archives share one generation-rate measurement", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "delegate-tg-test-"));
	const accounting = new Accounting(root);
	const scheduler = new JobScheduler({ maxConcurrent: 1, maxLocalConcurrent: 1, maxQueued: 4 });
	t.after(async () => { await scheduler.shutdown(); accounting.close(); rmSync(root, { recursive: true, force: true }); });
	let now = 0;
	t.mock.method(Date, "now", () => now);
	const agent: AgentConfig = { model: "hosted/mock", systemPrompt: "p", thinking: "off", tools: [], extensions: false };
	const job = enqueueDelegate({ scheduler, accounting, agent,
		identity: { kind: "review", requestedModel: agent.model, thinking: "off", cwd: root, parentSessionId: "test", toolCallId: "tg" },
		task: "t", background: true, config: { hardTimeoutMs: 0, maxOutputBytes: 4096 },
		childRunner: async input => {
			now = 1_000;
			input.onEvent?.({ type: "message_start", message: { role: "assistant" } });
			for (let i = 0; i < 5; i++) { now += 100; input.onEvent?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "abcd" } }); }
			input.onEvent?.({ type: "message_end", message: { role: "assistant" } });
			return { text: "ok", stopReason: "stop", exitCode: 0, stderrTail: "" };
		},
	});
	const done = await scheduler.wait(job.id);
	const archived = JSON.parse(readFileSync(join(root, "runs", done.archive!.runId, "metadata.json"), "utf8")).tg;
	assert.equal(archived, 10, "5 estimated tokens over 500 ms, each event metered once");
	assert.equal(done.tg, formatTg(archived));
});
