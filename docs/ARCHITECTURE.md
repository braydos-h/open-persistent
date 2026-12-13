# Architecture

## Shape

```
┌──────────────────────────── OpenCode server (host) ────────────────────────────┐
│                                                                                │
│  plugin server part (src/plugin/server.ts)                                     │
│   ├─ session.hook("experimental.idle") ───────────────► controller.handleIdle   │
│   ├─ session.hook("prompt")            ───────────────► controller.steer        │
│   ├─ session.hook("context")           ───────────────► goal reminder fallback   │
│   ├─ event.subscribe(...)              ───────────────► controller.handleEvent   │
│   ├─ command.transform                 ───────────────► /persistent             │
│   └─ rpc.register(PersistentRpc)       ───────────────► TUI / external clients   │
│                                                                                │
│  controller (src/core/controller.ts)                                           │
│   ├─ commands: start/pause/resume/cancel/edit/budget/checkpoint/history/steer   │
│   ├─ leases, recovery, event fan-in, scheduler wake handling                    │
│   └─ one ContinuationEngine boundary at a time per run                          │
│                                                                                │
│  engine (src/core/continuation.ts)                                             │
│   ├─ reload durable contract      ├─ budgets/accounting                         │
│   ├─ reconcile session state      ├─ verification/checks + reviewer             │
│   ├─ pending input/approvals      ├─ progress/stagnation                        │
│   ├─ evidence collection          └─ checkpoint + guarded write + admission     │
│                                                                                │
│  persistence (src/persistence/*)  scheduling (src/scheduling/*)                 │
│   ├─ RunStore (plugin KV)          ├─ RestScheduler (timers/watchers/pollers)   │
│   ├─ migrations                    ├─ conditions + dedup/backoff                │
│   └─ recovery plans                └─ event interpretation                      │
└────────────────────────────────────────────────────────────────────────────────┘
```

Everything under `src/core`, `src/budgets`, `src/context`, `src/persistence`, `src/progress`,
`src/scheduling` and `src/verification` depends only on `src/core/ports.ts`. The OpenCode adapter
(`src/adapters/opencode/*`) and the deterministic fakes (`src/testing/*`) are the two
implementations. That is what makes the lifecycle testable without a model or a server.

## Lifecycle

Explicit transition table in `src/core/state-machine.ts`; invalid moves throw.

```
CREATED ─► PLANNING/RUNNING ─┬─► VERIFYING ─┬─► RUNNING (continue)
                             │              ├─► RESTING ─► RUNNING (wake)
                             │              ├─► COMPLETED
                             │              └─► BLOCKED / WAITING_FOR_INPUT / WAITING_FOR_APPROVAL
                             ├─► RETRYING
                             ├─► PAUSED ◄── user / restart / native goal conflict
                             ├─► BUDGET_EXHAUSTED
                             ├─► FAILED
                             └─► CANCELLED (terminal)
```

`PARKED_STATES` (resting, waiting, paused, blocked, budget-exhausted) admit nothing automatically.
`ADMISSIBLE_STATES` (planning, running, verifying, retrying) are the only states an idle boundary
may act on.

## The idle boundary

`ContinuationEngine.runBoundary` is the heart of the system. It runs once per session idle and is
serialised per run by a process-wide lock and by guarded writes.

1. **Load** the durable contract for the session. No run, parked state, or foreign lease → return.
2. **Reconcile** the real session (deleted session → CANCELLED).
3. **Account** usage: fold in deltas observed from events, then reconcile against the authoritative
   message list (never lowering a counter).
4. **Budget** check. Exhaustion → `BUDGET_EXHAUSTED` and a stop reason.
5. **Native Goal Mode** check. An active `/goal` → `PAUSED` with `native_goal_conflict`.
6. **Pending input** check. If the user already queued something, do nothing: another writer won.
7. **Approvals/forms** → `WAITING_FOR_APPROVAL` / `WAITING_FOR_INPUT`.
8. **Background work** owned by this session → wait for its notice; zero model calls.
9. **Evidence**: tool outcomes, files reported by step events, resolved errors, findings, workspace
   fingerprint from VCS.
10. **Deterministic checks** (permission-gated), skipped when nothing changed unless configured.
11. **Reviewer**, only when checks do not already decide, and only when the previous verdict is
    stale for this objective revision/workspace fingerprint.
12. **Stagnation** from fingerprints, repeated failures, repeated ineffective tools and repeated
    reviewer recommendations.
13. **Decide** and **persist** — completion, blocked, rest, continue — before any admission.
14. **Admit exactly one** continuation (`session.synthetic`, delivered to the same execution), with
    an operation record written as `intent` first and `committed` after.

A user pause/cancel/edit that lands anywhere in this window wins: the boundary re-reads the durable
contract (`stillAdmissible`) and the final write is compare-and-set on `updatedAt`, `state`,
objective revision and lease owner/epoch.

## Durable goal contract

`src/core/types.ts` defines `GoalContract`: run id, project/workspace identity, session id, original
and current objective plus revision history, user constraints, required criteria, verification
configuration, model/agent, reviewer configuration, state, budgets, usage, iteration and failure
counters, progress record, checkpoint, wait conditions, approvals, verdict, steering notes, history,
stop reason, lease and in-flight operation.

- Versioned by `schemaVersion` (`CURRENT_SCHEMA_VERSION = 2`); `migrations.ts` upgrades v1 records and
  refuses records written by a newer version.
- Stored under `run:<runID>`, with a `session:<sessionID>` index, `op:<runID>:<opID>` operation
  records and `ckpt:<runID>:<seq>` checkpoints. All namespaced by the host's per-plugin storage.
- History and checkpoint lists are bounded so a multi-day run cannot grow without bound.

Constraints and required criteria are only ever added or met by the host. A model-provided criterion
is stored with `required: false`; the model cannot raise a budget (`extendBudgets` requires
`authorisedByUser`).

## Verification

Two independent layers:

1. `verification/checks.ts` — commands, file existence, file contents, git-diff checks. Every
   command goes through `host.assertPermission({action:"shell"})` first, is bounded by a timeout and
   the verification deadline, and a denied command is remembered for the run so it is never re-asked.
   Checks are inferred from `package.json`/`pyproject.toml`/`Cargo.toml`/`go.mod` only when the user
   chooses `auto`.
2. `verification/reviewer.ts` — a structured verdict (`CONTINUE|COMPLETE|BLOCKED|REST|NEEDS_INPUT|
   NEEDS_APPROVAL|NO_PROGRESS`) with reason, evidence, unresolved items and next actions. Parsing is
   strict: balanced JSON extraction, enum validation, string arrays, and `COMPLETE` requires cited
   evidence. Malformed replies are retried up to `maxReviewerRetries`, then the run pauses — never a
   silent green light.

A `COMPLETE` verdict is rejected if a required check fails, or if a required criterion is still
unmet. The verdict is stamped with the objective revision and workspace fingerprint; a changed goal
or workspace makes it stale.

## Resting

`RESTING` is entered when the reviewer says `REST` or when a run was started with `--rest`. The
scheduler arms durable wait conditions:

| Kind | Adapter | Notes |
|---|---|---|
| `time` | timer | one-shot |
| `interval` | timer | bounded polls, monotonic counter |
| `file` | `fs.watch` (falls back to watching the parent directory for not-yet-created files) | debounced |
| `background` | host events | shell/subagent/codemode/image/video completion |
| `user` | prompt/inbox events | any user message |
| `mcp` | `experimental.mcp.event` | server + event name match |
| `external` | bounded command poller | wake on output fingerprint change, exponential backoff |

Wake events are deduplicated by key inside a window, a condition is disarmed before its wake is
delivered (so the same event cannot fire twice), and a maximum rest duration parks the run as
`BLOCKED` instead of spending tokens on a guess. Cancellation disarms every timer and watcher.

## Recovery

`persistence/recovery.ts` builds a plan per run at startup:

- session gone → CANCELLED;
- terminal/parked → untouched;
- lease still live and owned by another process → untouched (never steal a live lease);
- in-flight `intent` operations → marked `aborted` and **never replayed**; the run is paused (or
  resumed with a fresh "re-check the state" continuation when `autoResumeAfterRestart` is set);
- otherwise the lease epoch is bumped and the run is paused by default.

Recovery never replays a tool call or a verification command. The safe action is always a fresh
continuation that asks the model to re-inspect the workspace.

## Coordination with native Goal Mode

- Starting a persistent run while a native goal is active is refused unless `--takeover` is given;
  takeover pauses the native goal through the documented `/goal pause` command and verifies it.
- If a native goal becomes active later (`rpc.opencode.goal.changed` or at a boundary), the
  persistent run pauses with `native_goal_conflict` and stops admitting.
- A persistent run is only ever driven by its own idle hook; the native goal plugin is never asked to
  continue work, and no second continuation engine is installed.

## Context engineering

- The durable goal representation (`renderGoalContext`) is written to a session instruction entry
  keyed `persistent-goal`, outside the message history. It contains state, objective revision,
  iteration, constraints, criterion statuses and the newest checkpoint summary — capped at 6 KB.
- After compaction the entry is re-asserted. If the host lacks instruction entries, a `context` hook
  splices a compact reminder after the compaction summary, only when the objective is not already
  visible, and never at the tail (which carries the prompt-cache point).
- Checkpoints store observable evidence only: completed actions, outstanding criteria, decisions,
  modified files, test results, known failures, blockers, next actions and usage. No private
  chain-of-thought, no full transcripts.

## Parallel sessions

Runs are keyed by session and isolated by storage keys, leases and RPC session validation. A run
tracks descendant sessions by walking `parentID`, rolls their usage up as child usage, and treats a
subagent's completion as a background wake for the parent run. `maxConcurrentSubagents` is recorded
in the contract; enforcement of that count is left to OpenCode's own subagent scheduling (see
LIMITATIONS).

## Reproducibility

- 136 unit/recovery tests with a controllable clock, fake host, fake filesystem and fake command
  runner; no network, no paid model.
- An integration harness against a pinned real OpenCode binary (2.5.x) plus a deterministic
  OpenAI-compatible mock provider. Verified scenarios: autonomous completion with a passing check,
  resting with zero model calls then a file wake, pause/resume/cancel, and native-goal conflict.
- A benchmark harness comparing ordinary execution, native Goal Mode, Persistent Mode and a bounded
  Ralph loop (mechanism metrics only; see LIMITATIONS).
