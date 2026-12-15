# Persistent Mode checklist audit

This document maps the requested Persistent Mode checklist to the implementation and its tests.
Items marked **[x]** are implemented in this repository; where the checklist itself says
"optional" or "if required", the disposition is stated explicitly instead of over-claiming.

Last verified: 2026-12-15 — **227** unit/recovery tests (22 files), real OpenCode **2.5.1**
integration harness (12 scenarios), typecheck, build and package verification. See the bottom of
this file for commands.

## 1. Persistent Mode Activation

- [x] Disabled by default — the plugin registers no timer and drives no session until `/persistent`
  starts a run; new contracts start in `DISABLED` with `enabled: false`, and configuration
  `enabled` defaults to `false` (`src/config.ts`, `createContract`).
- [x] `/persistent` command — server `command.transform` and TUI slash command (`src/plugin/server.ts`,
  `src/tui.tsx`, `src/plugin/command.ts`).
- [x] `/goal` command alias — TUI slash alias (`aliases: ["goal"]`) and server RPC command dispatch.
  The server does not overwrite OpenCode's own native `/goal` command when that command exists;
  see `docs/COMPATIBILITY.md`.
- [x] Infinity symbol (∞) — status renderer, compact status line, TUI states and reports.
- [x] Fixed reasoning effort while active, where supported — `reasoningEffort` on the durable
  contract, configurable defaults/CLI flag, applied through `model.request` /
  `experimental.model.resolve` hooks when supported (`src/plugin/server.ts`).
- [x] Support multiple model providers — provider-agnostic host port; model/reviewer provider/model
  configurable (`src/config.ts`, `src/adapters/opencode/plugin-adapter.ts`).
- [x] Configurable default reasoning effort — `defaults.reasoningEffort`,
  `OPENCODE_PERSISTENT_REASONING_EFFORT`, `--reasoning`.
- [x] Per-session activation — runs and `/persistent on|off` are keyed by session.
- [x] Project-level configuration — `.opencode/persistent.json`.
- [x] Global configuration — `~/.config/opencode/persistent.json`. Precedence: defaults < global <
  project < environment < explicit plugin options.
- [x] Enable and disable without restarting OpenCode — `/persistent on` / `/persistent off`
  transition to/from `DISABLED`; verified in unit and real-host integration tests.
- [x] Preserve standard OpenCode behaviour when disabled — inert without a run; ordinary-session
  scenario in integration harness (`withoutPlugin`).
- [x] Detect incompatible models — host capability inspection rejects models without tool support
  and rejects an unsupported requested reasoning effort (`controller.start` +
  `OpenCodePluginAdapter.modelCapabilities`).
- [x] Allow activation in an existing session — `/persistent <objective>` uses the current session;
  TUI creates one only when started from the home screen.

## 2. Autonomous Execution Engine

- [x] Continue working without additional user prompts — `experimental.idle` synthetic admission
  with cross-turn `execution.succeeded` fallback when the idle hook is unavailable.
- [x] Independently identify opportunities for improvement — reviewer verdicts carry optional
  `improvements`, `quality_score`, `assumptions` and follow-up `tasks`; refinement state runs them.
- [x] Execute multiple stages of work autonomously — task graph + repeated verified continuations.
- [x] Continue unfinished work after responding to user feedback — steering notes are delivered on
  the next continuation; original objective stays active.
- [x] Maintain the original objective throughout execution — `objective.original` immutable,
  objective history versioned.
- [x] Automatically determine the next action — dependency/priority-aware ready task selection and
  reviewer `next_actions`.
- [x] Decompose complex tasks into smaller tasks — `src/goals/planner.ts` creates research,
  per-criterion implementation, verification and review tasks.
- [x] Dynamically update execution plans — reviewer feedback, priority instructions, constraints and
  revisions update tasks with plan versions (`src/goals/planner.ts`).
- [x] Identify task dependencies — explicit task dependency graph with validation and cycle checks.
- [x] Prioritise unfinished work — priority sorting among ready tasks; dependencies gate readiness.
- [x] Detect and recover from failed approaches — failed-approach memory, repeated failure/tool
  detection, alternative strategy and reassessment prompts (`src/progress/stagnation.ts`).
- [x] Attempt alternative solutions — strategy escalation changes the continuation prompt.
- [x] Revisit previously completed tasks when necessary — completed tasks are flagged for
  revalidation on objective revisions; verification/review tasks reopen on regressions.
- [x] Detect newly introduced regressions — deterministic failures trigger regression plan updates
  and reopen verification/review work.
- [x] Avoid repeating unsuccessful actions indefinitely — repeated tool/evidence/failure
  fingerprints escalate and eventually pause with `stagnated`.
- [x] Prevent premature completion — required checks, required criteria, placeholder scan and
  evidence-bearing reviewer verdict are all gated.
- [x] Continue within the same execution where the API supports it — `session.synthetic` from the
  idle hook continues the same execution.
- [x] Avoid relying solely on repeated "continue" prompts — host-driven evidence/verification/review
  loop; a synthetic prompt is admitted only when work remains.
- [x] Distinguish completion from inactivity — completion requires current evidence; inactivity or
  repeated no-progress rounds pause/stagnate instead of completing.

## 3. Goal Management

- [x] Accept an initial natural-language objective — `/persistent <objective>` / `/goal <objective>`.
- [x] Define the expected outcome — `expectedOutcome`, `--expected-outcome`.
- [x] Define constraints — repeatable `--constraint`; constraints can also be added live with
  `constraint: ...` or `/persistent steer constraint: ...`.
- [x] Define completion criteria — repeatable `--criterion`.
- [x] Define verification requirements — `--check`, `--no-checks`, auto-inferred scripts, config
  `defaults.verification.checks`.
- [x] Accept changes to the objective during execution — `/persistent edit <objective>`; revision,
  verdict/criterion invalidation and replan.
- [x] Maintain a structured internal goal record — `GoalContract` (`src/core/types.ts`) and
  `PersistentState` view (`toPersistentState`).
- [x] Track primary and secondary objectives — `objective.current` + `secondaryObjectives`.
- [x] Maintain a task dependency graph — `tasks`, `plan`, `src/goals/task-graph.ts`.
- [x] Track completed and outstanding requirements — criteria statuses, verification records and
  task statuses.
- [x] Record assumptions — `assumptions` from CLI, model reviewer and tool `persistent_record`.
- [x] Record architectural decisions — `decisions` from host, user, reviewer and model notes.
- [x] Detect conflicting requirements — conservative contradiction detector used at start/edit
  (`src/goals/criteria.ts`).
- [x] Detect scope creep — model-added tasks/criteria are checked against the recorded goal;
  findings become notifications and goal history entries.
- [x] Maintain goal version history — `objective.revisions`, `goalHistory`, plan versions.
- [x] Prevent the model from silently removing completion criteria — there is no model tool/path
  that removes or edits required criteria or constraints; model criteria are optional only.
- [x] Support user-defined stopping conditions — time, iteration, file-existence, command and event
  conditions (`StopCondition`), plus maximum rest/agent/iteration budgets.

## 4. Execution State Machine

- [x] Explicit state machine with validated transitions — `src/core/state-machine.ts` throws
  `InvalidTransitionError` for moves outside the table.
- [x] Persist state changes — each start phase and boundary decision uses guarded durable writes.
- [x] Prevent duplicate execution — boundary/state mutexes, leases, objective/control/lease fence,
  deterministic admission message ids and inbox tracking.
- [x] Support interruption from every active state — pause/cancel are valid from every non-cancelled
  state and retract queued admissions/interrupt sessions.
- [x] Recover interrupted states following a restart — `src/persistence/recovery.ts` with
  `RECOVERING`, expired-lease takeover, operation abort and child-session cleanup.
- [x] Required states present: `DISABLED`, `INITIALIZING`, `PLANNING`, `EXECUTING`, `VERIFYING`,
  `REVIEWING`, `REFINING`, `RESTING`, `RETRYING`, `WAITING_FOR_USER`,
  `WAITING_FOR_APPROVAL`, `BLOCKED`, `PAUSED`, `RECOVERING`, `COMPLETED`, `FAILED`, `CANCELLED`.
  `RUN_STATES` contains exactly these states.

## 5. Continuous Improvement Loop

- [x] Inspect completed work for potential improvements — reviewer prompt covers correctness,
  architecture, maintainability, performance, security, missing functionality, edge cases and
  inconsistencies.
- [x] Iteratively improve results — bounded `REFINING` rounds driven by reviewer improvements and
  quality score.
- [x] Support repeated generation and inspection of visual artifacts — the loop is artifact-agnostic
  (files/checks/evidence); visual tools remain host-provided.
- [x] Automatically review implementation quality — reviewer verdicts + deterministic checks.
- [x] Review correctness, architecture, maintainability, performance and security — explicit review
  dimensions in `reviewerPrompt`.
- [x] Identify missing functionality, edge cases and inconsistencies — reviewer `unresolved`,
  `next_actions`, `improvements`, and plan task proposals.
- [x] Compare results against original requirements and previous iterations — reviewer sees
  requirements, previous decisions/assumptions and prior improvement score/history.
- [x] Revert unsuccessful improvements when safe — `evaluateImprovement` recommends reverting when
  the score drops below the best prior result, records the failed approach, and stops further
  refinement; automatic filesystem rollback is only performed when a safe host mechanism exists,
  otherwise the verified prior result is retained and the failed refinement is remembered.
- [x] Detect diminishing returns and stop unnecessary optimisation — score plateau, repeated
  review fingerprint, no proposed improvements or max improvement rounds stop refinement.
- [x] Core flow — Plan → Execute → Verify → Review → Refine/Complete/Replan is represented by
  lifecycle transitions in `ContinuationEngine.boundary`.

## 6. Completion Verification

- [x] Determine completion using explicit verification criteria.
- [x] Do not accept an assistant's completion statement as sufficient evidence.
- [x] Verify all mandatory requirements — required criteria, required checks and scope/placeholder
  checks gate completion.
- [x] Run automated/integration/regression tests, type checking, linting and build — inferred from
  `package.json` scripts (`test`, `test:integration`, `test:regression`, `typecheck`, `lint`,
  `build`) and explicit `--check` commands; mandatory checks run every boundary.
- [x] Verify expected artifacts exist — `file-exists` / `file-contains` checks, or `--check`.
- [x] Verify functional behaviour — deterministic commands, workspace fingerprint and reviewer
  evidence.
- [x] Inspect relevant Git changes — workspace status and content-aware patch fingerprint are
  collected as evidence and included in checkpoints/prompts.
- [x] Detect incomplete implementations, placeholders and unfinished code — placeholder/TODO scan of
  changed files blocks completion and is reported to the reviewer.
- [x] Store verification evidence — `verificationResults`, checkpoints, structured logs and
  exportable reports.
- [x] Automatically repair failed verification checks — failed checks block reviewer completion and
  admit a remediation continuation with failing-check feedback.
- [x] Require all mandatory checks to pass before reporting success.
- [x] Support project-specific verification commands — CLI/config/inferred manifests.
- [x] Support optional independent reviewer agents — dedicated `reviewerModel` (stateless or
  inherited), reviewer role profile and delegation tool.

## 7. Resting Mode

- [x] Wait for new external input, resume automatically, consume zero model tokens while resting —
  verified in unit and real-host integration (file wake).
- [x] Support user-defined monitoring and termination conditions — wait conditions (timeouts, poll
  caps, maximum rest) and `StopCondition`s.
- [x] Event-driven wake-up system, configurable polling intervals, debounce/dedup/backoff — scheduler
  with maximum rest, configurable intervals and wake-rate limiting.
- [x] File-system watchers, Git change monitoring, GitHub issue monitoring, PR comment monitoring,
  CI/CD result monitoring, background process monitoring, MCP event monitoring, scheduled wake-up
  times — `file`, `git`, `github-issue`, `github-pr`, `ci`, `process`, `background`, `mcp`, `time`,
  `interval`, `user`, `external` wait conditions (`src/scheduling/scheduler.ts`).
- [x] Event filtering, deduplication, wake-up rate limiting, exponential backoff, maximum resting
  duration, cancel watchers when the task ends — scheduler options and tests; cancel/pause/edit/reset
  disarm every watcher.

## 8. Live User Steering

- [x] Accept messages while working, incorporate feedback and answer questions without abandoning
  the task — `prompt` hook → `controller.steer`; objective is preserved and steering delivered next.
- [x] Continue previous work after responding; accept new constraints.
- [x] Support status requests, immediate priority instructions and queued instructions —
  `/persistent status`, `/persistent priority`, `/persistent queue`, `--priority`, `--queue`,
  `priority:` / `queue:` / `!` steering prefixes, `[PRIORITY]` delivery ordering.
- [x] Update active plan, invalidate obsolete subtasks, preserve unaffected completed work —
  objective revision replans (completed work preserved but flagged for revalidation; in-progress
  work returns to pending); priority/constraint steering adds tracked plan tasks.
- [x] Prevent ordinary user messages from accidentally terminating persistence; explicit
  cancellation phrases and `/persistent cancel` are honoured immediately.

## 9. Execution Controls

- [x] Pause, resume, stop, restart, edit objective, clear objective, request verification, inspect
  plan/pending/completed/blockers, change budgets, emergency stop and cancel pending continuations.
- [x] Suggested command interface implemented:
  `/persistent <objective>`, `/goal <objective>` alias, `on`, `off`, `pause`, `resume`, `stop`,
  `status`, `edit`, `plan`, `verify`, `history`, `budget`, `reset` (plus `restart`, `clear`,
  `steer`/`priority`/`queue`, `pending`, `completed`, `blockers`, `logs`, `export`, `checkpoint`,
  `notifications`, `settings`, `help`).

## 10. Persistent Memory and Context

- [x] Persist original objective, execution state, plan, task progress, user feedback, verification
  results, architectural decisions, failed approaches, known blockers, pending events, token/cost
  usage — durable `GoalContract` fields and storage records.
- [x] Preserve context across compaction and restore critical instructions — instruction entry,
  `compaction` hook, compaction event re-assertion and `context` hook fallback.
- [x] Rolling execution summaries, important file references, reload relevant context, prevent
  unbounded growth, detect stale context — `contextSummary`, checkpoint file lists, instruction
  entry re-assertion, bounded arrays/history/logs and `contextIsStale`.
- [x] Versioned storage schema, guarded writes with backup recovery, recover from corrupted state,
  isolate state between projects and sessions — schema v4 + migrations, `RunStore.replace`,
  backup key recovery, project validation/filtering and per-session keys.
- [x] Suggested `PersistentState` structure exported in `src/core/types.ts` with `toPersistentState`.

## 11. Crash Recovery and Resilience

- [x] Restore execution after OpenCode restarts and plugin reloads, recover network/provider/rate
  limit/timeout failures, recover interrupted tool calls, detect incomplete operations, reconcile
  filesystem changes, checkpoints, bounded retries, circuit breakers, idempotency ids, stale-lock
  detection, configurable automatic recovery — recovery plans + leases + operation records + retry
  scheduler + circuit breaker + event-stream reconnect + workspace re-check.
- [x] Never replay side-effectful operations — interrupted operations are aborted; fresh
  `re-check state` continuation only.
- [x] Tool calls are recorded as intent/committed/aborted operations; recovery aborts incomplete
  intents and cancels stale child sessions.

## 12. Token, Cost and Resource Management

- [x] Track input, output, reasoning and cached tokens, estimated costs, elapsed/active time,
  model/reviewer calls and child-session usage.
- [x] Maximum token budget, monetary budget, execution duration, iteration count, consecutive
  failures, concurrent subagents, tool execution duration, subagent depth, retries, circuit
  thresholds, wake rate and improvement rounds.
- [x] Configurable unlimited mode for selected budgets — `0` / `unlimited` for token/cost/time
  budgets, with an effectively unlimited iteration sentinel.
- [x] Warn before configured limits; pause when a hard budget is reached with a stop reason and
  notification.
- [x] Deterministic checks for verification, context kept outside the conversation, cached reviewer
  verdicts avoided when still valid.

## 13. Permissions and Security

- [x] Preserve existing permissions and approval requirements; wait for necessary user decisions;
  never override denied permissions; preserve tool permission policies.
- [x] Enforce workspace boundaries, respect host sandbox/tool policies, prevent privilege escalation,
  protect credentials/environment variables and redact secrets from logs/checkpoints/reports.
- [x] Treat external content as untrusted data, escape/wrap objectives and events, protect against
  indirect prompt injection, distinguish user instructions from external events.
- [x] Audit autonomous tool execution and request approval for actions that require it.
- [x] Prevent autonomous agents from modifying their own permission policies/config — tool boundary
  hook blocks writes to `.opencode/persistent.json`, the plugin directory, `opencode.json(c)` and
  `.opencode/opencode.json(c)` while a run is active.

## 14. Parallel Execution and Subagents

- [x] Independent concurrent sessions; isolated worktrees when configured/needed; delegation of
  independent subtasks; planner/implementation/research/reviewer/verification agent profiles.
- [x] Track parent/child sessions, synchronise task progress, prevent conflicting file
  modifications via scope checks/worktree isolation, resolve dependencies, aggregate results.
- [x] Cancel child agents when parent is cancelled/paused/unloaded, include child usage in shared
  budgets, enforce maximum concurrent agents and recursion depth, and cancel orphaned child
  sessions during recovery.
- Host limitation: OpenCode's own native subagent tool is not throttled by this plugin; the limits
  apply to persistent-mode delegation and tracked child sessions.

## 15. Terminal and Desktop Interface

- [x] TUI infinity and resting indicators; pause/resume shortcuts (`Alt+P`/`Alt+R`) and commands;
  current objective, phase, current subtask, completed/remaining task counts, active subagents,
  iteration counter, elapsed time, token usage, estimated cost, verification progress, next wake,
  blocker/permission/completion/failure notifications, expandable execution details (`Alt+D`) and
  a settings panel (`Alt+,` or `/persistent settings`).
- [x] **Desktop integration (conditional "if required")** — not required for the terminal/server
  deliverable; the experimental desktop GUI API is not shipped. The server RPC contract is ready
  for a GUI client. See `docs/LIMITATIONS.md`.

## 16. Logging and Observability

- [x] Structured execution logs with configurable levels/debug mode, state transition history,
  tool execution history, goal modification history, verification history, error/retry/wake/
  resource/subagent histories and duration metrics.
- [x] User-visible decision summaries, exportable execution reports (`/persistent export`), and
  automatic rotating log files (configured file sink, size limit, backup count).

## 17. OpenCode API Integration

- [x] Targets OpenCode V2 with pinned `@opencode/plugin` 2.5.1 dev dependency and peer range
  `^2.4.5`; version gate refuses unsupported hosts; capabilities/hook detection recorded.
- [x] `HostPort` abstraction over the session API; same-turn `experimental.idle` continuation plus
  cross-turn `execution.succeeded` fallback.
- [x] `command.transform` (`/persistent`, conditional `/goal` alias), `session.hook("prompt")`,
  `context`, `compaction`, `retry`, `model.request`/`experimental.model.resolve`, `experimental.idle`,
  `session.synthetic`, `instructions.entry.put`, `session.generate`,
  `experimental.generate.text`, `session.interrupt`, `event.subscribe`, `storage.get/set/scan`,
  `tool.transform`, `tool.hook(execute.before/after)`, `agent.transform` (role metadata for
  existing agents), `rpc.register`.
- [x] Persistent storage, context injection, compaction handling, command registration, TUI
  integration, cleanup on plugin unload; native automation system investigated and documented
  (`docs/RESEARCH.md`, `docs/LIMITATIONS.md`) while in-process scheduling remains the wake
  mechanism.
- [x] V1 compatibility (optional) — intentionally unsupported with an explicit version gate.
- [x] The admission race is handled with a fence and retraction (re-read before/after queueing,
  deterministic message id, inbox cancellation when exposed or interrupt fallback).

## 18. Recommended Project Architecture

- [x] Functional equivalents implemented in the existing layout: engine/state machine
  (`src/core`), goals (`src/goals`), verification/improvement (`src/verification`), memory/context
  (`src/persistence`, `src/context`, `src/memory`), resting/scheduler (`src/scheduling`), steering
  (`src/steering`), resources/budgets/retries (`src/resources`, `src/budgets`), agents
  (`src/agents`), security (`src/security`), integrations (`src/adapters/opencode`), commands/hooks/
  tools(RPC) (`src/plugin`), telemetry (`src/telemetry`), TUI (`src/tui.tsx`), RPC (`src/plugin/rpc.ts`).

## 19. Mandatory Acceptance Tests

All covered by unit/recovery tests and/or real-host integration scenarios:

- [x] Agent stops with unfinished tasks → automatically continues (lifecycle, multi-iteration).
- [x] All completion criteria pass → terminates successfully.
- [x] Model falsely claims completion → verification rejects completion (failed check, missing
  evidence, incomplete markers).
- [x] User feedback mid-execution → incorporated.
- [x] User asks a question → answered/queued without abandoning objective; continuation retains it.
- [x] User pauses/resumes/cancels → calls stop, progress restores, no later calls.
- [x] Context window fills → compaction retains objective.
- [x] OpenCode crashes → restores saved execution (recovery + real integration restart).
- [x] API rate-limit error → bounded retry with backoff; permanent errors do not retry; circuit
  opens after repeated transient failures and supports half-open recovery.
- [x] Model repeats failed approach → loop detected, strategy changes then pauses.
- [x] External event arrives → wakes resting execution (including new git/github/ci/process watchers).
- [x] No external events → zero model tokens while waiting.
- [x] Permission denied → not bypassed, remembered and never re-asked.
- [x] Budget exhausted → pauses with explanation; resume refused until extension.
- [x] Two sessions concurrently → isolated state; projects sharing storage are isolated.
- [x] Duplicate wake events → no duplicate execution (dedup + consumed condition + admission fence).
- [x] Tests fail after implementation → remediation continuation with failing check feedback.
- [x] Requirements change → plan updated, affected completed work flagged for revalidation,
  in-progress/regressed work reopened.
- [x] Plugin reloads → cleanup/dispose, lease adoption, and no duplicate hooks/workers in a process
  (server registrations disposed; second controller cannot double-admit).

## 20. Recommended Build Order

All phases have corresponding implementation and tests: plugin registration/API compatibility;
state/state machine; goal management; continuation engine; verification; pause/resume/cancel;
compaction/recovery; budgets/loop detection; steering; continuous improvement; resting/watchers;
TUI; subagents/parallel work; desktop (conditional, not required); advanced monitoring; packaging
and tests.

## Verification commands run

```text
npm run lint                 # host-independent boundaries + source hygiene
npm run typecheck
npm run test                 # 227 tests, 22 files
npm run build
OPENCODE_BIN=/home/bh/.opencode/bin/opencode npm run test:integration   # OpenCode 2.5.1, 12 scenarios
npm run verify:package       # tarball + clean install + exports
```

Note: the repository's previous documentation claims 2.4.5 integration coverage from an earlier
release; this checklist run exercised the installed **2.5.1** binary for all scenarios.
