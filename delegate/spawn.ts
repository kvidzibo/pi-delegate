import { appendFileSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runPiChild, type ChildControl, type ChildResult } from "../child-runtime/spawn.ts";
import type { InheritedLease } from "../child-runtime/lease.ts";
import { SPEED_ENV, type Speed } from "../child-runtime/speed.ts";
import { ISSUE_LOG_ENV } from "../child-runtime/issue-protocol.ts";
import { providerExtension } from "./provider-extension.ts";

const SERVICE_TIER_EXTENSION = fileURLToPath(new URL("../child-runtime/service-tier.ts", import.meta.url));
const ISSUE_LOG_EXTENSION = fileURLToPath(new URL("../child-runtime/issue-log.ts", import.meta.url));
const LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface ChildArgsInput {
	model: string;
	thinking: string;
	tools: string[];
	extensions?: boolean;
	/** Loads the private service-tier extension; the child still checks model eligibility. */
	speed?: Speed;
	/** Extension that registers the model's provider; needed only when extensions are off. */
	providerExtension?: string;
	/** Loads the private extension that registers log_an_issue. */
	issueLog?: boolean;
	promptPath: string;
	sessionFile: string;
}

export interface RunChildInput {
	task: string;
	cwd: string;
	model: string;
	thinking: string;
	tools: string[];
	extensions?: boolean;
	speed?: Speed;
	hardTimeoutMs: number;
	maxOutputBytes: number;
	promptSourcePath: string;
	/** Where log_an_issue appends; set only for roles whose tools name it. */
	issueLogPath?: string;
	sessionFile: string;
	signal?: AbortSignal;
	env?: NodeJS.Dict<string>;
	onEvent?: (event: unknown) => void;
	onControl?: (ctl: ChildControl) => void;
	resourceLease?: InheritedLease;
	leaseStartupMs?: number;
}

export function buildChildArgs(input: ChildArgsInput): string[] {
	const args = [
		"--mode",
		"rpc",
		"--session",
		input.sessionFile,
		...(input.extensions ? [] : ["--no-extensions"]),
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
	];
	args.push(
		"--model",
		input.model,
		"--thinking",
		input.thinking,
		...(input.tools.length ? ["--tools", input.tools.join(",")] : ["--no-tools", "--no-mcp"]),
		"--system-prompt",
		input.promptPath,
	);
	if (input.speed && input.speed !== "standard") args.push("--extension", SERVICE_TIER_EXTENSION);
	if (!input.extensions && input.providerExtension) args.push("--extension", input.providerExtension);
	if (input.issueLog) args.push("--extension", ISSUE_LOG_EXTENSION);
	return args;
}

export function buildChildEnv(env: NodeJS.Dict<string> | undefined, speed?: Speed, issueLogPath?: string): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = {
		...env,
		PI_DELEGATE_CHILD: "1",
		PI_DELEGATE_CHILD_DEPTH: "1",
	};
	delete next[SPEED_ENV];
	if (speed && speed !== "standard") next[SPEED_ENV] = speed;
	delete next[ISSUE_LOG_ENV];
	if (issueLogPath) next[ISSUE_LOG_ENV] = issueLogPath;
	return next;
}

export function delegateLogPath(env: NodeJS.Dict<string> = process.env): string | undefined {
	if (env.PI_DELEGATE_LOG === "0") return undefined;
	if (typeof env.PI_DELEGATE_LOG === "string" && env.PI_DELEGATE_LOG.length > 0) {
		return env.PI_DELEGATE_LOG;
	}
	// The XDG spec says to ignore relative paths.
	const xdg = env.XDG_STATE_HOME;
	const stateHome = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state");
	return join(stateHome, "pi-delegate", "delegate.log");
}

/** Moves a regular log file from its pre-0.54.0 location unless the new one already exists. */
function moveLegacyLog(path: string): void {
	const legacy = join(homedir(), ".pi", "agent", "delegate.log");
	try {
		if (lstatSync(path, { throwIfNoEntry: false }) || !lstatSync(legacy, { throwIfNoEntry: false })?.isFile()) return;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		renameSync(legacy, path);
	} catch {
		/* keep the old file; new records still go to the new path */
	}
}

/** Renames a log that `added` bytes would push past maxBytes to `<path>.1`. Pi processes share the log, so only one may rotate it. */
function rotateLog(path: string, added: number, maxBytes: number): void {
	const full = () => {
		const stat = statSync(path, { throwIfNoEntry: false });
		return Boolean(stat?.isFile() && stat.size > 0 && stat.size + added > maxBytes);
	};
	if (!full()) return;
	const target = realpathSync.native(path); // Keep a symlinked log linked; native resolves ".." as the append does.
	const lock = `${target}.lock`;
	try {
		mkdirSync(lock);
	} catch (error) {
		// Another process is rotating, or died doing so; a later append retries. An owner suspended for over
		// a minute mid-rotation could cost the old file; that beats a crash disabling rotation for good.
		if ((error as NodeJS.ErrnoException).code === "EEXIST" && Date.now() - statSync(lock).mtimeMs > 60_000) rmdirSync(lock);
		return;
	}
	try {
		if (full()) renameSync(target, `${target}.1`); // Another process may have rotated before we got the lock.
	} finally {
		rmdirSync(lock);
	}
}

/** Appends one JSON line, rotating first if needed. A failed rotation never drops the record. */
export function appendDelegateLog(path: string, record: Record<string, unknown>, maxBytes = LOG_MAX_BYTES): void {
	const line = `${JSON.stringify(record)}\n`;
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	try {
		rotateLog(path, Buffer.byteLength(line), maxBytes);
	} catch {
		/* keep appending to the current file */
	}
	appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
}

function logChildResult(input: RunChildInput, result: ChildResult): void {
	const env = input.env ?? process.env;
	const path = delegateLogPath(env);
	if (!path) return;
	try {
		if (!env.PI_DELEGATE_LOG) moveLegacyLog(path);
		appendDelegateLog(path, {
			ts: new Date().toISOString(),
			model: result.model ?? input.model,
			stopReason: result.stopReason,
			exitCode: result.exitCode,
			hardTimeoutMs: input.hardTimeoutMs,
			durationMs: result.diag?.durationMs,
			pid: result.diag?.pid,
			command: result.diag?.command,
			args: result.diag?.args,
			eventCount: result.diag?.eventCount,
			events: result.diag?.events,
			sawAssistant: result.diag?.sawAssistant,
			stderrTail: result.stderrTail,
		});
	} catch {
		/* logging must not hide the child result */
	}
}

export async function runChild(input: RunChildInput): Promise<ChildResult> {
	if ("execution" in input && input.execution !== undefined) throw new Error("Execution/headroom guard APIs are retired; refusing to launch without the requested policy.");
	// --no-extensions also drops the extension that registers the model's provider.
	// A cancelled caller stops waiting; the lookup itself is shared and carries on.
	const provider = input.extensions ? undefined : await new Promise<string | undefined>((done, reject) => {
		const stop = () => reject(input.signal!.reason);
		input.signal?.addEventListener("abort", stop, { once: true });
		void providerExtension(input.model).then(done).finally(() => input.signal?.removeEventListener("abort", stop));
	});
	input.signal?.throwIfAborted();
	const result = await runPiChild({
		cwd: input.cwd,
		model: input.model,
		task: input.task,
		hardTimeoutMs: input.hardTimeoutMs,
		maxOutputBytes: input.maxOutputBytes,
		promptSourcePath: input.promptSourcePath,
		env: buildChildEnv(input.env, input.speed, input.issueLogPath),
		buildArgs: (promptPath) =>
			buildChildArgs({
				model: input.model,
				thinking: input.thinking,
				tools: input.tools,
				extensions: input.extensions,
				speed: input.speed,
				providerExtension: provider,
				issueLog: Boolean(input.issueLogPath),
				promptPath,
				sessionFile: input.sessionFile,
			}),
		signal: input.signal,
		onEvent: input.onEvent,
		onControl: input.onControl,
		resourceLease: input.resourceLease,
		leaseStartupMs: input.leaseStartupMs,
	});
	logChildResult(input, result);
	return result;
}
