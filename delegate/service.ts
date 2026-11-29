import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUE_TOOL } from "../child-runtime/issue-protocol.ts";
import { Accounting } from "./accounting.ts";
import type { ArchivedRun, RunIdentity } from "./archive.ts";
import { describeCapabilities } from "./capabilities.ts";
import type { AgentConfig, DelegateConfig } from "./config.ts";
import { JobScheduler, type JobSnapshot } from "./jobs.ts";
import { runChild } from "./spawn.ts";
import { activeSpeed } from "../child-runtime/speed.ts";
import { isLocalModel } from "./tg.ts";
import { parseCompletionHook } from "./config.ts";
import { runCompletionHook, type CompletionHookResult } from "./completion-hook.ts";

/** The child's full system prompt: the role's system prompt, then global and role rules, then the response template. Empty parts add nothing. */
export function agentPrompt(agent: Pick<AgentConfig, "systemPrompt" | "rules" | "responseTemplate">, childRules: string[] = []): string {
	const rules = [...new Set([...childRules, ...agent.rules ?? []])];
	const prompt = rules.length ? `${agent.systemPrompt.trimEnd()}\n\n<rules>\n${rules.map(rule => `- ${rule}`).join("\n")}\n</rules>` : agent.systemPrompt;
	return agent.responseTemplate?.trim()
		? `${prompt}\n\n## Response format\nFollow this template for your final response. Treat placeholders as guidance, not facts; do not invent findings, resolutions or commit hashes.\n\n${agent.responseTemplate}`
		: prompt;
}

type AuthRegistry<M> = { find(provider: string, id: string): M | undefined; isUsingOAuth(model: M): boolean };

/** Codex tiers need ChatGPT sign-in; otherwise the job runs, displays and archives as standard. */
export function signedInSpeed<M>(registry: AuthRegistry<M>, model: string, agent: AgentConfig): AgentConfig {
	if (!activeSpeed(model, agent.speed)) return agent;
	const slash = model.indexOf("/");
	const found = registry.find(model.slice(0, slash), model.slice(slash + 1));
	return found && registry.isUsingOAuth(found) ? agent : { ...agent, speed: "standard" };
}

/** Acceptance/execution path. Snapshot role policy before queue admission. */
export function enqueueDelegate(input: {
	scheduler: JobScheduler;
	accounting: Accounting;
	identity: Omit<RunIdentity, "tools" | "capabilities">;
	agent: AgentConfig;
	task: string;
	background: boolean;
	config: Pick<DelegateConfig, "hardTimeoutMs" | "maxOutputBytes"> & Partial<Pick<DelegateConfig, "childRules">>;
	signal?: AbortSignal;
	env?: NodeJS.Dict<string>;
	childRunner?: typeof runChild;
	onAccepted?: (archive: ArchivedRun) => void;
}): JobSnapshot {
	if (input.agent.enabled === false) throw new Error(`delegate refused: ${input.identity.kind} is disabled in configuration.`);
	const agent = structuredClone(input.agent);
	const config = { ...input.config };
	const hook = agent.completionHook == null ? null : parseCompletionHook(agent.completionHook);
	const tools = agent.tools;
	const capabilities = describeCapabilities(tools);
	const local = isLocalModel(input.identity.requestedModel);
	const speed = activeSpeed(input.identity.requestedModel, agent.speed);
	const archive = input.accounting.create({ ...input.identity, tools, capabilities, ...(speed ? { speed } : {}) }, input.task, agentPrompt(agent, config.childRules));
	let responseText: string | undefined;
	try {
		if (hook) writeFileSync(join(archive.paths.dir, "completion-hook-config.json"), JSON.stringify(hook), { mode: 0o600, flag: "wx" });
		// Wildcards do not name the tool, so they never load its private extension.
		const issueLogPath = tools.includes(ISSUE_TOOL) ? archive.paths.issues : undefined;
		input.onAccepted?.(archive);
		return input.scheduler.enqueue({
			archive: { runId: archive.data.runId, sessionFile: archive.paths.session, ...(issueLogPath ? { issues: issueLogPath } : {}) }, capabilities, meter: archive.tg,
			kind: input.identity.kind, model: input.identity.requestedModel, reasoning: agent.thinking, ...(speed ? { speed } : {}),
			local, task: input.task,
			...(local ? { resourceGroup: { key: "local-delegate", capacity: 1 } } : {}),
			background: input.background, cancelOnAbort: input.background ? undefined : input.signal,
			...(hook ? { onComplete: async (snap: JobSnapshot): Promise<CompletionHookResult> => {
				// Covers jobs cancelled before dispatch, even outside the extension's scheduler wiring.
				input.accounting.terminal(archive.data.runId, snap.id, {
					status: snap.failed ? "failed" : "done", stopReason: snap.stopReason, exitCode: snap.exitCode,
					finalization: snap.finalization, evidence: snap.outcome?.evidence,
				});
				archive.recordCompletionHook({ status: "running", durationMs: 0 });
				let result: CompletionHookResult;
				try {
					const payload = {
						version: 2, event: "delegate.completed", runId: archive.data.runId, jobId: snap.id,
						role: snap.kind, status: snap.status, outcome: snap.outcome, wrapRequested: snap.wrapped === true,
						stopReason: snap.stopReason ?? null, exitCode: snap.exitCode ?? null,
						model: snap.model, requestedModel: archive.data.requestedModel, reasoning: agent.thinking,
						cwd: input.identity.cwd, durationMs: archive.data.durationMs,
						parentSessionId: archive.data.parentSessionId, toolCallId: archive.data.toolCallId,
						paths: archive.paths,
						recordingError: snap.recordingError ?? archive.data.recordingError ?? null,
						// paths.issues holds one JSON line per log_an_issue call; absent when none was logged.
						response: { text: responseText ?? snap.answer ?? "" },
					};
					writeFileSync(join(archive.paths.dir, "completion-hook-input.json"), JSON.stringify(payload), { mode: 0o600, flag: "wx" });
					result = await runCompletionHook(hook, payload, input.identity.cwd);
				} catch (error) {
					result = { status: "failed", durationMs: 0, error: error instanceof Error ? error.message : String(error) };
				}
				archive.recordCompletionHook(result);
				return result;
			} } : {}),
			run: async (handle, childSignal, onEvent, onControl) => {
				const result = await input.accounting.run(archive, handle.id, onUsage => {
					childSignal.throwIfAborted();
					return (input.childRunner ?? runChild)({
						task: input.task, cwd: input.identity.cwd, model: input.identity.requestedModel,
						thinking: agent.thinking, tools: [...tools], extensions: agent.extensions, ...(speed ? { speed } : {}),
						...(local ? { resourceLease: handle.resourceLease, leaseStartupMs: 15000 } : {}),
						hardTimeoutMs: config.hardTimeoutMs, maxOutputBytes: config.maxOutputBytes,
						promptSourcePath: archive.paths.prompt, sessionFile: archive.paths.session, issueLogPath,
						signal: childSignal, env: input.env ?? process.env,
						onEvent: event => { onUsage(event); onEvent(event); }, onControl,
					});
				}, childSignal);
				responseText = result.text;
				return result;
			},
		});
	} catch (error) {
		input.accounting.terminal(archive.data.runId, "refused", { status: "failed", stopReason: "error", exitCode: 1 });
		throw error;
	}
}
