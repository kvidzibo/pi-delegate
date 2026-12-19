# Opt-in review-comment generator

[review-comment.mjs](./review-comment.mjs) generates a private, cumulative Markdown review draft from the issues a pi-delegate review logs, and tells the parent whether a re-review is needed. Requires **Node >=22.19.0** and Git; no dependencies, credentials or network access. Nothing is activated by copying this example. It never publishes a comment; the parent verifies evidence and decides whether to post or update it.

## Setup

Point the hook at this script in a trusted, stable checkout to avoid maintaining a separate copy. Updates there change what runs on the next completion. In `/pi-delegate roles`, select `review`, then:

1. **Tools:** make sure `log_an_issue` is on. It is on by default; an overlay that replaces the role's tools or prompt must add it and tell the reviewer to log each defect (see [Issue log](../../delegate/README.md#issue-log)).
2. **Completion hook:** enter this JSON with real absolute paths; `node -p process.execPath` prints the Node path.

   ```json
   {"command":["/absolute/path/to/node","/absolute/path/to/checkout/examples/review-comment/review-comment.mjs","hook"],"timeoutMs":10000}
   ```

3. **Save role.** Finish outstanding delegates first.

For manual configuration, set `agents.review.completionHook`, preserve other settings, then `/reload`. Remove or disable the hook to stop future generation.

The hook reads the issue log (`severity`, `title`, `evidence`, optional `file` and `line`) and uses the reviewer's final response as the review summary. A malformed issue log fails the hook instead of producing a draft.

Saving a hook authorizes this trusted script for every accepted review job, including failure/cancellation, with your permissions and inherited environment. Treat repository content and model output as untrusted data, never commands. See [hook authority and delivery limits](../../delegate/README.md#completion-hooks).

## Review workflow

Include exactly one standalone context line in each review task:

```text
Review-comment: {"repository":"https://github.com/owner/repo","base":"1111111111111111111111111111111111111111","head":"2222222222222222222222222222222222222222","validation":[{"check":"Parent tests","result":"passed","details":"Replace with the actual command and observed result"}]}
```

- `repository`: the GitHub/Forgejo repository URL (not a PR URL), or `local` for a repository without remotes. Keep it the same across rounds. Use a separate feature worktree per PR or local task.
- `base`, `head`: full lowercase reviewed commit SHAs (40 or 64 characters).
- `validation`: checks **already performed by the parent**, never planned ones. Each needs `check`, `result` (`passed`, `failed`, `inconclusive`) and `details` (may be empty). An empty array is allowed but prevents a clean outcome.

The hook uses the archived acceptance-time task, not current `HEAD`. On terminal review completion, including worker failure/cancellation, it records metadata, the logged issues and the summary of a completed review under:

```text
<git-dir>/pi-review-comment/history.json
<git-dir>/pi-review-comment/comment.md
```

Find `<git-dir>` with `git rev-parse --absolute-git-dir`; the hook also reports paths in archived stderr. Missing/duplicate context, invalid data or a non-Git cwd fails explicitly.

**Local reviews (generator 2.3.0+):** set `"repository":"local"` in the same context line. The hook rejects this mode if `git remote` lists any remotes. Review and resolve findings as usual, but keep the report private. It shows full commit IDs and file locations without generating hosted links. The hook reports whether to re-review; it never merges or enforces a Git merge policy.

For every review:

1. Wait for the delegate's result message and check that it reports **Completion hook: succeeded**, followed by the hook's own lines:

   ```text
   Review 2: changes_required · Findings: 1 high · 2 low
   Re-review after fixes: required
   Comment draft: <git-dir>/pi-review-comment/comment.md
   ```

   **A running or failed hook may leave a stale draft. Never use it as the new result.**
2. Check that history contains that run ID and inspect the draft.
3. Independently verify findings, evidence and any pinned links. For local reviews, stop here and keep the history private.
4. For PRs, post the draft or update the existing comment and verify its published body. Never publish local artifact paths.
5. Retain history plus the published comment ID/URL for handoffs; restore missing history before replacing a comment.

The draft shows the latest review first, older reviews collapsed, full details and pinned source links. Headlines and resolution summaries are capped at 15 words; full text remains in Details. Findings begin `Unresolved`. A finding links to its source only when the reviewer gave a safe repository-relative `file`.

**Re-review after fixes** is `required` when any finding is high or critical, when there are more than two mediums, or when the review did not complete or may be partial. Lows never count. Otherwise fix or dismiss the remaining mediums and lows without another round.

| Outcome | Meaning |
| --- | --- |
| `clean` | Completed review, no findings, passing parent validation |
| `changes_required` | Completed review with findings, even when parent validation is incomplete |
| `incomplete` | No findings, but parent validation is missing, failed or inconclusive, recording failed, or the review may be partial: the parent requested a wrap-up or pi-delegate reported a runtime limitation |
| `failed` | Worker failed or was cancelled. Findings logged before it stopped are listed; rerun the review |
| `not_run` | Manual record only; no review attempted |

Empty findings and worker completion do not prove approval: a reviewer that describes defects in prose without calling `log_an_issue` still comes out `clean`, so read the summary. Details list **Limits** only when there are any: worker failures with their stop reason, wrap-up requests, pi-delegate runtime limitations, validation gaps and recording warnings. Recording warnings prevent automatic clean output; the parent must not silently dismiss them or invent verification.

## Corrections and recovery

From this example directory, substitute actual artifact paths and run ID:

```bash
node ./review-comment.mjs resolve HISTORY.json RUN_ID 1 \
  'Fixed in FULL_COMMIT_SHA; verified in Review 2' COMMENT.md
node ./review-comment.mjs render HISTORY.json COMMENT.md
```

- Use an actual full lowercase fix SHA (linked for hosted reviews). Record a dismissal reason when appropriate; claim verification only after re-review. Original findings and outcomes remain unchanged.
- The output argument writes atomically; **never redirect onto the canonical draft**.
- `--help` lists manual `add`, which the hook workflow does not need. Its optional third file is `{ "summary": …, "issues": [...] }`.

Identical run-ID/input retries are idempotent; conflicting reuse is rejected. Invalid input leaves history and draft unchanged. History saves before the draft, so an output failure can leave saved history and an old or missing draft. Check the error; recover with `render`, or replay the archived input:

```bash
node ./review-comment.mjs hook < /absolute/path/to/completion-hook-input.json
```

History written by generator 1.0.0 is upgraded on the next write; `render` reads it without rewriting it. After an upgrade that changes outcome rules, replaying a recorded run whose outcome or limits would change is rejected as conflicting reuse; history stays intact. Use `render` for those runs.

Do not hand-edit history, run parallel writers in one worktree, or remove a `history.json.lock` directory unless its writer is confirmed stopped. Inspect the recovered run and draft again before any parent publication.

## Tests

No model, network, delegation or publication is involved.

```bash
node --test tests/review-comment*.test.mjs      # from this directory; CLI tests, covered by CI
npm --prefix ../.. run test:review-integration  # not in CI: temporary Git repository, actual hook runner
```

When reviewing changes to this example, inspect the CI workflow and exact-head check status first; do not rerun CI-covered checks by default or claim pending checks passed. Run the relevant non-CI checks (`test:review-integration`; `test:load` requires `pi`) and record exact commands, working directory, reviewed SHA, observed results and any checks not run, with reasons.
