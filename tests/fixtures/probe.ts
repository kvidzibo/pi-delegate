import assert from "node:assert/strict";
import { BorderedLoader, getAgentDir, SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { ArchivedRun, archiveRoot } from "../../delegate/archive.ts";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import delegate from "../../delegate/index.ts";
import { cardProbe } from "./cards.ts";
import { resultProbe } from "./results.ts";
import { panelProbe } from "./panel.ts";
import { backgroundProbe } from "./background.ts";
import { trackFinished } from "./finished.ts";
import { uxProbe } from "./ux.ts";
import { savingsProbe } from "./savings.ts";
import { sharedCapacityProbe } from "./local.ts";
import { capabilitiesProbe } from "./capabilities.ts";
import { rolesProbe } from "./roles.ts";
import { checkpointsProbe } from "./checkpoints.ts";
import { runPiChild } from "../../child-runtime/spawn.ts";
import { buildChildArgs } from "../../delegate/spawn.ts";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import responseGuard from "../../child-runtime/response-guard.ts";
import { RESPONSE_FORMAT_ENV } from "../../child-runtime/response-schema.ts";

export default function probe(pi: ExtensionAPI) {
	pi.registerCommand("delegate-reload-probe", {
		description: "Exercise the /reload lifecycle without model requests",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "reload") return;
		const tools = pi.getAllTools().filter(tool => tool.sourceInfo.source !== "builtin").map(tool => tool.name);
		assert.ok(!pi.getCommands().some(c => c.name === "delegate-local"));
		ctx.ui.notify(JSON.stringify({ type: "delegate_test_probe", command: "delegate-reload-probe", result: { tools, reloaded: true } }), "info");
	});
	const register = (name: string, run: (ctx: ExtensionCommandContext) => unknown | Promise<unknown>) => {
		pi.registerCommand(name, {
			description: "Offline package test; no model requests",
			handler: async (_args, ctx) => {
				try {
					const result = await run(ctx);
					ctx.ui.notify(JSON.stringify({ type: "delegate_test_probe", command: name, result }), "info");
				} catch (error) {
					ctx.ui.notify(JSON.stringify({ type: "delegate_test_probe", command: name, error: String(error) }), "error");
				}
			},
		});
	};
	register("delegate-roles-probe", rolesProbe);
	register("delegate-checkpoints-probe", ctx => checkpointsProbe(pi, ctx));
	register("delegate-capabilities-probe", ctx => capabilitiesProbe(pi, ctx));
	register("delegate-allowlist-probe", () => ({ tools: pi.getActiveTools() }));
	register("delegate-shared-capacity-probe", ctx => sharedCapacityProbe(pi, ctx));
	register("delegate-savings-probe", ctx => savingsProbe(pi, ctx));
	register("delegate-card-probe", (ctx) => cardProbe(pi, ctx));
	register("delegate-result-probe", (ctx) => resultProbe(pi, ctx));
	register("delegate-panel-probe", (ctx) => panelProbe(pi, ctx));
	register("delegate-background-probe", backgroundProbe);
	register("delegate-ux-probe", uxProbe);
	register("delegate-load-probe", async ctx => {
		const tools = pi.getAllTools().filter((tool) => tool.sourceInfo.source !== "builtin");
		assert.deepEqual(tools.map((tool) => tool.name), ["delegate", "delegate_stop"]);
		assert.deepEqual(Object.keys(tools[0].parameters.properties), ["kind", "task", "cwd"]);
		assert.deepEqual(Object.keys(tools[1].parameters.properties), ["jobId", "kill"]);
		assert.ok(tools[0].promptGuidelines?.some(rule => rule.includes("Roles fix the model")));
		assert.equal(tools[0].promptGuidelines?.length, 9);
		assert.ok(!pi.getCommands().some(c => c.name === "delegate-local"));
		const policyPath = join(getAgentDir(), "response-format.json");
		writeFileSync(policyPath, JSON.stringify({ schema: { type: "object" }, repairAttempts: 2, maxOutputBytes: 1024 }));
		let acknowledged = false;
		const child = await runPiChild({ cwd: ctx.cwd, model: "openai/gpt-4.1", task: "must never be dispatched", hardTimeoutMs: 10000,
			maxOutputBytes: 1024, promptSourcePath: policyPath, responseFormatPath: policyPath, env: { ...process.env, PI_DELEGATE_CHILD: "1" },
			buildArgs: promptPath => [...buildChildArgs({ model: "openai/gpt-4.1", thinking: "off", tools: [], promptPath, sessionFile: join(getAgentDir(), "schema-child.jsonl") }), "--offline", "--no-approve"],
			beforePrompt: async () => { acknowledged = true; throw new Error("Schema helper loaded; stop before any model request."); },
		});
		assert.equal(acknowledged, true, child.text);
		assert.equal(child.evidence?.taskSent, false);
		assert.match(child.text, /Schema helper loaded/);
		// Real agent loop, synthetic responses only: unknown tools bypass beforeToolCall.
		const handlers = new Map<string, Function>();
		const oldPolicy = process.env[RESPONSE_FORMAT_ENV];
		try {
			process.env[RESPONSE_FORMAT_ENV] = JSON.stringify({ path: policyPath, nonce: "offline-schema-loop" });
			responseGuard({ on: (name: string, handler: Function) => handlers.set(name, handler), setActiveTools: () => {} } as any);
		} finally {
			if (oldPolicy === undefined) delete process.env[RESPONSE_FORMAT_ENV]; else process.env[RESPONSE_FORMAT_ENV] = oldPolicy;
		}
		handlers.get("message_end")!({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "invalid JSON" }], stopReason: "stop" } });
		assert.equal(handlers.get("agent_before_settle")!({ entries: [] }, {}).continue, true);
		for (const reason of ["toolUse", "length"] as const) {
			let requests = 0, toolStarts = 0;
			const messages = await runAgentLoop([{ role: "user", content: "repair", timestamp: 0 }], { messages: [], tools: [] },
				{ model: { provider: "offline", id: "synthetic", api: "openai-completions" }, convertToLlm: (messages: any[]) => messages,
					beforeToolCall: () => assert.fail("No tool may execute during repair") } as any,
				async event => {
					if (event.type === "tool_execution_start") toolStarts++;
					if (event.type === "message_end") {
						const replacement = handlers.get("message_end")!(event);
						if (replacement) Object.assign(event.message, replacement.message); // AgentSession's replacement contract.
					}
				}, undefined, () => {
					requests++;
					const message: any = { role: "assistant", provider: "offline", model: "synthetic", api: "openai-completions", timestamp: Date.now(),
						content: requests <= 5 ? [{ type: "toolCall", id: `call-${requests}`, name: "unavailable", arguments: {} }] : [{ type: "text", text: "{}" }],
						stopReason: requests <= 5 ? reason : "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
					const stream = createAssistantMessageEventStream();
					stream.push({ type: "done", reason: message.stopReason, message });
					return stream;
				});
			assert.equal(requests, 1); assert.equal(toolStarts, 0);
			assert.equal((messages.at(-1) as any).stopReason, reason === "length" ? "length" : "error");
		}
		return { tools: tools.map((tool) => tool.name) };
	});
	register("delegate-models-probe", async (ctx) => {
		assert.ok(pi.getCommands().some(command => command.name === "pi-delegate"));
		assert.ok(!pi.getCommands().some(command => command.name === "delegate"));
		// Keep a local job queued while a newly selected hosted model bypasses it.
		const oldModel = "local-qwen38/qwen38-q4km";
		const slash = oldModel.indexOf("/");
		const selected = "picker-cloud/team/new";
		writeFileSync(join(getAgentDir(), "models.json"), JSON.stringify({ providers: {
			[oldModel.slice(0, slash)]: { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "unused",
				models: [{ id: oldModel.slice(slash + 1) }] },
			"picker-cloud": { baseUrl: "https://unused.invalid/v1", api: "openai-completions", apiKey: "unused",
				models: [{ id: "team/new", name: "Fresh Model", reasoning: true,
					thinkingLevelMap: { off: null, minimal: null, low: null, xhigh: "xhigh", max: "max" } }] },
			"picker-extra": { baseUrl: "https://unused.invalid/v1", api: "openai-completions", apiKey: "unused",
				models: [{ id: "other", name: "Unscoped Model" }] },
			"picker-no-auth": { baseUrl: "https://unused.invalid/v1", api: "openai-completions", models: [{ id: "hidden" }] },
		} }));
		const userPath = join(getAgentDir(), "delegate.json");
		const overlay = { maxOutputBytes: 12345, note: "preserve", agents: {
			recon: { model: oldModel, thinking: "medium", tools: ["read", "bash"] },
			implement: { model: "picker-extra/other" },
			writer: { model: "picker-extra/other", prompt: "Write documents." },
		} };
		writeFileSync(userPath, JSON.stringify(overlay));
		const original = readFileSync(userPath, "utf8");
		const skip = process.env.PI_DELEGATE_SKIP_USER_CONFIG;
		delete process.env.PI_DELEGATE_SKIP_USER_CONFIG;
		const handlers = new Map<string, Function>(), commands = new Map<string, any>();
		let tool: any, finish: (() => void) | undefined;
		const launches: any[] = [], notices: string[] = [], checks: string[] = [];
		const tracked = trackFinished({ ...pi,
			registerTool: (definition: any) => { if (definition.name === "delegate") tool = definition; },
			registerCommand: (name: string, command: unknown) => commands.set(name, command),
			registerMessageRenderer: () => {}, on: (event: string, handler: Function) => { handlers.set(event, handler); },
			setModel: () => { throw new Error("Must not change the parent model"); }, sendMessage: () => {},
		});
		const factory = () => delegate(tracked.api as unknown as ExtensionAPI, async input => {
			// Saving a model or reasoning level starts the role once with those settings.
			if (input.task === "Reply with exactly: OK") { checks.push(`${input.model} ${input.thinking} ${input.tools.join(",")}`); return { text: "OK", exitCode: 0, stderrTail: "" }; }
			launches.push(input);
			if (input.task === "hold") await new Promise<void>(resolve => {
				finish = resolve; input.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { text: "mock complete", exitCode: 0, stderrTail: "" };
		});
		let rolePicks = 0, modelPicks = 0, confirms = 0, sequence = 0;
		const testCtx: any = { ...ctx, mode: "tui", isIdle: () => false,
			scopedModels: [
				{ model: { provider: oldModel.slice(0, slash), id: oldModel.slice(slash + 1) } },
				{ model: { provider: "picker-cloud", id: "team/new", name: "Fresh Model" } },
			],
			ui: { ...ctx.ui, setWidget: () => {}, setStatus: () => {}, notify: (text: string) => notices.push(text),
				select: async (title: string, options: string[]) => {
					if (title.startsWith("Settings for") || title.startsWith("Model for")) throw new Error(`unexpected ${title}`);
					if (title.startsWith("Reasoning for")) {
						assert.equal(confirms, 2, "reasoning follows an accepted model selection");
						assert.equal(modelPicks, 3);
						assert.match(title, /Saved model: picker-cloud\/team\/new/);
						assert.deepEqual(options, ["medium ✓ current", "high", "xhigh", "max"]);
						return "max";
					}
					assert.match(title, /Delegate models/);
					assert.match(title, /model picker; reasoning follows/);
					assert.equal(options.length, 5);
					for (const kind of ["recon", "implement", "review", "oracle", "writer"]) assert.ok(options.some(option => option.startsWith(`${kind} · `)));
					if (rolePicks === 0) {
						assert.doesNotMatch(options[0], /unavailable|not in scope/);
						assert.ok(options.some(option => option.startsWith("implement · picker-extra/other (not in scope)")));
					}
					const pick = ++rolePicks;
					if (pick === 1) {
						assert.equal(readFileSync(userPath, "utf8"), original);
						return options[0];
					}
					if (pick === 2) {
						assert.equal(modelPicks, 1, "esc returns to roles without opening reasoning");
						assert.equal(readFileSync(userPath, "utf8"), original, "cancel does not write");
						return options[0];
					}
					assert.equal(pick, 3);
					assert.match(title, /Saved reasoning: max/);
					assert.match(options[0], /picker-cloud\/team\/new/);
					assert.match(options[0], /reasoning: max/);
					return undefined;
				},
				custom: async (create: Function) => {
					let result: string | undefined;
					const tui = { terminal: { rows: 30 }, requestRender: () => {} };
					let settle!: (value: unknown) => void;
					const settled = new Promise(resolve => { settle = resolve; });
					const component = await create(tui, ctx.ui.theme, getKeybindings(), (value: string | undefined) => { result = value; settle(value); });
					try {
						if (component instanceof BorderedLoader) return await settled;
						component.focused = true;
						const rendered = component.render(100).join("\n");
						assert.ok(rendered.includes("✓ current"));
						assert.ok(rendered.includes(selected));
						assert.ok(rendered.includes("Scope: ") && rendered.includes("toggle"), rendered);
						assert.ok(!rendered.includes("picker-extra"), rendered);
						assert.ok(!rendered.includes("picker-no-auth"));
							const pick = ++modelPicks;
						if (pick === 1) { component.handleInput("\x1b"); return result; }
						assert.equal(readFileSync(userPath, "utf8"), original, "declined model save does not write");
						assert.equal(confirms, pick === 2 ? 0 : 1);
						for (const char of "Fresh Model") component.handleInput(char);
						assert.match(component.render(100).join("\n"), /1\/2 scoped/);
						for (const width of [12, 40, 100]) assert.ok(component.render(width).every((line: string) => visibleWidth(line) <= width));
						tui.terminal.rows = 15;
						assert.ok(component.render(40).length <= 15);
						component.handleInput("\r");
						assert.equal(result, selected);
						return result;
					} finally { component.dispose(); }
				},
				confirm: async (_title: string, text: string) => {
					confirms++;
					assert.ok(text.includes(userPath));
					assert.match(text, confirms < 3 ? /→ picker-cloud\/team\/new/ : /medium → max/);
					assert.doesNotMatch(text, /offline/);
					if (confirms === 1) return false;
					return true;
				},
			},
		};
		const call = (params: unknown) => tool.execute(`models-${++sequence}`, params, undefined, undefined, testCtx);
		try {
			factory();
			await handlers.get("session_start")?.({}, testCtx);
			const running = await call({ kind: "recon", task: "hold" });
			const queued = await call({ kind: "recon", task: "queued" });
			assert.equal(queued.details.status, "queued");
			let unchangedRoles = 0, unchangedReasoning = 0;
			await commands.get("pi-delegate").handler("models", { ...testCtx, ui: { ...testCtx.ui,
				select: async (title: string, options: string[]) => {
					if (title.startsWith("Reasoning for")) {
						unchangedReasoning++;
						assert.ok(title.includes(oldModel));
						assert.doesNotMatch(title, /Saved model/);
						return undefined;
					}
					if (!title.startsWith("Delegate models")) throw new Error(`unexpected ${title}`);
					assert.ok(options[0].startsWith(`recon · ${oldModel} ·`));
					return ++unchangedRoles === 1 ? options[0] : undefined;
				},
				custom: async (create: Function) => {
					let result: string | undefined;
					const tui = { terminal: { rows: 30 }, requestRender: () => {} };
					const component = await create(tui, ctx.ui.theme, getKeybindings(), (value: string | undefined) => { result = value; });
					try {
						assert.ok(component.render(100).join("\n").includes("✓ current"));
						component.handleInput("\r");
						assert.equal(result, oldModel);
						return result;
					} finally { component.dispose(); }
				},
				confirm: async () => { throw new Error("current model must not confirm or save"); },
			} });
			assert.equal(unchangedReasoning, 1, "enter on the current model opens reasoning");
			assert.equal(unchangedRoles, 2);
			assert.equal(readFileSync(userPath, "utf8"), original, "current model does not write");
			await commands.get("pi-delegate").handler("models", testCtx);
			assert.equal(confirms, 3, notices.join("\n"));
			assert.equal(rolePicks, 3, notices.join("\n"));
			assert.equal(modelPicks, 3, notices.join("\n"));
			assert.ok(!notices.some(text => text.includes("Saved")), "save feedback stays in the dialog");
			assert.deepEqual(JSON.parse(readFileSync(userPath, "utf8")), { ...overlay, agents: {
				...overlay.agents, recon: { ...overlay.agents.recon, model: selected, thinking: "max" },
			} });
			const fresh = await call({ kind: "recon", task: "fresh" });
			assert.equal(fresh.details.model, selected);
			assert.equal(fresh.details.ok, true);
			finish!();
			await tracked.finished(running.details.jobId); await tracked.finished(queued.details.jobId);
			assert.deepEqual(launches.map(input => input.model), [oldModel, selected, oldModel]);
			assert.deepEqual(checks, [`${selected} medium read,bash`, `${selected} max read,bash`]);
			assert.ok(launches.every(input => !("offline" in input)));
			assert.deepEqual(launches.map(input => input.thinking), ["medium", "max", "medium"]);
			assert.ok(launches.every(input => input.tools.join(",") === "read,bash"));
			await handlers.get("session_shutdown")?.();
			factory(); // Reload from the saved overlay, not in-memory selections.
			assert.equal((await call({ kind: "recon", task: "restored" })).details.model, selected);
			assert.equal(launches.at(-1).thinking, "max");
			// Non-reasoning models expose only off; unknown models must not get a guessed list.
			const saved = readFileSync(userPath, "utf8");
			let fallbackRoles = 0, fallbackPickers = 0;
			await commands.get("pi-delegate").handler("models", { ...testCtx, scopedModels: [],
				ui: { ...testCtx.ui,
					select: async (title: string, options: string[]) => {
						if (!title.startsWith("Delegate models")) throw new Error(`unexpected ${title}`);
						if (fallbackRoles === 0) {
							assert.ok(options.some(option => option.startsWith("implement · picker-extra/other ·")));
							assert.ok(!options.some(option => option.includes("not in scope")));
						}
						return ++fallbackRoles === 1 ? options[0] : undefined;
					},
					custom: async (create: Function) => {
						fallbackPickers++;
						let result: string | undefined;
						const tui = { terminal: { rows: 30 }, requestRender: () => {} };
						const component = await create(tui, ctx.ui.theme, getKeybindings(), (value: string | undefined) => { result = value; });
						try {
							const text = component.render(100).join("\n");
							assert.ok(text.includes("picker-extra/other"), text);
							assert.ok(text.includes(selected));
							assert.ok(!text.includes("picker-no-auth"));
							assert.ok(!text.includes("Scope: ") && !text.includes("toggle"), text);
							assert.match(text, /3\/3 available/);
							component.handleInput("\x1b");
							return result;
						} finally { component.dispose(); }
					},
					confirm: async () => { throw new Error("empty scope preview must not save"); },
				},
			});
			assert.equal(fallbackRoles, 2);
			assert.equal(fallbackPickers, 1, "role selection opens the model picker immediately");
			assert.equal(readFileSync(userPath, "utf8"), saved);
			for (const known of [true, false]) {
				let picks = 0, reasoningPicks = 0;
				await commands.get("pi-delegate").handler("models", { ...testCtx,
					modelRegistry: {
						refresh: async () => {}, getError: () => undefined, getAvailable: () => [],
						getAll: () => known ? [{ provider: "picker-cloud", id: "team/new", reasoning: false }] : [],
					},
					ui: { ...testCtx.ui,
						custom: async () => { throw new Error("empty catalogue must not open the model picker"); },
						confirm: async () => { throw new Error("empty catalogue must not save"); },
						select: async (title: string, options: string[]) => {
							if (title.startsWith("Reasoning for")) {
								reasoningPicks++; assert.deepEqual(options, ["off"]);
								assert.match(title, /max \(unsupported for this model\)/);
								return undefined;
							}
							if (!title.startsWith("Delegate models")) throw new Error(`unexpected ${title}`);
							return ++picks === 1 ? options[0] : undefined;
						},
					},
				});
				assert.equal(reasoningPicks, known ? 1 : 0);
				assert.equal(picks, 2);
				assert.equal(readFileSync(userPath, "utf8"), saved);
			}
			assert.ok(notices.some(text => text.includes("Cannot determine reasoning levels")));
			// Tab reveals all available models; an out-of-scope choice saves.
			let allRoles = 0;
			await commands.get("pi-delegate").handler("models", { ...testCtx, ui: { ...testCtx.ui,
				select: async (title: string, options: string[]) => {
					if (title.startsWith("Reasoning for")) return undefined;
					if (!title.startsWith("Delegate models")) throw new Error(`unexpected ${title}`);
					return ++allRoles === 1 ? options.find(option => option.startsWith("review · ")) : undefined;
				},
				custom: async (create: Function) => {
					let result: string | undefined;
					const tui = { terminal: { rows: 30 }, requestRender: () => {} };
					let settle!: (value: unknown) => void;
					const settled = new Promise(resolve => { settle = resolve; });
					const component = await create(tui, ctx.ui.theme, getKeybindings(), (value: string | undefined) => { result = value; settle(value); });
					try {
						if (component instanceof BorderedLoader) return await settled;
						component.handleInput("\t");
						for (const char of "Unscoped") component.handleInput(char);
						assert.match(component.render(100).join("\n"), /1\/3 available/);
						component.handleInput("\r");
						return result;
					} finally { component.dispose(); }
				},
				confirm: async () => true,
			} });
			assert.equal(allRoles, 2);
			assert.equal(JSON.parse(readFileSync(userPath, "utf8")).agents.review.model, "picker-extra/other");
			// Clients without custom UI have no loader; the check still runs before the save.
			let plainRoles = 0;
			const checked = checks.length;
			await commands.get("pi-delegate").handler("models", { ...testCtx, mode: "rpc", ui: { ...testCtx.ui,
				custom: async () => undefined,
				select: async (title: string, options: string[]) => {
					if (title.startsWith("Reasoning for")) return undefined;
					if (title.startsWith("Model for")) return options.find(option => option.startsWith(selected));
					return ++plainRoles === 1 ? options.find(option => option.startsWith("oracle · ")) : undefined;
				},
				confirm: async () => true,
			} });
			assert.equal(checks.length, checked + 1);
			assert.ok(checks.at(-1)!.startsWith(`${selected} `));
			assert.equal(JSON.parse(readFileSync(userPath, "utf8")).agents.oracle.model, selected);
			return { roleModels: true, availableOnly: true, scopeToggle: true, searchable: true, cancellation: true, persisted: true, live: true, queuedUnchanged: true, noModelCalls: true };
		} finally {
			finish?.(); await handlers.get("session_shutdown")?.();
			if (skip === undefined) delete process.env.PI_DELEGATE_SKIP_USER_CONFIG; else process.env.PI_DELEGATE_SKIP_USER_CONFIG = skip;
		}
	});
	register("delegate-accounting-probe", async (ctx) => {
		assert.ok(pi.getCommands().some((c) => c.name === "pi-delegate"));
		const prompt = "Probe custom prompt";
		const archive = new ArchivedRun(archiveRoot(getAgentDir()), {
			parentSessionId: ctx.sessionManager.getSessionId(), parentSessionFile: ctx.sessionManager.getSessionFile(),
			toolCallId: "probe", kind: "recon", cwd: ctx.cwd, requestedModel: "local-qwen38/qwen38-q4km", thinking: "off", tools: ["read"],
		}, "probe task", prompt);
		archive.start("d0001");
		// Real native Pi session writer, no provider/model call. This verifies the header and CLI --session format.
		const child = SessionManager.open(archive.paths.session);
		assert.equal(child.getSessionId(), archive.data.runId);
		const message: any = { role: "assistant", api: "openai-completions", provider: "local-qwen38", model: "qwen38-q4km", content: [{ type: "text", text: "answer" }], timestamp: 1, stopReason: "stop", usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 155, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		child.appendMessage(message); archive.observe({ type: "message_end", message }); archive.observe({ type: "agent_settled" });
		await archive.finish({ status: "done", stopReason: "stop", exitCode: 0 });
		const handlers = new Map<string, Function>(); const commands = new Map<string, any>(); const entryRenderers = new Map<string, Function>();
		delegate({ ...pi, registerTool: () => {}, registerMessageRenderer: () => {}, registerEntryRenderer: (type: string, fn: Function) => entryRenderers.set(type, fn),
			registerCommand: (name: string, command: any) => commands.set(name, command), on: (event: string, fn: Function) => handlers.set(event, fn) } as unknown as ExtensionAPI);
		const statuses: Array<string | undefined> = []; const notices: string[] = []; const reports: string[] = [];
		const testCtx: any = { ...ctx, hasUI: true, ui: { ...ctx.ui,
			setStatus: (key: string, text: string | undefined) => { statuses.push(text); ctx.ui.setStatus(key, text); },
			notify: (text: string) => notices.push(text),
			select: async (report: string) => { reports.push(report); return undefined; },
		} };
		const entriesBefore = ctx.sessionManager.getEntries().length;
		await handlers.get("session_start")?.({}, testCtx);
		assert.equal(statuses.at(-1), "⑂ 155|100%");
		await commands.get("pi-delegate").handler("stats", testCtx);
		assert.ok(reports.at(-1)?.includes("Delegated: 155 tokens"));
		assert.ok(reports.at(-1)?.includes("Saved: unavailable"));
		assert.equal(notices.length, 0, "stats must not print notifications");
		await commands.get("pi-delegate").handler("stats", { ...testCtx, mode: "tui", ui: { ...testCtx.ui,
			custom: async (create: Function, options: { overlay?: boolean }) => {
				assert.equal(options.overlay, true, "stats must not compete with job boards for editor dock height");
				let closed = false;
				const tui = { terminal: { rows: 18 }, requestRender: () => {} };
				const view = create(tui, ctx.ui.theme, getKeybindings(), () => { closed = true; });
				const first = view.render(60).join("\n");
				assert.match(first, /pi-delegate · stats/);
				assert.match(first, /Delegated: 155 tokens/);
				for (let i = 0; i < 100; i++) view.handleInput("\x1b[B");
				assert.match(view.render(60).join("\n"), /Archive:/);
				for (const width of [20, 60, 100]) {
					const lines = view.render(width);
					assert.ok(lines.length <= tui.terminal.rows);
					assert.ok(lines.every((line: string) => visibleWidth(line) <= width));
				}
				view.handleInput("\x1b"); assert.equal(closed, true);
			},
		} });
		assert.equal(notices.length, 0);
		assert.equal(ctx.sessionManager.getEntries().length, entriesBefore, "stats must not inject model context");
		const contextBefore = JSON.stringify(ctx.sessionManager.buildSessionContext().messages);
		await commands.get("pi-delegate").handler("summary", { ...testCtx, mode: "tui" });
		const entry: any = ctx.sessionManager.getEntries().at(-1);
		assert.equal(entry.customType, "delegate-summary");
		assert.deepEqual(entry.data.rows, [{ jobId: "d0001", kind: "recon", model: "local-qwen38/qwen38-q4km", reasoning: "off", status: "done", durationMs: archive.data.durationMs, tokens: 155 }]);
		assert.equal(JSON.stringify(ctx.sessionManager.buildSessionContext().messages), contextBefore, "summary must stay out of model context");
		const card = entryRenderers.get("delegate-summary")!(entry, { expanded: false }, ctx.ui.theme);
		assert.match(card.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, ""), /\[delegate summary\][\s\S]*d0001 +recon +local-qwen38\/qwen38-q4km +off +done/);
		for (const width of [20, 60, 120]) assert.ok(card.render(width).every((line: string) => visibleWidth(line) <= width));
		await commands.get("pi-delegate").handler("summary", testCtx);
		assert.match(notices.at(-1) ?? "", /1 run · 1 done/, "non-TUI modes print the plain table as a notice");
		notices.length = 0;
		await handlers.get("session_start")?.({}, { ...testCtx, sessionManager: { getSessionId: () => "another-session", getBranch: () => [] } });
		assert.equal(statuses.at(-1), undefined);
		await handlers.get("session_start")?.({}, testCtx);
		assert.equal(statuses.at(-1), "⑂ 155|100%");
		await handlers.get("session_shutdown")?.(); assert.equal(statuses.at(-1), undefined);
		return { nativeSession: true, infobar: true, noModelCalls: true, resume: true };
	});
	register("delegate-view-probe", async () => {
		// Capture the real factory's tool and event handlers. Never spawn a delegate.
		let tool: any;
		const handlers = new Map<string, Function>();
		delegate({
			...pi,
			registerTool: (definition: any) => { if (definition.name === "delegate") tool = definition; },
			on: (event: string, handler: Function) => { handlers.set(event, handler); },
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		} as ExtensionAPI);
		const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, italic: (text: string) => text };
		const result = await tool.execute("invalid", { kind: "missing", task: "Offline" }, undefined, undefined, { cwd: process.cwd(), hasUI: false });
		assert.equal(result.details.ok, false);
		const message = "delegate refused: unknown role missing.";
		const outputs = [
			result,
			{ content: [{ type: "text", text: message }] }, // schema/host error without details
			{ content: [{ type: "text", text: message }], details: {} },
		];
		for (const output of outputs) {
			for (const expanded of [false, true]) {
				const panel = tool.renderResult(output, { expanded, isPartial: false }, theme, { state: {}, isError: true });
				assert.ok(panel.render(100).join("\n").includes(message), "error must be visible");
				assert.ok(panel.render(16).every((line: string) => visibleWidth(line) <= 16), "narrow rendering must fit");
			}
		}
		const success = { content: [{ type: "text", text: "answer" }], details: { ok: true, answer: "answer" } };
		const panel = tool.renderResult(success, { expanded: false, isPartial: false }, theme, { state: {}, isError: false });
		assert.equal(panel.render(100).join("\n").includes("answer"), true, "collapsed success must show an answer preview");
		const expanded = tool.renderResult(success, { expanded: true, isPartial: false }, theme, { state: {}, lastComponent: panel, isError: false });
		assert.ok(expanded.render(100).join("\n").includes("answer"));
		const archived = tool.renderResult({ details: { ok: true, sessionFile: "/private/session.jsonl", recordingError: "Recording incomplete" } }, { expanded: true, isPartial: false }, theme, { state: {}, isError: false });
		assert.ok(archived.render(100).join("\n").includes("Session: /private/session.jsonl"));
		assert.ok(archived.render(100).join("\n").includes("Recording incomplete"));
		assert.ok(archived.render(16).every((line: string) => visibleWidth(line) <= 16));
		const toolResult = handlers.get("tool_result");
		assert.deepEqual(toolResult?.({ toolName: "delegate", details: { ok: false } }), { isError: true });
		assert.deepEqual(toolResult?.({ toolName: "delegate_stop", details: { ok: false } }), { isError: true });
		assert.equal(toolResult?.({ toolName: "delegate", details: { ok: true } }), undefined);
		assert.equal(toolResult?.({ toolName: "other", details: { ok: false } }), undefined);
		assert.equal(toolResult?.({ toolName: "delegate" }), undefined);
		await handlers.get("session_shutdown")?.();
		return { errorsVisible: true, hostErrorsMarked: true };
	});
}
