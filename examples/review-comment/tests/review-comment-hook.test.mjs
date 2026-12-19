import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../review-comment.mjs', import.meta.url));

test('automatic review hook records archived acceptance context and terminal reviewer outcomes', () => {
  const cwd = mkdtempSync('/tmp/review-comment-hook-');
  const task = join(cwd, 'archived-task.md');
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const repository = 'https://github.com/owner/repo';
  const context = { repository, base, head, validation: [{ check: 'Parent ran focused tests', result: 'passed', details: '' }] };
  const issuesFile = join(cwd, 'issues.jsonl');
  const summary = 'Reviewed the feature diff; focused tests passed locally.';
  const payload = {
    version: 2, event: 'delegate.completed', role: 'review', status: 'done',
    runId: 'review-clean', jobId: 'job-clean', model: 'provider/reviewer',
    requestedModel: 'provider/requested', reasoning: 'high', cwd, durationMs: 37600,
    paths: { task, issues: issuesFile }, recordingError: null,
    response: { text: summary },
  };
  // What log_an_issue appends: one JSON line per call; no file when nothing was logged.
  const logged = issues => issues.length ? writeFileSync(issuesFile, issues.map(issue => `${JSON.stringify(issue)}\n`).join('')) : rmSync(issuesFile, { force: true });
  const archive = (value = context) => writeFileSync(task, `Review this accepted diff.\nReview-comment: ${JSON.stringify(value)}\n`);
  const invoke = value => spawnSync(process.execPath, [script, 'hook'], {
    cwd, input: JSON.stringify(value), encoding: 'utf8', timeout: 10000,
  });
  let directory;
  let history;
  let comment;
  const state = () => JSON.parse(readFileSync(history, 'utf8'));
  const snapshot = () => [readFileSync(history), readFileSync(comment)];
  const unchanged = before => assert.deepEqual(snapshot(), before, 'rejection must preserve both artifacts byte-for-byte');
  const reject = value => {
    const before = snapshot();
    const result = invoke(value);
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0, 'invalid completion unexpectedly accepted');
    assert.equal(result.stdout, '');
    unchanged(before);
    assert.equal(existsSync(`${history}.lock`), false);
    assert.deepEqual(readdirSync(directory).sort(), ['comment.md', 'history.json']);
  };
  const accept = (value, outcome, findings, rereview) => {
    const result = invoke(value);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    // pi-delegate returns stdout to the parent: the decision, never the review text.
    assert.equal(result.stdout, `Review ${state().runs.length}: ${outcome} · Findings: ${findings}\nRe-review after fixes: ${rereview}\nComment draft: ${comment}\n`);
    assert.ok(result.stderr.includes(history));
    assert.ok(result.stderr.includes(comment));
    const latest = state().runs.at(-1);
    assert.equal(latest.input.id, value.runId);
    assert.equal(latest.input.outcome, outcome);
    assert.deepEqual(readdirSync(directory).sort(), ['comment.md', 'history.json'], 'no temporary files or lock remain');
    for (const path of [history, comment]) assert.equal(statSync(path).mode & 0o777, 0o600);
    return latest;
  };
  let sequence = 0;
  const completion = (issues = [], overrides = {}) => {
    logged(issues);
    return { ...payload, runId: `review-${++sequence}`, jobId: `job-${sequence}`, ...overrides };
  };
  try {
    const init = spawnSync('git', ['init', '-b', 'feature'], { cwd, encoding: 'utf8' });
    assert.equal(init.error, undefined);
    assert.equal(init.status, 0, init.stderr);
    const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' });
    assert.equal(gitDir.status, 0, gitDir.stderr);
    directory = join(gitDir.stdout.trim(), 'pi-review-comment');
    history = join(directory, 'history.json');
    comment = join(directory, 'comment.md');
    archive();
    // No commits exist: acceptance-time SHAs, not HEAD, must drive the draft.
    const first = accept(payload, 'clean', '0', 'not required');
    assert.deepEqual(first.input, {
      pr_url: repository, id: payload.runId, model: payload.model, reasoning: payload.reasoning,
      duration_ms: payload.durationMs, base, head, outcome: 'clean', validation: ['Parent ran focused tests: passed'], limits: [],
    });
    assert.deepEqual([first.summary, first.issues, first.resolutions], [summary, [], []]);
    assert.equal(state().version, 2);
    assert.equal(state().pr_url, repository);
    const initialComment = readFileSync(comment, 'utf8');
    assert.match(initialComment, /### Review 1 — reviewer · Reasoning: high/);
    assert.match(initialComment, /\*\*Duration:\*\* 38s\b/);
    assert.ok(initialComment.includes(`${repository}/compare/${base}...${head}`));
    assert.doesNotMatch(initialComment, /\/pulls?\/\d+|provider\//);
    const initial = snapshot();
    accept(payload, 'clean', '0', 'not required');
    unchanged(initial);
    reject({ ...payload, durationMs: 1 }); // Stable run ID cannot overwrite prior metadata.

    const sentinel = join(cwd, 'must-not-exist');
    const malicious = `$(touch ${sentinel}); touch ${sentinel}`;
    archive({ ...context, validation: [...context.validation, { check: malicious, result: 'passed', details: '' }] });
    const finding = { severity: 'high', title: malicious, evidence: 'Observed a reproducible failure', file: 'src/a b#c.ts', line: 3 };
    const low = { severity: 'low', title: 'Typo in help text', evidence: 'Seen in --help output' };
    const changed = accept(completion([finding, low], { response: { text: `${malicious}\x1b[31m` } }), 'changes_required', '1 high · 1 low', 'required');
    assert.deepEqual(changed.issues, [finding, low]);
    assert.deepEqual(changed.resolutions, ['Unresolved', 'Unresolved']);
    assert.equal(changed.summary, `${malicious}[31m`, 'control characters are dropped, not fatal');
    const markdown = readFileSync(comment, 'utf8');
    assert.ok(markdown.includes(`${repository}/blob/${head}/src/a%20b%23c.ts#L3)`));
    assert.match(markdown, /\| 2 \| low \| Typo in help text \| Unresolved \|/, 'an issue without a location is listed unlinked');
    assert.ok(markdown.indexOf('### Review 2') < markdown.indexOf('### Review 1'));
    assert.equal(existsSync(sentinel), false, 'neither task context nor logged text may execute shell commands');
    archive();
    // Severities decide the next round: any high or critical issue, or more than two mediums. Lows never count.
    const medium = { ...low, severity: 'medium' };
    accept(completion([low, low, low]), 'changes_required', '3 low', 'not required');
    accept(completion([medium, medium, low, low, low]), 'changes_required', '2 medium · 3 low', 'not required');
    accept(completion([medium, medium, medium]), 'changes_required', '3 medium', 'required');
    accept(completion([{ ...low, severity: 'high' }]), 'changes_required', '1 high', 'required');
    accept(completion([{ ...low, severity: 'critical' }]), 'changes_required', '1 critical', 'required');
    for (const result of ['failed', 'inconclusive']) {
      archive({ ...context, validation: [{ check: 'Parent check', result, details: 'Not passed' }] });
      accept(completion(), 'incomplete', '0', 'not required');
      // Gaps prevent approval but never hide required changes.
      accept(completion([finding]), 'changes_required', '1 high', 'required');
    }
    archive({ ...context, validation: [] });
    accept(completion(), 'incomplete', '0', 'not required');
    archive();
    accept(completion([], { recordingError: 'Recording could not be saved' }), 'incomplete', '0', 'not required');
    // Runtime signals that the review may be partial block a clean outcome and require another round.
    const wrapped = accept(completion([], { wrapRequested: true, outcome: { limitations: ['unanswered-wrap'] } }), 'incomplete', '0', 'required (the review may be partial; rerun it)');
    assert.deepEqual(wrapped.input.limits, ['The parent asked the reviewer to wrap up early; coverage may be partial.', 'Delegate runtime limitation: unanswered-wrap.']);
    assert.match(readFileSync(comment, 'utf8').split('<details><summary>Review')[0], /\*\*Limits:\*\*[\s\S]*wrap up early/);
    accept(completion([low], { wrapRequested: true }), 'changes_required', '1 low', 'required (the review may be partial; rerun it)');
    accept(completion([], { wrapRequested: null, outcome: null, stopReason: null }), 'clean', '0', 'not required');
    archive({ ...context, validation: [] });
    assert.deepEqual(accept(completion([], { wrapRequested: true }), 'incomplete', '0', 'required (the review may be partial; rerun it)').input.limits,
      ['Parent validation is missing, failed or inconclusive.', 'The parent asked the reviewer to wrap up early; coverage may be partial.'], 'independent gaps are all listed');
    archive();
    assert.equal(accept(completion([], { response: { text: ' \n' } }), 'clean', '0', 'not required').summary, 'No summary returned.');
    // A failed or cancelled worker never yields a review, but keeps what it logged.
    const cancelled = accept(completion([], { status: 'failed', stopReason: 'aborted', response: { text: `Worker cancelled: ${malicious}` } }), 'failed', 'not assessed', 'required (the review did not complete; rerun it)');
    assert.deepEqual(cancelled.input.limits, ['Worker failed (stop reason: aborted); the review did not complete.']);
    assert.deepEqual([cancelled.summary, cancelled.issues, cancelled.resolutions], [null, [], []], 'failed prose must never become a review');
    const partial = accept(completion([finding], { status: 'failed', response: { text: '' } }), 'failed', '1 high', 'required (the review did not complete; rerun it)');
    assert.deepEqual([partial.summary, partial.issues], [null, [finding]]);
    assert.match(readFileSync(comment, 'utf8').split('<details><summary>Review')[0], /\*\*Outcome:\*\* failed[\s\S]*\*\*Findings:\*\* 1 high[\s\S]*Issues logged before it stopped are listed/);
    assert.equal(existsSync(sentinel), false);

    for (const contents of [
      'No acceptance context\n',
      ` Review-comment: ${JSON.stringify(context)}\n`,
      `Review-comment: ${JSON.stringify(context)}\nReview-comment: ${JSON.stringify(context)}\n`,
      `Review-comment: ${JSON.stringify(context)}\nReview-comment:${JSON.stringify(context)}\n`,
      `Review-comment: ${JSON.stringify(context)}\n Review-comment: ${JSON.stringify(context)}\n`,
      `Review-comment: ${JSON.stringify(context)}\nreview-comment: ${JSON.stringify(context)}\n`,
    ]) {
      writeFileSync(task, contents);
      reject(completion());
    }
    for (const invalid of [
      { ...context, base: 'HEAD' }, { ...context, validation: 'not an array' },
      { ...context, validation: ['Parent tests failed'] },
      { ...context, validation: [{ check: 'Test', result: 'unknown', details: '' }] },
      { ...context, repository: `${repository}/pull/123` }, { ...context, extra: true },
    ]) {
      archive(invalid);
      reject(completion());
    }
    archive();
    for (const overrides of [
      { role: 'implement' }, { version: 1 }, { model: 42 }, { durationMs: -1 }, { runId: '' },
      { response: {} }, { paths: { task } }, { wrapRequested: 'yes' }, { stopReason: 7 }, { outcome: { limitations: [''] } }, { outcome: false }, { outcome: [] }, { outcome: {} }, { outcome: { limitations: null } },
    ]) reject(completion([], overrides));
    // The issue log is model-written data: anything but well-formed issues fails closed.
    reject(completion([{ ...finding, severity: 'urgent' }]));
    reject(completion([{ ...finding, suggestion: 'Rewrite it' }]));
    reject(completion([{ severity: 'low', title: 'No evidence' }]));
    logged([finding]); writeFileSync(issuesFile, '{"severity":"high","title":"Torn', { flag: 'a' });
    reject({ ...payload, runId: 'torn', jobId: 'torn' });
    logged([]);

    const beforeLock = snapshot();
    mkdirSync(`${history}.lock`);
    try {
      const locked = invoke(completion());
      assert.equal(locked.error, undefined, 'existing lock must fail fast, not time out');
      assert.notEqual(locked.status, 0);
      assert.equal(locked.stdout, '');
      assert.ok(statSync(`${history}.lock`).isDirectory(), 'must not steal an existing lock');
      unchanged(beforeLock);
    } finally {
      rmSync(`${history}.lock`, { recursive: true });
    }
    assert.deepEqual(state().runs.map(run => run.number), state().runs.map((_, index) => index + 1));
    assert.deepEqual(readdirSync(directory).sort(), ['comment.md', 'history.json']);

    // The local loop uses the same severity rules without inventing hosted links.
    archive({ ...context, repository: 'local' });
    reject(completion()); // Never mix local and PR history.
    const local = join(cwd, 'local');
    assert.equal(spawnSync('git', ['init', '-b', 'main', local]).status, 0);
    directory = join(local, '.git', 'pi-review-comment');
    history = join(directory, 'history.json');
    comment = join(directory, 'comment.md');
    const run = accept(completion([finding], { cwd: local }), 'changes_required', '1 high', 'required');
    assert.equal(run.input.pr_url, 'local');
    const fix = spawnSync(process.execPath, [script, 'resolve', history, run.input.id, '1', `Fixed in ${head}`, comment]);
    assert.equal(fix.status, 0, fix.stderr.toString());
    accept(completion([], { cwd: local }), 'clean', '0', 'not required');
    const report = readFileSync(comment, 'utf8');
    assert.ok(report.includes(`${base}…${head}`) && report.includes(`Fixed in ${head}`));
    assert.doesNotMatch(report, /href=|\]\(/);
    assert.equal(spawnSync('git', ['-C', local, 'remote', 'add', 'origin', repository]).status, 0);
    reject(completion([], { cwd: local }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
