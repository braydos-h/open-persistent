# Security

Persistent Mode is designed to add autonomy **without** adding authority. This document states the
guarantees, how they are enforced, and what remains out of scope.

## Guarantees

1. **No new permissions.** Starting a run never changes permission rules, agent rules, sandbox
   settings or approval policy. The plugin has no code path that approves a permission request.
2. **Approvals still block.** Pending permission requests move a run to `WAITING_FOR_APPROVAL`; no
   continuation is admitted until the request is answered. A denial is respected and remembered.
3. **Checks are permission-gated.** Verification commands call
   `ctx.permission.assert({action:"shell", resources:[command]})` before spawning anything, exactly
   like native automations. A denied command is recorded in the run and never re-asked.
4. **No credential persistence.** Goal contracts, checkpoints, logs and RPC payloads never contain
   provider credentials. Redaction (`redact`) strips common key/token/password/private-key/database
   URL shapes from checkpoints, logs, notifications, tool audit and reviewer prompts; the
   structured logger also redacts sensitive object keys.
5. **No untrusted-instruction escalation.** Objectives, reviewer replies, tool output and external
   event payloads are data. The objective is XML-escaped inside `<untrusted_objective>`; reviewer
   prompts explicitly instruct the model to ignore embedded instructions; the reviewer's answer is
   parsed as JSON and validated, never executed.
6. **Bounded external input.** Event payloads are truncated, deduplicated and bound to a session and
   run id. An MCP event only wakes a run whose wait condition matches both server and event name.
7. **Path confinement and protected policy.** File checks and file wake conditions resolve inside
   the run directory and reject `..` traversal and absolute paths outside it. Tool hooks block
   persistent-agent edits to `.opencode/persistent.json`, the plugin directory and
   `opencode.json(c)` / `.opencode/opencode.json(c)` while a run is active, preventing an agent from
   widening its own permission policy or configuration. External monitor commands and checks go
   through `permission.assert` before spawning.
8. **RPC validation.** Every RPC method has a JSON schema with `additionalProperties: false` where
   applicable; handlers validate that the target session exists and belongs to the same project as
   the plugin instance, preventing cross-session or cross-project state access.
9. **Cancellation is final for the run.** Cancel bumps the control fence, disarms every timer and
   watcher, retracts a queued admission when the host supports inbox cancellation, interrupts the
   session and refuses all later wake events. Only an explicit user resume/edit can re-open it.
10. **Single controller.** A lease (owner + epoch + expiry), a per-run boundary lock, a control epoch
    and a fenced admission record make it impossible for two controllers in one server process to
    admit for the same run; a live lease is never stolen by a restarted process. Across processes the
    durable lease and guarded write detect the loser; there is no distributed lock.
11. **External pollers are permission-gated.** User-authored `external`, GitHub issue/PR, CI,
    process and verification wait commands go through `host.assertPermission({action:"shell"})`
    before spawning, exactly like verification checks, and file wake paths are confined to the run
    directory.
12. **Autonomous tool calls are audited.** Tool hooks record bounded redacted audit entries,
    intent/committed operation records and history entries; tool outputs and external events are
    sanitized and wrapped as untrusted data.
13. **Credential redaction is best-effort.** Unusual secret formats can still appear in tool output;
    checkpoints/logs keep bounded excerpts, not raw transcripts.

## Threat model

| Threat | Mitigation |
|---|---|
| A malicious objective tries prompt injection against the reviewer | Objective is escaped and labelled untrusted; reviewer must use evidence; verdict fields are validated; a `COMPLETE` without evidence is rejected |
| Tool output contains a fake "system" instruction | Checkpoints store bounded, redacted excerpts; prompts wrap evidence in code fences; the controller never parses tool output as commands |
| A repository file contains instructions to widen scope | The model may act on repository content as context, but the host's constraints, criteria, budgets and permission rules are outside the model's control |
| A compromised RPC client drives another session | Session/project validation, per-location plugin instance, no session enumeration beyond `list` of the location's runs |
| Secret leakage into logs | Redaction of common credential shapes; checkpoints store summaries, not transcripts; no environment dumps |
| Denial of service by a runaway loop | Iteration, wall-clock, token and cost budgets; consecutive-failure and stagnation limits; maximum rest duration; cancellation |
| Side-effect replay after a crash | Operations are recorded as `intent`/`committed`/`aborted`; recovery aborts in-flight intents and never replays tool calls or commands |
| Provider credentials exposed to the network | The plugin never opens network listeners; stateless generation goes through the host's provider configuration |
| Malicious wait condition executes arbitrary commands | `external` wait conditions are user-authored, run through the same permission gate as checks (`assertPermission` before spawn), with a timeout and bounded output; an RPC `wake` cannot create conditions |

## Non-guarantees

- The plugin cannot prevent a user from granting broad permissions (`"shell": "allow"`). It only
  refuses to grant them itself.
- Redaction is best-effort. Secrets in unusual shapes can still appear in tool output and therefore
  in a bounded checkpoint excerpt.
- The host process has whatever filesystem and network access OpenCode has. Persistent Mode does not
  sandbox it further; use OpenCode's sandbox/workspace settings.
- A configured reviewer model is a model call with the objective and evidence. Treat its provider
  with the same trust as the worker's provider.

## Reporting

Open a private security advisory on the project repository. Do not include live credentials,
session databases or full tool outputs; a redacted reproduction is enough.
