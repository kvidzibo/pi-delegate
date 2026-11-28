import assert from "node:assert/strict";
import { getKeybindings, stripTerminalSequences, Text, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { showJobs } from "../../delegate/jobs-view.ts";
import type { JobBoardState } from "../../delegate/panel.ts";

export async function uxProbe(ctx: any) {
	let view: any, closed = false;
	const tui = { terminal: { rows: 20 }, requestRender: () => {} };
	const screen = (width = 80) => view.render(width).map((line: string) => stripTerminalSequences(line).replace(/^│ ?| ?│$/g, "").trimEnd()).join("\n");
	let state: JobBoardState | undefined = { summary: "8 active", cards: Array.from({ length: 8 }, (_, i) => ({
		jobId: `d000${i + 1}`, kind: "review", model: "hosted/reviewer", reasoning: "high", status: i ? "queued" : "running",
		task: `Full task ${i + 1}: ` + "Inspect layout and navigation. ".repeat(6),
	})) };
	const lifetime = new AbortController();
	let reads = 0;
	const jobs = showJobs({ ...ctx, hasUI: true, mode: "tui", ui: { ...ctx.ui,
		custom: (create: Function) => new Promise<void>(resolve => {
			view = create(tui, ctx.ui.theme, getKeybindings(), () => { closed = true; view.dispose(); resolve(); });
		}),
	} }, () => { reads++; return state; }, lifetime.signal);
	try {
		assert.match(screen(), /8 active/); assert.match(screen(), /Full task 1/);
		for (const rows of [9, 10, 11]) {
			tui.terminal.rows = rows;
			assert.match(screen(), /review · hosted\/reviewer · d0001/, "keep a job row visible in short terminals");
		}
		tui.terminal.rows = 20;
		view.handleInput("\x1b[F"); assert.match(screen(), /Full task 8/);
		for (const width of [16, 40, 80]) {
			const lines = view.render(width); assert.ok(lines.length <= tui.terminal.rows);
			assert.ok(lines.every((line: string) => visibleWidth(line) <= width));
		}
		state = undefined; await new Promise(resolve => setTimeout(resolve, 550));
		assert.match(screen(), /No active delegates/); assert.match(screen(), /0 active/);
		lifetime.abort(); await jobs;
		assert.equal(closed, true, "session shutdown settles the open overlay");
		const before = reads;
		await new Promise(resolve => setTimeout(resolve, 550));
		assert.equal(reads, before, "shutdown stops polling even without a keypress");
	} finally { lifetime.abort(); view.dispose(); }
	// Real regular-mode compositing: parent output must not bleed through the panel.
	const terminal: any = { columns: 80, rows: 20, write() {}, hideCursor() {}, showCursor() {}, stop() {} };
	const real = new TuiMainScreen(terminal, false);
	const transcript = new Text("PARENT 0", 0, 0);
	real.addChild(transcript);
	const session = new AbortController();
	const overlay = showJobs({ ...ctx, hasUI: true, mode: "tui", ui: { ...ctx.ui,
		custom: (create: Function, options: any) => new Promise<void>(resolve => {
			const component = create(real, ctx.ui.theme, getKeybindings(), () => { real.hideOverlay(); component.dispose(); resolve(); });
			real.showOverlay(component, options.overlayOptions);
		}),
	} }, () => ({ summary: "one job", cards: [{ jobId: "d0001", kind: "review", model: "hosted/reviewer", task: "Inspect UI", status: "running" }] }), session.signal);
	try {
		for (const length of [1, 15, 35, 60]) {
			transcript.setText(Array.from({ length }, (_, i) => `PARENT ${i} `.repeat(8)).join("\n"));
			real.renderNow();
			const rendered = real.captureRenderState();
			const screen = rendered.previousLines.slice(rendered.previousViewportTop, rendered.previousViewportTop + terminal.rows).map(stripTerminalSequences);
			assert.match(screen[2], /╭.*pi-delegate · jobs/);
			assert.ok(screen[17].includes("╰"), "panel stays at fixed viewport coordinates while parent output grows");
			assert.ok(screen.slice(2, 18).every(line => !line.slice(4, 76).includes("PARENT")), "panel rows stay opaque");
		}
	} finally { session.abort(); await overlay; real.stop({ preserveScreen: true }); }
	return { jobs: true, navigation: true, disposal: true, noModelCalls: true };
}
