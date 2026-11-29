import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { ISSUE_LOG_ENV, ISSUE_TOOL } from "./issue-protocol.ts";

const SEVERITIES = ["critical", "high", "medium", "low"] as const;

/** Private child extension: one appended JSON line per call, so logged issues outlive the worker. */
export default function issueLog(pi: ExtensionAPI): void {
	const path = process.env[ISSUE_LOG_ENV];
	if (!path) throw new Error("Missing delegate issue log path.");
	let count = 0;
	pi.registerTool({
		name: ISSUE_TOOL,
		label: "Log an issue",
		description: "Record one confirmed issue for the parent. Call it once per issue, as soon as the issue is confirmed: logged issues are kept even if you are interrupted. Do not repeat logged issues in your final response.",
		parameters: Type.Object({
			severity: StringEnum(SEVERITIES, { description: "Rate by realistic impact and likelihood." }),
			title: Type.String({ pattern: "^\\S+(?:[ \\t]+\\S+){0,14}$", description: "One-line headline, at most 15 words." }),
			evidence: Type.String({ minLength: 1, description: "What is wrong, the failure scenario and how you established it. Do not propose a fix." }),
			file: Type.Optional(Type.String({ minLength: 1, description: "Repository-relative path, when the issue has a location." })),
			line: Type.Optional(Type.Integer({ minimum: 1, description: "First affected line in file." })),
		}),
		async execute(_toolCallId, params) {
			const { severity, title, evidence, file, line } = params;
			const issue = { severity, title, evidence, ...(file !== undefined ? { file } : {}), ...(file !== undefined && line !== undefined ? { line } : {}) };
			appendFileSync(path, `${JSON.stringify(issue)}\n`, { encoding: "utf8", mode: 0o600 });
			return { content: [{ type: "text", text: `Logged issue #${++count}.` }], details: {} };
		},
	});
}
