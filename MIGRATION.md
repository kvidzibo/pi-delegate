# Migration notes

After any update, finish outstanding jobs, then `/reload`. Keep `~/.pi/agent/delegate.json` and existing archives: no data conversion or deletion is required, apart from the [legacy settings](#removed-features-and-legacy-settings) below.

## 0.54.0: diagnostics log moves to the state directory

The diagnostics log is now `$XDG_STATE_HOME/pi-delegate/delegate.log` (`~/.local/state` if unset) and rotates at 5 MB, keeping one old file. The first child run moves an existing `~/.pi/agent/delegate.log`. `PI_DELEGATE_LOG` still overrides the path; an overridden log is not rotated. Archives and `usage.jsonl` stay in place.

## 0.53.0: local review reports

The opt-in [review-comment generator](examples/review-comment/README.md#review-workflow) 2.3.0 accepts `"repository":"local"` for Git repositories without remotes. Hosted reviews are unchanged. Update any copied script before using local mode; older versions cannot read local history.

## 0.52.0: reviewer reports deprecated usage and unneeded code

- **Review prompt:** the shipped `review` role now also logs deprecated APIs the change newly uses and unneeded code it adds or leaves behind, rated low unless they cause another defect. Expect more low findings; the review-comment example never asks for a re-review because of lows. A custom `agents.review.systemPrompt` is unaffected: adapt it yourself.

## 0.51.0: review-comment example asks for fewer re-reviews

- **Review-comment example:** generator 2.2.0 asks for a re-review after a completed review only for a high or critical finding or more than two mediums; lows never count. A failed, cancelled or possibly partial review still needs a rerun. Earlier versions required one for any medium or more than two lows. Reinstall the script wherever you copied it. No history conversion is needed.

## 0.47.0: `systemPrompt`, added rules and unsupported-field warnings

- **Renamed:** the role field `prompt` is now `systemPrompt`. Rename it in `~/.pi/agent/delegate.json`. Until you do, a shipped role falls back to its shipped system prompt, and a custom role fails to load because it has none.
- **Unsupported fields warn:** fields this version does not read are still ignored, but each session start now names them. This includes `prompt` and settings removed by earlier versions.
- **Rules:** `rules` (per role) and `childRules` (every child) add to a system prompt instead of replacing it. If your `systemPrompt` is a copy of the shipped one with a few changes, drop it and keep only the changes as `rules`, so the role follows shipped updates.
- **Parent guidance:** each shipped role's "when to use" rule moved into its `parentGuideline`, which you can replace or set on custom roles. `parentGuidelines` adds general ones. See [Prompts and rules](delegate/README.md#prompts-and-rules).

## 0.46.0: issue log replaces response schemas

Response schemas are removed. A role can no longer force JSON output; roles that need structured findings use the new `log_an_issue` tool instead.

- **Removed settings:** `responseSchema`, `responseSchemaEnabled` and `responseRepairAttempts` are ignored; remove them from `~/.pi/agent/delegate.json`. The shipped `implement` report schema is gone. `responseTemplate` is unchanged.
- **Issue log:** the shipped `review` role now has `log_an_issue` in its tools and a prompt that tells it to log each defect. If your overlay replaces `agents.review.tools` or `agents.review.prompt`, add the tool name and adapt the prompt yourself. See [Issue log](delegate/README.md#issue-log).
- **Completion hooks:** the payload is now version 2. `response.schemaValidated` and `response.json` are removed; `paths.issues` names the issue log. Hook stdout is no longer discarded: a succeeded hook's first 2 KiB is shown to the parent.
- **Review-comment example:** generator 2.0.0 reads logged issues and prints the outcome and whether a re-review is needed. Reinstall the script wherever you copied it; version 1.0.0 rejects the new payload. Existing `history.json` files are upgraded on the next write. `response-schema.json` and manual `limit_resolutions` are removed.

## 0.44.0: background only, results as messages

`delegate` now only starts children: `{ kind, task, cwd? }`. It always returns a job ID at once.

- **Removed arguments:** `background`, `timeoutMs`, `jobId`, `wrap` and `cancel` are refused. There is no foreground spawn, wait, peek or collect.
- **Results:** each finished child sends one message with its whole result, which resumes the parent in every mode. Print and JSON runs stay open until all children have reported. Idle parents also receive status check-ins for long-running children.
- **Control:** the new `delegate_stop` tool takes `{ jobId, kill? }`: a wrap-up request by default, `kill: true` to stop the child. Allow it wherever tool lists name `delegate`.
- **No saved responses:** the role setting `saveToFile` and the result field `responseFile` are removed, as is `paths.response` in the completion-hook payload. Hooks should read `response.text` or `response.json`.
- **Settings:** `maxOutputBytes` now defaults to 32768 (was 65536). `saveToFile`, `checkIntervalMs` and `maxTimeoutMs` are ignored; remove them from `~/.pi/agent/delegate.json`.

Earlier sessions still render their old job cards and receipts.

## 0.33.0: background by default

New delegates default to `background: true` and return a job ID immediately. Set `background: false` to wait on spawn. Job-ID collection and controls are unchanged.

## 0.30.0: no per-call model

The `delegate` tool no longer accepts `model`, including for reviews. Configure each role's model with `/pi-delegate roles` or `~/.pi/agent/delegate.json` and remove `model` from tool calls.

## 0.28.0: native Pi extension only

The MCP server, executable, tools/resources and private operator settings API are removed. All role settings are now editable in `/pi-delegate roles`.

1. Finish and collect jobs through the old MCP service before stopping it. The extension cannot adopt running MCP jobs or their job IDs.
2. Remove the old service/client configuration, including any gateway-managed registration. Do not load both interfaces.
3. Install the package as described in the [README](README.md#install), then `/reload`. Avoid duplicate explicit extension entries.

## Removed features and legacy settings

- Repository snapshot capture and safety audits are removed. Role `offline` and `context` keys and legacy `snapshots` configuration are ignored and preserved on saves. Stored snapshots are not deleted; remove them manually if no longer needed.
- `docs` is an ordinary custom role: old `agents.docs` entries need a `systemPrompt` or must be removed.
- Automatic diff/full-file context preparation and `base`/`head` job arguments are unsupported; supply context in the task.
- Execution/headroom guard APIs are retired; stale `execution` options are refused. Existing archive metadata remains readable.
- The savings-profile generation runner and prompt-evaluation tooling are no longer included; existing profiles still work.
- `/pi-delegate stats`, including its Today/All scopes and `rebuild`, is removed in 0.45.0. Use `/pi-delegate summary` for the session; archives and `usage.jsonl` are still written and never deleted.
