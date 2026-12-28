import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendDelegateLog, buildChildArgs, buildChildEnv, delegateLogPath, runChild } from "../spawn.ts";
import { parseProviderOwner, providerExtension, resetProviderExtensions } from "../provider-extension.ts";

const base = {
	model: "local-qwen38/qwen38-q4km",
	thinking: "off",
	tools: ["read", "grep", "find", "ls", "bash"],
	promptPath: "/tmp/prompt.md",
	sessionFile: "/private/archive/run/session.jsonl",
};

test("argv includes isolation flags", () => {
	const args = buildChildArgs(base);
	assert.equal(args[args.indexOf("--mode") + 1], "rpc");
	assert.equal(args.includes("-p"), false);
	assert.equal(args.includes("--no-session"), false);
	assert.equal(args[args.indexOf("--session") + 1], base.sessionFile);
	assert.ok(args.includes("--no-extensions"));
	assert.ok(args.includes("--no-skills"));
	assert.ok(args.includes("--no-prompt-templates"));
	assert.ok(args.includes("--no-context-files"));
	assert.equal(args.includes("--offline"), false);
	assert.equal(args[args.indexOf("--model") + 1], base.model);
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,bash");
	assert.equal(args[args.indexOf("--system-prompt") + 1], "/tmp/prompt.md");
	assert.equal(args.includes("--append-system-prompt"), false);
	assert.equal(args.some((arg) => arg.startsWith("Task:")), false);
});

test("child startup mode is controlled only by the supplied Pi environment", () => {
	for (const model of [base.model, "hosted/model"]) {
		assert.equal(buildChildArgs({ ...base, model }).includes("--offline"), false);
	}
	assert.equal(buildChildEnv({ PI_OFFLINE: "1" }).PI_OFFLINE, "1");
	assert.equal(buildChildEnv({ PI_OFFLINE: "0" }).PI_OFFLINE, "0");
	assert.equal(buildChildEnv({}).PI_OFFLINE, undefined);
});

test("argv never inherits or forks parent sessions and extensions require opt-in", () => {
	const args = buildChildArgs(base);
	assert.equal(args.includes("--continue"), false);
	assert.equal(args.includes("--fork"), false);
	assert.equal(args.includes("--extension"), false);
	assert.equal(args.includes("-e"), false);
	assert.equal(buildChildArgs({ ...base, extensions: true }).includes("--no-extensions"), false);
	assert.equal(buildChildArgs({ ...base, tools: ["*"] })[args.indexOf("--tools") + 1], "*");
	const noTools = buildChildArgs({ ...base, tools: [] });
	assert.ok(noTools.includes("--no-tools"));
	assert.ok(noTools.includes("--no-mcp"));
});

test("non-standard speed loads the service-tier extension and policy without extension discovery", () => {
	for (const speed of [undefined, "standard"] as const) {
		assert.equal(buildChildArgs({ ...base, speed }).includes("--extension"), false);
		assert.equal(buildChildEnv({ PI_DELEGATE_SPEED: "fast" }, speed).PI_DELEGATE_SPEED, undefined);
	}
	for (const speed of ["fast", "ultrafast"] as const) {
		const args = buildChildArgs({ ...base, speed });
		assert.ok(args.includes("--no-extensions"));
		assert.match(args[args.indexOf("--extension") + 1], /child-runtime\/service-tier\.ts$/);
		assert.equal(buildChildEnv({}, speed).PI_DELEGATE_SPEED, speed);
	}
});

test("child env marks nest", () => {
	const env = buildChildEnv({ PATH: "/usr/bin" });
	assert.equal(env.PI_DELEGATE_CHILD, "1");
	assert.equal(env.PI_DELEGATE_CHILD_DEPTH, "1");
	assert.equal(env.PI_THIN_CHILD, undefined);
	assert.equal(env.PI_CODEX_CHILD, undefined);
	assert.equal(env.PATH, "/usr/bin");
});

test("delegate log path follows XDG_STATE_HOME, override and disable", () => {
	const fallback = join(homedir(), ".local", "state", "pi-delegate", "delegate.log");
	assert.equal(delegateLogPath({}), fallback);
	assert.equal(delegateLogPath({ XDG_STATE_HOME: "relative" }), fallback);
	assert.equal(delegateLogPath({ XDG_STATE_HOME: "/state" }), join("/state", "pi-delegate", "delegate.log"));
	assert.equal(delegateLogPath({ XDG_STATE_HOME: "/state", PI_DELEGATE_LOG: "/tmp/delegate.log" }), "/tmp/delegate.log");
	assert.equal(delegateLogPath({ PI_DELEGATE_LOG: "0" }), undefined);
	assert.equal(delegateLogPath({ PI_DELEGATE_LOG: "/tmp/delegate.log" }), "/tmp/delegate.log");
});

test("delegate log writes one json line without task text", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-delegate-log-"));
	const path = join(dir, "delegate.log");
	try {
		appendDelegateLog(path, {
			stopReason: "timeout",
			exitCode: 143,
			command: "/usr/bin/node",
			args: ["/opt/pi", "--model", "openai-codex/gpt-5.6-sol", "Task:<redacted 12 chars>"],
			eventCount: 0,
		});
		const line = readFileSync(path, "utf8").trim();
		const rec = JSON.parse(line) as { stopReason: string; args: string[] };
		assert.equal(rec.stopReason, "timeout");
		assert.equal(rec.args.includes("openai-codex/gpt-5.6-sol"), true);
		assert.equal(line.includes("secret"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("delegate log rotates at the limit and keeps one old file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-delegate-log-"));
	const path = join(dir, "delegate.log");
	try {
		// Each record is 8 bytes, so two fit exactly.
		for (let n = 1; n <= 5; n++) appendDelegateLog(path, { n }, 16);
		assert.equal(readFileSync(path, "utf8"), '{"n":5}\n');
		assert.equal(readFileSync(`${path}.1`, "utf8"), '{"n":3}\n{"n":4}\n');
		assert.deepEqual(readdirSync(dir).sort(), ["delegate.log", "delegate.log.1"]);

		mkdirSync(`${path}.lock`); // Another process is rotating.
		for (let n = 6; n <= 7; n++) appendDelegateLog(path, { n }, 16);
		assert.equal(readFileSync(path, "utf8"), '{"n":5}\n{"n":6}\n{"n":7}\n', "Records are kept when rotation is not possible");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a child run moves the old log once and writes only to the new path", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-delegate-home-"));
	const agent = join(home, ".pi", "agent");
	const legacy = join(agent, "delegate.log");
	const path = join(home, ".local", "state", "pi-delegate", "delegate.log");
	const script = join(home, "pi.mjs");
	const prompt = join(home, "prompt.md");
	const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const oldHome = process.env[homeKey];
	const oldScript = process.argv[1];
	try {
		mkdirSync(agent, { recursive: true });
		writeFileSync(legacy, '{"old":1}\n');
		writeFileSync(script, "process.exit(3);\n");
		writeFileSync(prompt, "Prompt");
		process.env[homeKey] = home;
		process.argv[1] = script;
		const run = (log?: string) => runChild({
			task: "secret", cwd: home, model: "test", thinking: "off", tools: [], hardTimeoutMs: 0, maxOutputBytes: 1024,
			promptSourcePath: prompt, sessionFile: join(home, "session.jsonl"), env: { PATH: process.env.PATH, HOME: home, PI_DELEGATE_LOG: log },
		});
		await run();
		assert.equal(existsSync(legacy), false);
		const lines = readFileSync(path, "utf8").trimEnd().split("\n");
		assert.equal(lines.length, 2);
		assert.equal(lines[0], '{"old":1}');
		assert.equal(JSON.parse(lines[1]!).model, "test");

		writeFileSync(legacy, "later\n");
		await run();
		assert.equal(readFileSync(legacy, "utf8"), "later\n", "An existing new log is never replaced");
		assert.equal(readFileSync(path, "utf8").trimEnd().split("\n").length, 3);

		const full = `${"x".repeat(5 * 1024 * 1024 - 1)}\n`;
		const override = join(home, "override.log");
		writeFileSync(path, full);
		writeFileSync(override, full);
		await run();
		await run(override);
		assert.equal(readFileSync(`${path}.1`, "utf8") === full, true, "The default log rotates at 5 MB");
		assert.equal(readFileSync(path, "utf8").trimEnd().split("\n").length, 1);
		assert.equal(readFileSync(override, "utf8").startsWith(full), true, "An override is only appended to");
		assert.equal(existsSync(`${override}.1`), false);
	} finally {
		if (oldHome === undefined) delete process.env[homeKey]; else process.env[homeKey] = oldHome;
		process.argv[1] = oldScript!;
		rmSync(home, { recursive: true, force: true });
	}
});

test("a model from an extension provider loads only that extension when extensions are off", async () => {
	const bridge = "/agent/npm/node_modules/pi-claude-bridge/src/index.ts";
	const args = buildChildArgs({ ...base, providerExtension: bridge });
	assert.ok(args.includes("--no-extensions"));
	assert.equal(args[args.indexOf("--extension") + 1], bridge);
	assert.equal(buildChildArgs({ ...base, extensions: true, providerExtension: bridge }).includes("--extension"), false);

	const mark = "mark=";
	assert.equal(parseProviderOwner(`noise\n${mark}"/spoof.ts"\nmore\n${mark}${JSON.stringify(bridge)}\n`, mark), bridge, "Only the last marked line counts");
	assert.equal(parseProviderOwner(`${mark}null\n`, mark), undefined);
	assert.equal(parseProviderOwner(`${mark}"relative.ts"\n`, mark), undefined);
	assert.throws(() => parseProviderOwner("models…\n", mark), /no result/);

	const asked: string[] = [];
	const failing = async (model: string) => { asked.push(model); throw new Error("pi missing"); };
	const working = async (model: string) => { asked.push(model); return model.startsWith("claude-bridge/") ? bridge : undefined; };
	resetProviderExtensions();
	assert.equal(await providerExtension("claude-bridge/claude-opus", failing), undefined, "A failed probe leaves the launch unchanged");
	assert.equal(await providerExtension("claude-bridge/claude-opus", working), bridge, "A failed probe is retried");
	assert.equal(await providerExtension("claude-bridge/claude-opus", failing), bridge, "An answer is reused for later launches");
	assert.equal(await providerExtension("openai-codex/gpt", working), undefined);
	assert.equal(await providerExtension("claude-opus", working), undefined, "Bare ids keep their existing resolution");
	assert.deepEqual(asked, ["claude-bridge/claude-opus", "claude-bridge/claude-opus", "openai-codex/gpt"]);
	const argv = process.argv;
	try {
		process.argv = [...argv, "-ne"];
		assert.equal(await providerExtension("claude-bridge/uncached", working), undefined, "A parent without extensions gets none loaded for it");
		assert.equal(asked.length, 3, "and no probe runs");
	} finally { process.argv = argv; }
	resetProviderExtensions();
});
