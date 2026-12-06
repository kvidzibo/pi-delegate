# Whole-repository Q&A with SubQ Savant

Summary of an investigation from 6 December 2026: can a long-context model hold
the whole repository and answer the questions the parent would otherwise give
to `recon`? Nothing here is implemented in pi-delegate. The probe scripts are
in [`subq-whole-repo/`](subq-whole-repo/).

## Setup

- **Model:** `subq-savant-1.4` (4M-token context, preview), Chat Completions,
  `reasoning_effort: "low"`.
- **Repository:** pi-delegate at `dd7da373`: 122 tracked text files, 298K
  tokens by SubQ's count.
- **Request:** a fixed system prompt, the line-numbered snapshot as one user
  message, then the question. Each question is a fresh call, so the snapshot is
  a byte-identical prefix.
- **Questions:** six lookups about this repository, one of them a trap about
  something it does not contain.

## Findings

- **Accuracy:** in the first run, five of six answers were correct. The sixth
  was asked for every read of a variable and missed those in a test file. Of
  about 30 citations checked, one named the wrong file. The trap question was
  answered correctly. A later run cited the test file; its answers were not
  otherwise checked.
- **Caching:** prefix caching is automatic and undocumented. A cached prefix
  was still hit after about 3 minutes. The Responses endpoint reports no cached
  tokens, so use Chat Completions.
- **Fast and slow mode:** the full snapshot behaved in one of two ways,
  depending on its exact text. In fast mode a trivial reply took 3–9 seconds
  and every repeat call hit the cache; in slow mode it took 16–52 seconds and
  about 40% hit.
- **Salt:** appending a line such as `# salt 1` to the snapshot changed the
  mode. Of 19 salts tried, 7 started slow: 2 of 5 on the full snapshot and 5
  of 14 on a 2K-token prompt, where two of the slow ones were fast on the
  second call. Size, `max_tokens` and the question did not predict the mode.
  Routing by a hash of the prompt to backends of uneven health would explain
  this, but that is an inference.
- **Against `recon`:** the same questions took `recon` (`gpt-6.1-terra`)
  7.5–21 seconds each, with two citations off by one line. SubQ took 4–22
  seconds in fast mode and 33–80 seconds in slow mode.

## What a role would need

A normal role cannot do this, because its child reads files turn by turn and
the prefix differs every time. The harness would have to:

1. Inject a snapshot at a pinned commit as the first message of a tool-free,
   single-shot child, followed by the question. Uncommitted changes need a
   design of their own; the probe scripts do not send them.
2. Add a salt line to the snapshot, time a trivial first call, and change the
   salt if it takes more than about 15 seconds.
3. Require `path:line` citations so the parent can spot-check the answer.
4. Keep `max_tokens` high: SubQ documents that reasoning cannot be turned off
   and counts against it.

The whole repository goes to a third party, so the option should be opt-in for
each repository.

## Not tested

- Uncommitted changes: the working tree was clean, and the scripts send only
  committed files.
- Repositories larger than 298K tokens.
- Questions that need judgement rather than lookup.
- Running it through Pi as a role.
- Actual billing.

## Reproduce

Both scripts need `SUBQ_API_KEY`. They send tracked files at `HEAD` to
`api.subq.ai`, whichever directory of the repository is given. Left out: files
that are not valid UTF-8 or contain a NUL byte, files over 2 MB, submodules
and four lockfile names (`package-lock.json`, `pnpm-lock.yaml`,
`yarn.lock`, `uv.lock`). `EXCLUDE` takes a regular expression of further paths
to leave out.

```bash
cd docs/subq-whole-repo

# Probe five salts, three calls each
for i in 0 1 2 3 4; do
  SALT=$'\n'"# salt $i" python3 -I cachetest.py ~/path/to/repo 3
done

# Ask with a salt that probed fast
SALT=$'\n# salt 1' python3 -I askrepo.py ~/path/to/repo "Where is auth handled?"
```
