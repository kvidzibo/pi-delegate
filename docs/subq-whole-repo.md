# Whole-repository Q&A with SubQ Savant

An investigation from 6 December 2026: can a long-context model hold the whole
repository and answer the questions the parent would otherwise give to `recon`?
Nothing here is implemented in pi-delegate. The scripts are in
[`subq-whole-repo/`](subq-whole-repo/).

## Summary

- SubQ Savant (`subq-savant-1.4`, 4M-token context, preview) answered six real
  questions about this repository correctly. Of about 30 citations checked, one
  named the wrong file.
- Prefix caching is automatic. In these trials each prompt text behaved in one
  of two ways, here called fast and slow mode: fast prompts hit the cache on
  every repeat call, slow ones on about 40%. Appending one line to the snapshot
  could flip the mode.
- In fast mode SubQ took 4–22 seconds per question, about the same as `recon`
  (7.5–21 seconds). In slow mode it took 33–80 seconds.
- A `preload: "repo"` role option looks feasible. It has not been tested on a
  larger repository, where `recon` should have a harder time.

## Setup

- **Repository:** pi-delegate at `dd7da373`, a clean working tree.
- **Snapshot:** tracked files at `HEAD`, sorted by path, each line numbered.
  122 files, 1.07M characters, 298K tokens by SubQ's count. Tests are 53% of
  it.
- **Left out of a snapshot:** files that are not valid UTF-8 or contain a NUL
  byte, files over 2 MB, submodules, and four lockfile names
  (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `uv.lock`). Other
  lockfiles are included.
- **Request:** a fixed system prompt, the snapshot as one user message, then
  the question as a second user message. Each question is a fresh, stateless
  call, so the snapshot is a byte-identical prefix.
- **Parameters:** Chat Completions, `reasoning_effort: "low"`, `max_tokens`
  32000 for questions and 4000 for probes.

The six questions:

1. Where and how is nested delegation prevented, and where is the variable read?
2. Trace the path from the `delegate` tool call to the child process spawn.
3. Which roles ship in the default config, with which model, reasoning and tools?
4. How do automatic checkpoints decide when to fire, and where is the counter?
5. Where is the Redis connection pool configured? (A trap: there is none.)
6. What happens to a child on wrap-up versus kill?

## Accuracy

In the first run, about 30 cited locations were checked against the source
across all six answers. All matched except one: question 4 cited
`delegate/checkpoints.ts:142` for the checkpoint defaults, which are at
`delegate/config.ts:142`. The values it gave were right. The matches included
an 18-step call trace for question 2 and the kill-escalation timings for
question 6.

- Question 1 found every read and write of the variable in production code. It
  missed the reads in `delegate/tests/spawn.test.ts` and wrongly said the depth
  variable is never read; that test reads it.
- Question 5 said the repository has no Redis pool and pointed to the `flock`
  capacity broker instead.
- No answer came back blank. Reasoning used at most about 1,300 tokens.

The fast-mode run was not checked line by line; its citations differ somewhat
from the first run.

## Caching

The documentation states a cached-input price and a `cached_tokens` usage
field, and nothing about how the cache works. Observed behaviour:

- **Automatic prefix caching.** A longer snapshot reused the cached start of a
  shorter one (19,584 tokens cached on its first call).
- **Hits on both relays.** Hits appeared on both relay servers named in the
  `x-subq-relay-task-id` response header. Whether they share one cache was not
  established.
- **Granularity is small.** A hit covered everything except the last 6–86
  tokens of the prompt.
- **Lifetime is at least about 3 minutes.** A prefix still hit after about 3
  minutes. One prefix missed after about 25 minutes, which may be expiry,
  eviction or routing.
- **Use Chat Completions.** The documentation says the Responses endpoint
  always reports zero cached tokens.

## Fast and slow mode

In these trials each prompt text behaved in one of two ways, usually the same
on every repeat call (two to six calls for each text). Two 2K-token prompts
were exceptions: a slow first call (24 s and 64 s) was followed by a cache hit
in 3 s and 13 s.

| Mode | Trivial reply, full 298K snapshot | Cache hits |
|---|---|---|
| Fast | 8.5 s first call, 3–4 s after | every call after the first |
| Slow | 16–52 s | about 40% of calls |

What the trials show about the mode:

- **Size did not predict it.** A 2K-token prompt holding only `delegate/tg.ts` took 38–60
  seconds on three calls, while the full snapshot with a different last line
  took 3–9 seconds. Truncated snapshots of 20K, 94K, 130K, 193K and 211K tokens
  were fast; 231K and 250K were slow; a 135K snapshot without tests was slow.
- **`max_tokens` and the question did not change it.** Raising `max_tokens`
  from 4000 to 32000 and asking a real question left one fast prompt fast, and
  every call varied the question.
- **The text of the snapshot message did.** Appending or prepending a line such
  as `# salt 1` changed the mode for some salts.

Of 19 salts tried, 7 landed in slow mode: 5 of 14 on a 2K-token prompt and 2
of 5 on the full snapshot.

A likely explanation is that requests are routed by a hash of the prompt and
some backends are unhealthy. That is an inference; SubQ documents no such
routing, and the behaviour may change while the model is in preview.

## Comparison with recon

The same six questions, each given to one `recon` child (`gpt-6.1-terra`),
all six running in parallel:

| | Time per question | Accuracy |
|---|---|---|
| `recon` | 7.5–21 s | Correct; two citations off by one line; question 1 missed one place the variable is set |
| SubQ, slow mode | 33–80 s | Correct; one of about 30 checked citations named the wrong file; question 1 missed reads in a test file |
| SubQ, fast mode | 4–22 s | Not checked line by line |

SubQ is not faster than `recon` on a repository this size. Its advantages are
one call instead of an agent loop, and completeness on cross-file questions.

## What a role would need

A normal role cannot do this: its child reads files turn by turn, so the prefix
differs every time. The harness would have to:

1. Build the snapshot at a pinned commit and inject it as the first message of
   a tool-free, single-shot child.
2. Append `git diff` against the pinned commit, limited to the same paths as
   the snapshot, then the question. Re-pin when the diff grows large.
3. Add a salt line to the snapshot and time a trivial question on the first
   call. If it takes more than about 15 seconds, change the salt and retry.
   Keep the salt until the snapshot is re-pinned.
4. Require `path:line` citations so the parent can spot-check the answer.
5. Keep `max_tokens` high. Reasoning cannot be turned off and counts against
   it, so a low cap can return an empty answer that is still billed.

The whole repository goes to a third party, so the option should be opt-in for
each repository.

## Not tested

- The uncommitted-changes part: the working tree was clean, so the diff was
  empty.
- Repositories larger than 298K tokens.
- Questions that need judgement rather than lookup.
- Running it through Pi as a role.
- Cost: the investigation made roughly 150 calls and about 20M input tokens.
  The documentation lists Savant as free during preview and the marketing page
  lists $0.10 per 1M input tokens; actual billing was not checked.

## Reproduce

Both scripts need `SUBQ_API_KEY` and send the snapshot described under
[Setup](#setup) to `api.subq.ai`. `askrepo.py` also sends uncommitted changes
to the same paths, staged or not.

```bash
cd docs/subq-whole-repo

# Ask questions about a repository
python3 -I askrepo.py ~/path/to/repo "Where is auth handled?"

# Probe latency and cache hits for five salts, three calls each
for i in 0 1 2 3 4; do
  SALT=$'\n'"# salt $i" python3 -I cachetest.py ~/path/to/repo 3
done

# Use a salt that probed fast
SALT=$'\n# salt 1' python3 -I askrepo.py ~/path/to/repo "Where is auth handled?"
```

`EXCLUDE` takes a regular expression of paths to leave out of both the
snapshot and the diff, for example `EXCLUDE=test`. `cachetest.py` also reads
`SNAP_CHARS` to truncate the snapshot before the salt is added.
