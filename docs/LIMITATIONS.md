# Limitations

Honest list of what this implementation does not do, and what it does only approximately. Items are
ordered by how likely they are to matter.

## Execution model

1. **Continuation is at the idle boundary.** Persistent Mode keeps one logical goal alive and continues
   within the same OpenCode execution through the `experimental.idle` hook (the same stop-hook
   primitive the native goal uses). It cannot force a model to continue mid-turn, and it cannot
   avoid an idle boundary. There is no equivalent of a provider-level "continue this response".
   When the idle hook is unavailable, a cross-turn fallback uses `session.execution.succeeded`
   events.
2. **Nothing runs while the host is offline.** Timers, file watchers and pollers live inside the
   OpenCode server process. If the server stops, the computer sleeps or power is lost, no work
   happens; the durable contract survives and the run is paused (or resumed) on the next start.
   Persistent Mode never claims otherwise.
3. **One server process per database.** The lease and recovery rules assume a single OpenCode server
   writing to one database. In-process writes are serialised by mutexes and `RunStore.replace`; across
   processes the durable lease, control epoch and guarded write fence are the safety net. There is no
   distributed lock. Running two servers against the same database is unsupported.
4. **In-flight requests can overshoot budgets.** Budgets are enforced at every admission (initial,
   resume, edit, budget extension, wake, recovery). A long model request or a long check that is
   already running may cross a token, time or cost limit before the next boundary notices. Limits are
   "strict at admission, best-effort in flight".
5. **Subagent concurrency is enforced for plugin delegation only.** `maxConcurrentSubagents`,
   `maxSubagentDepth`, dependency readiness and file-scope conflicts are enforced by
   `controller.delegate` / the `persistent_delegate` tool, with optional worktree isolation. The
   plugin does not throttle OpenCode's own native subagent tool.
6. **Inbox cancellation depends on the host.** The V2 plugin API used here does not expose
   `session.inbox.cancel`; the adapter feature-detects a runtime method. When it is unavailable, a
   fenced admission is stopped with `session.interrupt` rather than removed from the queue. The
   durable fence still prevents further admission.
7. **A restarted server cannot inspect a pre-existing queued prompt.** Inbox tracking is event-based
   (plus a runtime inbox API when present). Recovery may therefore admit a fresh re-check
   continuation even if an old synthetic prompt was never delivered; the fresh prompt is safe and
   asks the model to re-inspect the world, but it can duplicate one model turn.

## Verification

8. **A reviewer is only as good as its model.** Deterministic checks are the primary gate and run on
   every boundary when configured; the reviewer is consulted when checks are absent or pass. A weak
   reviewer can still be too generous *when there are no checks*, so `--check` is strongly
   recommended for any objective with an observable acceptance criterion.
9. **The reviewer cannot run tools.** It sees the objective, the criteria, tasks, check results and a
   bounded evidence summary. It never reads the repository itself. This is intentional (read-only
   review), but it means the evidence summary is the whole basis of a model verdict.
10. **Inferred checks are conservative.** `auto` recognises well-known npm scripts (`test`,
    `test:integration`, `test:regression`, `test:unit`, `test:e2e`, `typecheck`, `lint`, `build`) and
    common Python/Rust/Go test manifests. It never invents a command for an unfamiliar stack; add
    `--check` explicitly. All inferred checks run through the host permission gate.
10b. **Improvement revert is recommendation-based.** When a refinement scores worse than the best
    prior result, the loop stops, records the failed approach and keeps the verified prior result.
    Automatic filesystem rollback only happens when a safe host mechanism exists; the plugin does
    not run destructive git commands on its own.

## Resting and events

11. **No native automation dependency.** Resting is implemented with in-process timers/watchers, not
    with OpenCode automations. That works whenever the server is running but does not survive the
    server being down (see 2). Native automations were investigated and are a complementary
    facility, not a dependency.
12. **File watching depends on the OS.** `fs.watch` is used, with a parent-directory fallback for
    files that do not exist yet. Recursive watching is platform-dependent; nested directory trees
    may need an explicit `external` poller.
13. **External/GitHub/CI/process pollers are bounded and coarse.** They compare the trimmed
    stdout/exit code of a permission-gated command with exponential backoff, optional filter and a
    poll cap. GitHub issue/PR and CI watchers use `gh` by default (override with a condition
    `command` or use `external`). Rich status changes inside a payload require a command that prints
    a stable summary.
14. **No full cron.** Wake conditions support time, interval, file, git, background, user, MCP,
    GitHub issue/PR, CI, process and command polling. Cron expressions are not implemented; use an
    interval or an external scheduler.

## Subagents, security and UI

14b. **Agent creation is host-controlled.** The plugin API's `agent.transform` can update existing
    agents but not create new ones; specialized planner/implementation/research/reviewer/verification
    roles are applied as prompts/profile metadata to delegated child sessions. Native OpenCode
    subagent tools are not throttled.
14c. **Desktop GUI is not shipped.** The `gui-experimental` API is experimental and conditional in
    the checklist; the TUI and RPC contract are complete and the server is GUI-agnostic.
14d. **Protected-path guard covers tool calls made through OpenCode's tool hooks.** It blocks edits
    to the persistent config, plugin directory and `opencode.json(c)` while a run is active; shells
    with write access still obey OpenCode's own permission/sandbox rules (the plugin does not add a
    second sandbox).
14e. **Automatic improvement rollback is not a destructive git operation.** See 10b; the prior
    verified result is retained and the failed refinement is stored as a failed approach.

## Context

15. **Instruction entries are preferred, not guaranteed.** When the host lacks
    `session.instructions.entry`, the goal is re-introduced through the `context` hook after
    compaction. That fallback inserts a small reminder into the request only (not the stored
    history) and checks whether the objective is already visible, but it is less robust than the
    instruction entry.
16. **Goal context is a summary, not a transcript.** After compaction the model sees the objective,
    constraints, criterion statuses and the newest checkpoint. Details not in the checkpoint
    (unrecorded reasoning, exact tool output) are gone, by design: no private chain-of-thought is
    stored.
17. **Checkpoints are bounded.** Up to 20 per run are retained; history is capped at 200 entries.
    A very long run keeps the newest summaries, not a full audit log.

## UI

18. **TUI is a live status line + dialogs, not a full-screen IDE.** It shows infinity/resting state,
    objective, phase/subtask, task counts, agents, iteration, elapsed, tokens, cost, criteria,
    verification, next wake, blockers and notifications; `Alt+D` expands details and `Alt+,` opens a
    settings/action panel. It uses a lightweight unref'd elapsed ticker. It is unit-tested only; no
    real-TUI integration run exists.
19. **No Desktop GUI part.** The `gui-experimental` plugin API is explicitly experimental and recently
    reworked; the server part and RPC are ready for one, but no GUI part ships (conditional checklist
    item).
20. **Pointer interaction and full-screen panels are not implemented.**

## Additional operational limits

20a. **Settings editing in the UI is limited.** `/persistent settings` displays configuration and
    sources; changes are made in `.opencode/persistent.json`, the global config, `/persistent budget`,
    or start flags (budgets/steering/controls are live per session).
20b. **Storage has no compare-and-set transaction.** Atomicity is provided by process critical
    sections, guarded writes, fences and a last-known-good backup recovered when the primary record
    is corrupt; two server processes against one database remain unsupported.

## Compatibility

21. **V1 OpenCode is unsupported.** Only the V2 plugin API is targeted; 1.x plugins use a different
    package and module shape.
22. **2.5.1 is integration-tested; 2.4.5 was tested by the earlier core harness; 2.6.x is allowed
    but untested.** The version gate accepts 2.4+; see COMPATIBILITY.md. Other patch releases share
    the API surface but were not individually exercised.
23. **Remote/TUI-only setups are unverified.** The RPC surface is location-aware and the TUI part
    uses the connected client, but no remote-server integration test exists.

## Benchmarks

24. **Benchmarks measure mechanism, not intelligence by default.** `benchmarks/run.mjs` uses a
    deterministic mock model, so tokens and wall time reflect harness overhead and the mock's fixed
    answers, not real model behaviour or cost. The opt-in `benchmarks/real-model.mjs` uses a real
    provider but has no published results; no claim is made that Persistent Mode completes more real
    tasks than another strategy.
25. **No published performance numbers.** Results from `benchmarks/run.mjs` on one machine with a
    mock provider are reproducible but not representative of production workloads.

## Operations

26. **Storage grows with runs unless reset.** Finished runs are kept (with bounded history, 20
    checkpoints and 500 log records each) so `/persistent history` and recovery work. `/persistent
    reset` deletes a session's saved state (`RunStore.delete`); there is no automatic cross-run
    retention policy.
27. **Windows support is untested.** The command runner uses `cmd.exe /d /s /c` and the shell is
    configurable, but no Windows integration run was performed.
28. **A live process keeps its lease.** The heartbeat renews leases for every run this process owns,
    including long model calls. If the process dies, the lease expires and recovery takes over, as
    designed; there is no cross-machine takeover protocol.
29. **Content-aware fingerprints cost a diff.** The adapter asks the host for a working-tree diff at
    each boundary. On a very large repository that can be slower than status-only fingerprints;
    correctness was chosen over the cheaper metadata hash. A host that cannot provide diff text falls
    back to metadata and forces re-verification.
