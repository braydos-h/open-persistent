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
DISABLED ─► INITIALIZING ─► PLANNING ─► EXECUTING ─► VERIFYING ─► REVIEWING ─► REFINING ─┐
                                            ▲              │            │            │      │
                                            └──────────────┴────────────┴────────────┘      │
                                                           │                               │
                            ┌──────────────────────────────┼───────────────────────────────┼──────────────┐
                            ▼                              ▼                               ▼              ▼
                        RESTING ─► EXECUTING      WAITING_FOR_USER         COMPLETED (terminal)     CANCELLED (terminal)
                            │                    WAITING_FOR_APPROVAL
                            ▼                    BLOCKED / PAUSED (incl. budget_exhausted / circuit_open)
   RETRYING ─► EXECUTING    RECOVERING ─► EXECUTING / PLANNING
   (pause / cancel / disable / off work from every non-cancelled state)
```

`PARKED_STATES` (disabled, resting, waiting-for-user, waiting-for-approval, paused, blocked) admit
nothing automatically. `ADMISSIBLE_STATES` (planning, executing, verifying, reviewing, refining,
retrying) are the only states an idle boundary may act on. `RUN_STATES` contains exactly the 17
required states; invalid moves throw `InvalidTransitionError`.

## The idle boundary

`ContinuationEngine.runBoundary` is the heart of the system. It runs once per session idle and is
serialised per run by a boundary mutex; durable mutations additionally use a short per-run state
mutex and guarded writes.

1. **Load** the durable contract for the session. No run, parked state, or foreign lease → return.
2. **Reconcile** the real session (deleted session → CANCELLED).
3. **Account** usage: fold event deltas, then reconcile against the authoritative cumulative session
   totals *and* the message list (taking the larger view, never adding the two).
1b. **User stopping conditions** (time, iteration, file existence) and event/command conditions →
   `PAUSED` with `stop_condition`.
2. **Budget** check. Exhaustion → `PAUSED` with stop code `budget_exhausted` and a notification;
   warnings are recorded before the hard limit.
3. **Native Goal Mode** check. An active `/goal` → `PAUSED` with `native_goal_conflict`.
4. **Pending input** check. If the user already queued something, do nothing: another writer won.
   Accounted usage is still committed before returning.
5. **Approvals/forms** → `WAITING_FOR_APPROVAL` / `WAITING_FOR_USER`.
6. **Background work** owned by this session → wait for its notice; zero model calls.
7. **Evidence**: tool outcomes, files reported by step events, resolved errors, findings,
   placeholder/unfinished-code scan, stale-context check, a content-aware workspace fingerprint
   from VCS status + patch text.
8. **Deterministic verification** (`VERIFYING`, permission-gated) runs on every boundary when
   checks exist; inferred check specs include tests, integration/regression tests, typecheck, lint
   and build and are re-inferred when the workspace fingerprint changes. Command stopping
   conditions are checked with the same permission gate.
9. **Reviewer** (`REVIEWING`), only when checks do not already decide, and only when the previous
   verdict is stale for this objective revision/workspace content.
10. **Plan update and stagnation**: reviewer improvements/next actions/tasks update the dependency
    graph; scope-creep warnings are recorded; repeated failures/fingerprints/tools/recommendations
    escalate and record failed approaches.
11. **Decide** and **persist** — completion, blocked, rest, refine (`REFINING`), or continue — before
    any admission. Completion verifies criteria, mandatory checks, incomplete-code findings and
    improvement/diminishing-returns state. Checkpoint records, verification records, resource
    history and instruction entries are written only after the guarded write commits.
12. **Admit exactly one** continuation (`session.synthetic`) in `EXECUTING`, carrying an objective
    revision, control epoch and lease epoch. The host and pending-control fence are re-read before
    and after queueing; a losing admission is retracted (or interrupted when inbox cancellation is
    unavailable). Operation records move `intent` → `committed`/`aborted`; tool hooks record
    `tool:<callID>` intents so crash recovery aborts interrupted tools without replaying them.

A user pause/cancel/edit that lands anywhere in this window wins. Control actions do not wait behind
a reviewer call: they bump the control epoch under the short state mutex, retract a queued admission
and interrupt in-flight work. The final guarded write is compare-and-set on `updatedAt`, `state`,
objective revision, control epoch and lease owner/epoch.

## Concurrency model

- `boundary:<runID>` serialises boundary and admission decisions for a run inside one process.
- `state:<runID>` is a short read-modify-write lock shared by lifecycle commands, lease renewal and
  recovery. It is never held across a model call.
- `RunStore.replace` performs its compare-and-write inside a store-level critical section, so two
  writers cannot both pass the compare against the same snapshot.
- `RunStore.touchLease` renews a lease without changing `updatedAt`, so a heartbeat cannot invalidate
  a boundary write that is already in flight.
- Cross-process safety is the durable lease plus the guarded write. There is no distributed lock.

## Durable goal contract

`src/core/types.ts` defines `GoalContract`: run id, project/workspace identity, session id, enabled
flag, original/current objective plus revision and goal history, expected outcome, secondary
objectives, user constraints, assumptions, decisions, failed approaches, required criteria,
verification configuration/results, model/agent/reasoning effort, reviewer configuration, plan and
task dependency graph, subagent records, stop conditions, state, budgets, usage, iteration/retry/
failure counters, progress record, checkpoint, wait/pending-event records, approvals, verdict,
steering/pending feedback, notifications, audit entries, history, stop reason, lease and in-flight
operation. `PersistentState` (`toPersistentState`) is the stable external view.

- Versioned by `schemaVersion` (`CURRENT_SCHEMA_VERSION = 4`); `migrations.ts` upgrades v1–v3 records
  (mapping legacy states and deriving plans) and refuses records written by a newer version.
- Stored under `run:<runID>` with a `backup:run:<runID>` last-known-good copy, a
  `session:<sessionID>` index, `op:<runID>:<opID>` operation records, `ckpt:<runID>:<seq>`
  checkpoints, `log:<runID>:<seq>` structured log records, and per-session `mode:<sessionID>`
  on/off preference. All namespaced by the host's per-plugin storage.
- History, tasks, decisions, assumptions, failed approaches, verification records, subagents, audit
  entries, notifications, checkpoints and logs are bounded so a multi-day run cannot grow without
  bound. Corrupted primary records are recovered from the backup copy.
- Constraints and required criteria are only ever added or met by the host. A model-provided
  criterion is stored with `required: false`; the model cannot raise a budget
  (`extendBudgets` requires `authorisedByUser`). Priority/constraint steering can add tasks and
  constraints for the user, updating plan versions while preserving completed work.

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
unmet. The verdict is stamped with the objective revision and a **content-aware** workspace
fingerprint (VCS status plus hashed patch text); a changed goal or workspace makes it stale. If the
host cannot provide patch text, the fingerprint is marked metadata-only and a cached verdict or
`met` criterion is never trusted. Criteria carry the fingerprint they were verified against and are
invalidated when it changes.

## Resting

`RESTING` is entered when the reviewer says `REST` or when a run was started with `--rest`. The
scheduler arms durable wait conditions:

| Kind | Adapter | Notes |
|---|---|---|
| `time` | timer | one-shot scheduled wake-up |
| `interval` | timer | bounded polls, monotonic counter |
| `file` | `fs.watch` (falls back to watching the parent directory for not-yet-created files) | debounced |
| `background` | host events | shell/subagent/codemode/image/video completion |
| `user` | prompt/inbox events | any user message |
| `mcp` | `experimental.mcp.event` | server + event name match, optional substring/regex filter |
| `external` | bounded command poller | output fingerprint change, exponential backoff, optional filter |
| `git` | workspace poller | changed working-tree fingerprint (optional path prefix) |
| `github-issue` | permission-gated `gh` poller | issue state/comments change, optional filter/command |
| `github-pr` | permission-gated `gh` poller | PR comments/reviews/state change, optional filter/command |
| `ci` | permission-gated `gh run list` poller | CI/CD result change, optional branch/filter/command |
| `process` | permission-gated pid/pgrep poller | process presence/state change |

Wake events are deduplicated by key inside a window, filtered by condition, rate-limited per run,
a condition is disarmed before its wake is delivered (so the same event cannot fire twice), polls
use exponential backoff capped by configuration, and a maximum rest duration parks the run as
`BLOCKED` instead of spending tokens on a guess. Cancellation/pause/edit/reset disarm every timer
and watcher.

## Recovery and resilience

`persistence/recovery.ts` builds a plan per run at startup:

- session gone → CANCELLED;
- terminal/parked/disabled → untouched;
- lease still live and owned by another process → untouched (never steal a live lease);
- active tracked child sessions are cancelled and marked lost so no orphans remain;
- workspace fingerprint/changed files are recorded in recovery history for reconciliation;
- in-flight `intent` operations (admissions and tool calls alike) → marked `aborted` and **never
  replayed**; the run is paused (or resumed with a fresh "re-check the state" continuation when
  `autoResumeAfterRestart` is set);
- otherwise the lease epoch is bumped and the run is paused by default.

Transient provider failures enter `RETRYING` with bounded exponential backoff (timer scheduled
from the durable retry state); permanent errors fail immediately; repeated transient failures open
a circuit breaker (`PAUSED`/`circuit_open`) that allows a half-open probe after cooldown. The host
`retry` hook uses the same bounded policy. Recovery never replays a tool call or a verification
command. The safe action is always a fresh continuation that asks the model to re-inspect the
workspace.

## Planning, steering and subagents

- `src/goals/task-graph.ts` / `planner.ts` create and update a dependency graph with priorities,
  revalidation flags, cycle validation and file-conflict detection.
- `steer` records queued/priority feedback; constrained/priority instructions add tracked plan tasks
  and update plan versions; explicit cancellation phrases cancel immediately while ordinary messages
  never terminate a run.
- `src/agents/coordinator.ts` enforces concurrent-agent, depth, dependency and file-scope limits,
  recommends/creates worktrees (`src/agents/worktrees.ts`), tracks parent/child sessions, aggregates
  results and cancels children on parent cancel/pause/unload/recovery.
- `src/verification/improvement.ts` decides refinement vs completion, tracking quality scores,
  repeated review fingerprints and diminishing returns.
- `src/resources/retries.ts` classifies failures, computes backoff and advances retry/circuit state.
- `src/security/*` enforces protected policy paths, path confinement, permission diff checks,
  secret redaction and untrusted external-data wrapping.
- `src/telemetry/*` provides level-filtered structured logs, redaction, rotating files and full
  Markdown execution reports.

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

- **227** unit/recovery tests across 22 files with a controllable clock, fake host, fake filesystem and fake command
  runner; no network, no paid model. Includes barrier-based adversarial concurrency tests for
  guarded writes, pause/cancel during review and fenced admission, plus tests for planning, goal
  memory, steering, retries/circuit breaker, extended watchers, subagents/worktrees, security,
  telemetry, configuration and corruption recovery.
- An integration harness against a pinned real OpenCode binary (2.5.x) plus a deterministic
  OpenAI-compatible mock provider. Verified scenarios: autonomous completion, multi-iteration
  execution, compaction, resting with zero model calls then a file wake, pause/resume/cancel,
  on/off/reset controls, native-goal conflict, failed verification, provider failure, permission
  denial, and process termination with restart recovery.
- A benchmark harness comparing ordinary execution, native Goal Mode, Persistent Mode and a bounded
  Ralph loop (mechanism metrics only; see LIMITATIONS). A separate real-model benchmark is opt-in
  and has no published results.
