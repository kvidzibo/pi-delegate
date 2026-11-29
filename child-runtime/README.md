# child-runtime

Helpers for running Pi child processes over RPC. This is an internal library, not a standalone command or automatically loaded extension.

Use [`runPiChild` and its input/result types](spawn.ts) for the runtime contract. The [`runChild` adapter](../delegate/spawn.ts) supplies delegate-specific arguments, environment and diagnostics. Callers provide the prompt file and session arguments. Workers reuse the current Pi CLI and load the source lease helper for local capacity. See the [implementation contract](../delegate/SPEC.md) for runtime boundaries.

## Important constraints

- `hardTimeoutMs` is the process-start kill limit; `0` disables it. Cancellation uses an `AbortSignal`. Wrap is advisory steering.
- Returned text is bounded independently of native session history. A wrap-up reply must not replace the preceding report. Worker completion and response observations do not establish task correctness.
- Runtime cleanup must finish before the scheduler releases capacity. UI/observer failures must not change the worker outcome.
- Both runtime entry points refuse stale `execution` options ([retired](../MIGRATION.md#removed-features-and-legacy-settings)). Read-only finalization/headroom metadata schemas remain for existing archives and custom-runner results; historical guarded metadata still excludes incompatible savings estimates.

## Issue log

[`issue-log.ts`](issue-log.ts) is a private child extension that registers `log_an_issue`. The delegate adapter loads it explicitly and sets `PI_DELEGATE_ISSUE_LOG` to the file it appends to; without that variable it refuses to load. See [Issue log](../delegate/README.md#issue-log).

## Local-worker capacity

`resourceLease` accepts a borrowed Linux descriptor from the [shared-capacity broker](../delegate/capacity.ts) and requires an explicit `leaseStartupMs`; local delegation uses 15 seconds. The private lease helper is always loaded explicitly.

- Before sending the task, lease-only startup verifies the child's inherited descriptor. It preserves the caller's extension-discovery flags, does not replace tools, and does not change steering/runtime deadlines.
- The scheduler releases capacity after process closure; the runtime never closes the borrowed parent descriptor. This coordinates participating processes, not unrelated GPU work or server-side requests.

## Validation

From the repository root, run `node --test --experimental-strip-types child-runtime/tests/*.test.ts`; `npm test` adds offline installed-Pi integration checks. Tests use mocked workers or owned offline processes, never model requests.
