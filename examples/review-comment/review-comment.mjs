#!/usr/bin/env node
// Review-comment generator 2.3.0. Node.js 22+, standard library only.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const VERSION = '2.3.0';
const OUTCOMES = ['clean', 'changes_required', 'incomplete', 'failed', 'not_run'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
let savedHistory;
const HELP = `Review-comment generator ${VERSION} (Node.js 22+)
Usage:
  review-comment.mjs hook                  # pi-delegate completion JSON on stdin
  review-comment.mjs add HISTORY.json INPUT.json [REVIEW.json]
  review-comment.mjs resolve HISTORY.json RUN_ID FINDING_NUMBER RESOLUTION_TEXT [COMMENT.md]
  review-comment.mjs render HISTORY.json [COMMENT.md]
  review-comment.mjs --version

Writes private JSON history and prints the review report for a PR or local task.
Never posts or accesses the network. See the adjacent README.md for setup and input fields.
`;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}
function object(value, keys, label) {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value), `${label}: expected object`);
  requireThat(Object.keys(value).every(key => keys.includes(key)) && keys.every(key => Object.hasOwn(value, key)), `${label}: unexpected or missing fields`);
}
function string(value, label, empty = false) {
  requireThat(typeof value === 'string' && (empty || value.trim().length > 0) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value), `${label}: expected ${empty ? '' : 'nonempty '}text without control characters`);
}
// Model text may carry stray control characters; drop them instead of losing the review.
function printable(value) {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}
function strings(value, label) {
  requireThat(Array.isArray(value), `${label}: expected array`);
  value.forEach(item => string(item, label));
}
function prInfo(value) {
  if (value === 'local') return { url: value, repo: null };
  string(value, 'pr_url');
  requireThat(/^https?:\/\//.test(value) && !/\s/.test(value), 'pr_url: expected an absolute HTTP(S) URL without whitespace');
  const url = new URL(value);
  requireThat(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'pr_url: expected HTTP(S) PR URL without credentials, query or fragment');
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/(pull|pulls)\/([1-9][0-9]*))?\/?$/);
  requireThat(match, 'pr_url: expected /owner/repo, /owner/repo/pull/N or /owner/repo/pulls/N');
  // Reject URL normalization that would hide traversal or ambiguous separators.
  requireThat(!/%(?:2f|5c|2e)/i.test(value) && !value.includes('\\') && !/\/(?:\.|\.\.)\//.test(value), 'pr_url: unsafe path');
  const repo = `${url.origin}/${match[1]}/${match[2]}`.replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return { url: match[3] ? `${repo}/${match[3]}/${match[4]}` : repo, repo, github: match[3] === 'pull' || (!match[3] && url.hostname === 'github.com') };
}
function validateChecks(checks, label) {
  requireThat(Array.isArray(checks), `${label}: expected array`);
  for (const check of checks) {
    object(check, ['check', 'result', 'details'], label);
    string(check.check, 'check');
    string(check.details, 'details', true);
    requireThat(['passed', 'failed', 'inconclusive'].includes(check.result), `${label}: invalid result`);
  }
}
function safePath(path) {
  return !/^[\\\s]/.test(path) && !path.startsWith('/') && !path.includes('\\') && !/^[a-z]:/i.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..') && !/[\r\n\t]/.test(path);
}
function validateIssues(issues) {
  requireThat(Array.isArray(issues), 'issues: expected array');
  for (const issue of issues) {
    const keys = ['severity', 'title', 'evidence'];
    if (issue && Object.hasOwn(issue, 'file')) keys.push('file');
    if (issue && Object.hasOwn(issue, 'line')) keys.push('line');
    object(issue, keys, 'issue');
    requireThat(SEVERITIES.includes(issue.severity), 'issue: invalid severity');
    string(issue.title, 'title');
    string(issue.evidence, 'evidence');
    if (Object.hasOwn(issue, 'file')) string(issue.file, 'file');
    if (Object.hasOwn(issue, 'line')) requireThat(Object.hasOwn(issue, 'file') && Number.isSafeInteger(issue.line) && issue.line >= 1, 'issue: line needs a file and must be a positive integer');
  }
}
function validateInput(input, summary, issues) {
  const unattempted = input?.outcome === 'not_run';
  const keys = ['pr_url', 'id', 'outcome', 'validation', 'limits'];
  if (!unattempted) keys.push('model', 'reasoning', 'duration_ms', 'base', 'head');
  object(input, keys, 'input');
  const pr = prInfo(input.pr_url);
  requireThat(input.pr_url === pr.url, 'pr_url: history/input must use canonical URL');
  string(input.id, 'id');
  requireThat(OUTCOMES.includes(input.outcome), 'input: invalid outcome');
  strings(input.validation, 'validation');
  strings(input.limits, 'limits');
  if (!unattempted) {
    string(input.model, 'model');
    string(input.reasoning, 'reasoning');
    requireThat(input.model.split('/').at(-1).trim(), 'model: empty model name');
    requireThat(input.duration_ms === null || (Number.isSafeInteger(input.duration_ms) && input.duration_ms >= 0), 'duration_ms: expected nonnegative integer milliseconds or null');
    requireThat(typeof input.base === 'string' && typeof input.head === 'string' && SHA.test(input.base) && SHA.test(input.head), 'base/head: expected full lowercase commit SHAs');
  }
  if (summary !== null) string(summary, 'summary');
  validateIssues(issues);
  // A summary exists only for a completed review; a failed worker may still have logged issues.
  if (['clean', 'changes_required'].includes(input.outcome)) requireThat(summary !== null, 'outcome requires a completed review');
  if (['failed', 'not_run'].includes(input.outcome)) requireThat(summary === null, 'failed/not_run must not include a review summary');
  if (['incomplete', 'failed', 'not_run'].includes(input.outcome)) requireThat(input.limits.length > 0, 'outcome requires an explanation in limits');
  if (input.outcome === 'clean' || input.outcome === 'not_run') requireThat(issues.length === 0, 'outcome contradicts logged issues');
  if (input.outcome === 'clean') requireThat(input.limits.length === 0 && input.validation.length > 0, 'clean contradicts limits or missing parent validation');
}
// Version-1 runs stored the schema response. Text is regrouped, not dropped; a line range keeps its first line.
function upgradeRun(run) {
  const { response, ...rest } = run;
  const input = { ...run.input };
  const dispositions = input.limit_resolutions;
  delete input.limit_resolutions;
  if (!response) return { ...rest, input, summary: null, issues: [] };
  // In a clean run, a limit the parent disposed of is a validation record: clean has no open limits.
  const reviewerLimits = response.verification_limits.map((limit, index) => dispositions ? `Reviewer limit: ${limit} — Parent disposition: ${dispositions[index]}` : limit);
  const settled = input.outcome === 'clean';
  input.validation = [...response.checks.map(check => `${check.check}: ${check.result}${check.details ? ` — ${check.details}` : ''}`), ...(settled ? reviewerLimits : []), ...input.validation];
  if (!settled) input.limits = [...reviewerLimits, ...input.limits];
  return { ...rest, input, summary: `${response.scope}\n\nReviewer verdict: ${response.verdict}`,
    issues: response.findings.map(finding => ({ severity: finding.severity, title: finding.finding, evidence: finding.evidence, file: finding.path, line: finding.start_line })) };
}
function validateHistory(history) {
  object(history, ['version', 'pr_url', 'runs'], 'history');
  requireThat(history.version === 2, 'history: unsupported version');
  requireThat(prInfo(history.pr_url).url === history.pr_url && Array.isArray(history.runs) && history.runs.length > 0, 'history: invalid PR or empty runs');
  const ids = new Set();
  history.runs.forEach((run, index) => {
    object(run, ['number', 'input', 'summary', 'issues', 'resolutions'], 'run');
    validateInput(run.input, run.summary, run.issues);
    requireThat(run.number === index + 1 && run.input.pr_url === history.pr_url && !ids.has(run.input.id), 'history: invalid numbering, PR or duplicate run ID');
    ids.add(run.input.id);
    strings(run.resolutions, 'resolutions');
    requireThat(run.resolutions.length === run.issues.length, 'history: resolution count differs from issues');
  });
}
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function readHistory(path, optional = false) {
  try {
    requireThat(!lstatSync(path).isSymbolicLink(), 'history: symlinks are not supported');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
  let history = readJson(path);
  if (history?.version === 1 && Array.isArray(history.runs)) history = { ...history, version: 2, runs: history.runs.map(upgradeRun) };
  validateHistory(history);
  return history;
}
function html(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function text(value) {
  // Entities keep punctuation literal in both CommonMark and Forgejo's math parser.
  return html(value.replace(/\s+/g, ' ').trim()).replace(/[\\`*_{}\[\]()#!|~$]/g, char => `&#${char.codePointAt(0)};`);
}
function fullText(value, repo) {
  const content = html(value);
  return `<pre><code>${repo ? content.replace(/\b(?:[a-f0-9]{64}|[a-f0-9]{40})\b/g, sha => `<a href="${repo}/commit/${sha}">${sha}</a>`) : content}</code></pre>`;
}
function urlPart(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
function diffText({ base, head }, repo) {
  if (!repo) return `\`${base}…${head}\``;
  return `[\`${base.slice(0, 7)}…${head.slice(0, 7)}\`](${repo}/compare/${base}...${head})`;
}
function resolutionText(value, repo) {
  if (!repo) return text(value);
  // Only full commit IDs become links; all other text is escaped, never raw Markdown.
  return text(value).replace(/\b(?:[a-f0-9]{64}|[a-f0-9]{40})\b/g, sha => `[\`${sha.slice(0, 7)}\`](${repo}/commit/${sha})`);
}
function excerpt(value) {
  const words = value.trim().split(/\s+/);
  return words.slice(0, 15).join(' ') + (words.length > 15 ? '…' : '');
}
function severityCounts(issues) {
  return SEVERITIES.flatMap(severity => {
    const count = issues.filter(issue => issue.severity === severity).length;
    return count ? [`${count} ${severity}`] : [];
  }).join(' · ');
}
function render(history) {
  const pr = prInfo(history.pr_url);
  return [...history.runs].reverse().map((run, position) => {
    const { input, summary, issues } = run;
    const issueSummary = severityCounts(issues) || (summary === null ? 'not assessed' : '0');
    // Only a safe repository-relative path becomes a pinned link.
    const sources = issues.map(issue => pr.repo && issue.file && safePath(issue.file)
      ? `${pr.repo}/${pr.github ? 'blob' : 'src/commit'}/${input.head}/${issue.file.split('/').map(urlPart).join('/')}${issue.line ? `#L${issue.line}` : ''}` : null);
    const lines = input.outcome === 'not_run'
      ? [`### Review ${run.number} — Not run`, `**Outcome:** ${input.outcome}`]
      : [
        `### Review ${run.number} — ${text(input.model.includes('/') ? input.model.slice(input.model.indexOf('/') + 1) : input.model)} · Reasoning: ${text(input.reasoning)}`,
        `**Outcome:** ${input.outcome} · **Duration:** ${input.duration_ms === null ? 'Unknown' : `${Math.round(input.duration_ms / 1000)}s`} · **Diff:** ${diffText(input, pr.repo)}`,
      ];
    lines.push('', `**Findings:** ${issueSummary}`);
    if (issues.length) {
      lines.push('', '| # | Severity | Finding | Resolution |', '|---|---|---|---|');
      issues.forEach((issue, index) => {
        const title = text(excerpt(issue.title));
        lines.push(`| ${index + 1} | ${issue.severity} | ${sources[index] ? `[${title}](${sources[index]})` : title} | ${resolutionText(excerpt(run.resolutions[index]), pr.repo)} |`);
      });
    }
    lines.push('', '<details><summary>Details</summary>', '');
    if (summary !== null) lines.push('**Summary:**', '', fullText(summary), '');
    issues.forEach((issue, index) => {
      const label = issue.file ? `${text(issue.file)}${issue.line ? `:${issue.line}` : ''}` : '';
      lines.push(`**Finding ${index + 1} — ${issue.severity}:**${label ? ` ${sources[index] ? `[${label}](${sources[index]})` : label}` : ''}`, '',
        fullText(issue.title), '', '**Evidence:**', '', fullText(issue.evidence), '',
        '**Resolution:**', '', fullText(run.resolutions[index], pr.repo), '');
    });
    lines.push('', '**Validation:**', ...input.validation.map(item => `\n${fullText(item)}\n`));
    if (!input.validation.length) lines.push('None recorded.');
    if (input.limits.length) lines.push('', '**Limits:**', ...input.limits.map(item => `\n${fullText(item)}\n`));
    lines.push('', '</details>');
    const section = lines.join('\n');
    if (position === 0) return section;
    return `<details><summary>Review ${run.number} — ${input.outcome} | Findings: ${issueSummary}</summary>\n\n${section}\n\n</details>`;
  }).join('\n\n') + '\n';
}
function locked(path, operation) {
  const lock = `${path}.lock`;
  mkdirSync(lock, { mode: 0o700 });
  try { return operation(); } finally { rmdirSync(lock); }
}
function mutate(path, operation, artifactPath) {
  return locked(path, () => {
    let temporary;
    try {
      const history = operation(readHistory(path, true));
      validateHistory(history);
      const markdown = render(history);
      temporary = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(history, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
      savedHistory = path;
      temporary = undefined;
      if (artifactPath) atomicFile(artifactPath, markdown);
      return markdown;
    } finally { if (temporary) unlinkSync(temporary); }
  });
}
function addRun(path, input, summary, issues, artifactPath) {
  input.pr_url = prInfo(input.pr_url).url;
  validateInput(input, summary, issues);
  let number;
  const markdown = mutate(path, history => {
    history ??= { version: 2, pr_url: input.pr_url, runs: [] };
    requireThat(history.pr_url === input.pr_url, 'history belongs to another PR or repository');
    const prior = history.runs.find(run => run.input.id === input.id);
    if (prior) {
      requireThat(isDeepStrictEqual(prior.input, input) && prior.summary === summary && isDeepStrictEqual(prior.issues, issues), 'conflicting reuse of run ID');
    } else {
      history.runs.push({ number: history.runs.length + 1, input, summary, issues, resolutions: issues.map(() => 'Unresolved') });
    }
    number = (prior ?? history.runs.at(-1)).number;
    return history;
  }, artifactPath);
  return { markdown, number };
}
function atomicFile(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function completionHook(payload) {
  requireThat(payload?.version === 2 && payload.event === 'delegate.completed' && payload.role === 'review', 'hook: expected a version-2 review completion');
  requireThat(payload.status === 'done' || payload.status === 'failed', 'hook: worker must be terminal');
  string(payload.runId, 'runId');
  string(payload.cwd, 'cwd');
  string(payload.paths?.task, 'task archive path');
  string(payload.paths?.issues, 'issue log path');
  requireThat(typeof payload.response?.text === 'string', 'hook: missing response text');
  // Read only the acceptance-time task, never the worker's prose or current HEAD.
  const lines = readFileSync(payload.paths.task, 'utf8').split(/\r?\n/).filter(line => /^\s*Review-comment\s*:/i.test(line));
  requireThat(lines.length === 1 && lines[0].startsWith('Review-comment: '), 'hook: task must have exactly one well-formed Review-comment: JSON context line');
  const context = JSON.parse(lines[0].slice('Review-comment: '.length));
  object(context, ['repository', 'base', 'head', 'validation'], 'hook context');
  validateChecks(context.validation, 'parent validation');
  const target = prInfo(context.repository);
  if (target.repo) {
    requireThat(target.url === target.repo, 'hook context: use a repository URL, not a PR URL');
  } else {
    const remotes = execFileSync('git', ['-C', payload.cwd, 'remote'], { encoding: 'utf8', timeout: 5000 });
    requireThat(!remotes.trim(), 'hook context: local review requires a repository without remotes');
  }
  // One JSON line per log_an_issue call; the file is absent when none was logged.
  const issues = existsSync(payload.paths.issues)
    ? readFileSync(payload.paths.issues, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line, (_key, value) => typeof value === 'string' ? printable(value) : value))
    : [];
  const done = payload.status === 'done';
  const summary = done ? printable(payload.response.text).trim() || 'No summary returned.' : null;
  const input = {
    pr_url: target.url, id: payload.runId, model: payload.model ?? payload.requestedModel ?? 'Unknown',
    reasoning: payload.reasoning ?? 'Unknown', duration_ms: payload.durationMs ?? null,
    base: context.base, head: context.head, outcome: !done ? 'failed' : issues.length ? 'changes_required' : 'clean',
    validation: context.validation.map(check => `${check.check}: ${check.result}${check.details ? ` — ${check.details}` : ''}`), limits: [],
  };
  requireThat(payload.stopReason == null || typeof payload.stopReason === 'string', 'hook: invalid stopReason');
  const stop = payload.stopReason ? printable(payload.stopReason).trim() : '';
  if (!done) input.limits.push(`Worker ${payload.status}${stop ? ` (stop reason: ${stop})` : ''}; the review did not complete${issues.length ? `. Issues logged before it stopped are listed` : ''}.`);
  // Gaps prevent approval but never hide required changes.
  if (input.outcome === 'clean' && (!context.validation.length || context.validation.some(check => check.result !== 'passed'))) {
    input.outcome = 'incomplete';
    input.limits.push('Parent validation is missing, failed or inconclusive.');
  }
  // Runtime signals only, never reviewer prose: a wrapped or cut-short review may be partial.
  // Older pi-delegate versions omit these fields; present but malformed ones fail closed.
  const outcome = payload.outcome ?? { limitations: [] };
  requireThat(typeof outcome === 'object' && !Array.isArray(outcome), 'hook: invalid outcome');
  strings(outcome.limitations, 'outcome limitations');
  requireThat(payload.wrapRequested == null || typeof payload.wrapRequested === 'boolean', 'hook: invalid wrapRequested');
  const partial = done && (payload.wrapRequested === true || outcome.limitations.length > 0);
  if (payload.wrapRequested) input.limits.push('The parent asked the reviewer to wrap up early; coverage may be partial.');
  input.limits.push(...outcome.limitations.map(limit => `Delegate runtime limitation: ${limit}.`));
  if (partial && input.outcome === 'clean') input.outcome = 'incomplete';
  if (payload.recordingError) {
    string(payload.recordingError, 'recordingError');
    input.limits.push(payload.recordingError);
    if (input.outcome === 'clean') input.outcome = 'incomplete';
  }
  validateInput(input, summary, issues);
  // Each feature worktree has its own Git directory, so unrelated PRs cannot mix.
  const gitDir = execFileSync('git', ['-C', payload.cwd, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8', timeout: 5000 }).trim();
  const directory = join(gitDir, 'pi-review-comment');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const historyPath = join(directory, 'history.json');
  const commentPath = join(directory, 'comment.md');
  const { number } = addRun(historyPath, input, summary, issues, commentPath);
  process.stderr.write(`Review comment: ${commentPath}\nHistory: ${historyPath}\n`);
  // pi-delegate returns this to the parent with the worker result.
  const count = (...severities) => issues.filter(issue => severities.includes(issue.severity)).length;
  const rereview = !done || partial || count('critical', 'high') > 0 || count('medium') > 2;
  const reason = !done ? ' (the review did not complete; rerun it)' : partial ? ' (the review may be partial; rerun it)' : '';
  return `Review ${number}: ${input.outcome} · Findings: ${severityCounts(issues) || (done ? '0' : 'not assessed')}\nRe-review after fixes: ${rereview ? 'required' : 'not required'}${reason}\nComment draft: ${commentPath}\n`;
}
function main(args) {
  if (args.length === 1 && args[0] === '--version') return `${VERSION}\n`;
  if (args.length === 1 && args[0] === '--help') return HELP;
  const [command, file, ...rest] = args;
  requireThat(file, HELP);
  const path = resolve(file);
  if (command === 'render' && rest.length <= 1) {
    if (!rest.length) return render(readHistory(path));
    const output = resolve(rest[0]);
    requireThat(output !== path, 'comment output must differ from history');
    return locked(path, () => {
      const markdown = render(readHistory(path));
      atomicFile(output, markdown);
      return markdown;
    });
  }
  if (command === 'add' && (rest.length === 1 || rest.length === 2)) {
    const input = readJson(rest[0]);
    const review = rest.length === 2 ? readJson(rest[1]) : { summary: null, issues: [] };
    object(review, ['summary', 'issues'], 'review');
    return addRun(path, input, review.summary, review.issues).markdown;
  }
  if (command === 'resolve' && (rest.length === 3 || rest.length === 4)) {
    const [id, number, resolution, file] = rest;
    const output = file === undefined ? undefined : resolve(file);
    requireThat(output !== path, 'comment output must differ from history');
    string(resolution, 'resolution');
    requireThat(/^[1-9][0-9]*$/.test(number) && Number.isSafeInteger(Number(number)), 'finding number must be a positive integer');
    return mutate(path, history => {
      requireThat(history !== null, 'history does not exist');
      const run = history.runs.find(entry => entry.input.id === id);
      requireThat(run && Number(number) <= run.resolutions.length, 'unknown run or finding number');
      run.resolutions[Number(number) - 1] = resolution;
      return history;
    }, output);
  }
  throw new Error(HELP);
}

try {
  const args = process.argv.slice(2);
  const markdown = args.length === 1 && args[0] === 'hook' ? completionHook(JSON.parse(readFileSync(0, 'utf8'))) : main(args);
  await new Promise((done, fail) => {
    process.stdout.once('error', fail);
    process.stdout.write(markdown, error => error ? fail(error) : done());
  });
} catch (error) {
  process.stderr.write(`review-comment: ${error.message}\n`);
  if (savedHistory) process.stderr.write(`History saved to ${savedHistory}; use render to recover the comment, or retry the identical input.\n`);
  process.exitCode = 1;
}
