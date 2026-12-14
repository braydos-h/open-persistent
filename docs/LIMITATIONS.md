# Limitations

Honest list of what this implementation does not do, and what it does only approximately. Items are
ordered by how likely they are to matter.

## Execution model

1. **Continuation is at the idle boundary.** Persistent Mode keeps one logical goal alive and continues
   within the same OpenCode execution through the `experimental.idle` hook (the same stop-hook
   primitive the native goal uses). It cannot force a model to continue mid-turn, and it cannot
   avoid an idle boundary. There is no equivalent of a provider-level "continue this response".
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
5. **Subagent concurrency is advisory.** `maxConcurrentSubagents` is recorded and enforced for the
   plugin's own delegation decisions, but the actual number of child sessions is scheduled by
   OpenCode. The plugin does not throttle OpenCode's subagent tool.
6. **Inbox cancellation depends on the host.** The V2 plugin API used here does not expose
   `session.inbox.cancel`; the adapter feature-detects a runtime method. When it is unavailable, a
   fenced admission is stopped with `session.interrupt` rather than removed from the queue. The
   durable fence still prevents further admission.
7. **A restarted server cannot inspect a pre-existing queued prompt.** Inbox tracking is event-based
   (plus a runtime inbox API when present). Recovery may therefore admit a fresh re-check
   continuation even if an old synthetic prompt was never delivered; the fresh prompt is safe and
   asks the model to re-inspect the world, but it can duplicate one model turn.

## Verification

8. **A reviewer is only as good as its model.** Deterministic checks are the primary gate; the
   reviewer is consulted when checks are absent or pass. A weak reviewer can still be too generous
   *when there are no checks*, so `--check` is strongly recommended for any objective with an
   observable acceptance criterion.
9. **The reviewer cannot run tools.** It sees the objective, the criteria, the check results and a
   bounded evidence summary. It never reads the repository itself. This is intentional (read-only
   review), but it means the evidence summary is the whole basis of a model verdict.
10. **Inferred checks are conservative.** `auto` only recognises well-known manifests and scripts. It
   never invents a test command for an unfamiliar stack; add `--check` explicitly.

## Resting and events

11. **No native automation dependency.** Resting is implemented with in-process timers/watchers, not
   with OpenCode automations. That works whenever the server is running but does not survive the
   server being down (see 2). If automations are enabled, they are a complementary facility, not a
   dependency.
12. **File watching depends on the OS.** `fs.watch` is used, with a parent-directory fallback for
    files that do not exist yet. Recursive watching is platform-dependent; nested directory trees
    may need an explicit `external` poller.
13. **External pollers are bounded and coarse.** They compare the trimmed stdout/exit code of a
    command, with exponential backoff and a poll cap. Rich status changes inside a payload require a
    command that prints a stable summary.
14. **No full cron.** Wake conditions support time, interval, file, background, user, MCP and a
    command poller. Cron expressions are not implemented; use an interval or an external scheduler.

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

18. **TUI status is a composer line, not a pinned panel.** It shows state, iteration, tokens, budget,
    criteria and the objective, updates from RPC events, and offers Alt+P/Alt+S/Alt+C. A full-screen
    panel, a persistent ∞ badge and pointer interaction are not implemented.
19. **No Desktop GUI part.** The `gui-experimental` plugin API is explicitly experimental and recently
    reworked; the server part and RPC are ready for one, but no GUI part ships.
20. **No live elapsed-time ticker in the TUI.** The status line updates on server-published changes
    rather than every second, to avoid a timer per slot render.

## Compatibility

21. **V1 OpenCode is unsupported.** Only the V2 plugin API is targeted; 1.x plugins use a different
    package and module shape.
22. **2.4.5 and 2.5.1 are integration-tested; 2.6.x is allowed but untested.** The version gate
    accepts 2.4+; see COMPATIBILITY.md. Other patch releases share the API surface but were not
    individually exercised.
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

26. **Storage grows with runs.** Finished runs are kept (with bounded history and 20 checkpoints each)
    so `/persistent history` and recovery work. Deleting runs is manual (`RunStore.delete`); no
    retention policy is implemented.
27. **Windows support is untested.** The command runner uses `cmd.exe /d /s /c` and the shell is
    configurable, but no Windows integration run was performed.
28. **A live process keeps its lease.** The heartbeat renews leases for every run this process owns,
    including long model calls. If the process dies, the lease expires and recovery takes over, as
    designed; there is no cross-machine takeover protocol.
29. **Content-aware fingerprints cost a diff.** The adapter asks the host for a working-tree diff at
    each boundary. On a very large repository that can be slower than status-only fingerprints;
    correctness was chosen over the cheaper metadata hash. A host that cannot provide diff text falls
    back to metadata and forces re-verification.
