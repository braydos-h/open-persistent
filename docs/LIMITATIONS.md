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
   writing to one database, which is OpenCode's own model of local operation. Running two servers
   against the same database could pause a live run via recovery; it cannot cause a double admission
   for the same run because the lease owner check fails, but the behaviour is "pause", not "share".
4. **In-flight requests can overshoot budgets.** Budgets are enforced at admission boundaries. A long
   model request or a long check that is already running may cross a token, time or cost limit before
   the next boundary notices. Limits are therefore "strict at admission, best-effort in flight".
5. **Subagent concurrency is advisory.** `maxConcurrentSubagents` is recorded and enforced for the
   plugin's own delegation decisions, but the actual number of child sessions is scheduled by
   OpenCode. The plugin does not throttle OpenCode's subagent tool.

## Verification

6. **A reviewer is only as good as its model.** Deterministic checks are the primary gate; the
   reviewer is consulted when checks are absent or pass. A weak reviewer can still be too generous
   *when there are no checks*, so `--check` is strongly recommended for any objective with an
   observable acceptance criterion.
7. **The reviewer cannot run tools.** It sees the objective, the criteria, the check results and a
   bounded evidence summary. It never reads the repository itself. This is intentional (read-only
   review), but it means the evidence summary is the whole basis of a model verdict.
8. **Inferred checks are conservative.** `auto` only recognises well-known manifests and scripts. It
   never invents a test command for an unfamiliar stack; add `--check` explicitly.

## Resting and events

9. **No native automation dependency.** Resting is implemented with in-process timers/watchers, not
   with OpenCode automations. That works whenever the server is running but does not survive the
   server being down (see 2). If automations are enabled, they are a complementary facility, not a
   dependency.
10. **File watching depends on the OS.** `fs.watch` is used, with a parent-directory fallback for
    files that do not exist yet. Recursive watching is platform-dependent; nested directory trees
    may need an explicit `external` poller.
11. **External pollers are bounded and coarse.** They compare the trimmed stdout/exit code of a
    command, with exponential backoff and a poll cap. Rich status changes inside a payload require a
    command that prints a stable summary.
12. **No full cron.** Wake conditions support time, interval, file, background, user, MCP and a
    command poller. Cron expressions are not implemented; use an interval or an external scheduler.

## Context

13. **Instruction entries are preferred, not guaranteed.** When the host lacks
    `session.instructions.entry`, the goal is re-introduced through the `context` hook after
    compaction. That fallback inserts a small reminder into the request only (not the stored
    history) and checks whether the objective is already visible, but it is less robust than the
    instruction entry.
14. **Goal context is a summary, not a transcript.** After compaction the model sees the objective,
    constraints, criterion statuses and the newest checkpoint. Details not in the checkpoint
    (unrecorded reasoning, exact tool output) are gone, by design: no private chain-of-thought is
    stored.
15. **Checkpoints are bounded.** Up to 20 per run are retained; history is capped at 200 entries.
    A very long run keeps the newest summaries, not a full audit log.

## UI

16. **TUI status is a composer line, not a pinned panel.** It shows state, iteration, tokens, budget,
    criteria and the objective, updates from RPC events, and offers Alt+P/Alt+S/Alt+C. A full-screen
    panel, a persistent ∞ badge and pointer interaction are not implemented.
17. **No Desktop GUI part.** The `gui-experimental` plugin API is explicitly experimental and recently
    reworked; the server part and RPC are ready for one, but no GUI part ships.
18. **No live elapsed-time ticker in the TUI.** The status line updates on server-published changes
    rather than every second, to avoid a timer per slot render.

## Compatibility

19. **V1 OpenCode is unsupported.** Only the V2 plugin API is targeted; 1.x plugins use a different
    package and module shape.
20. **Only 2.5.1 is integration-tested end to end.** 2.4.x is supported by the version gate and
    shares the API surface; 2.6.x is allowed but not yet verified. See COMPATIBILITY.md.
21. **Remote/TUI-only setups are unverified.** The RPC surface is location-aware and the TUI part
    uses the connected client, but no remote-server integration test exists.

## Benchmarks

22. **Benchmarks measure mechanism, not intelligence.** The harness uses a deterministic mock model,
    so tokens and wall time reflect harness overhead and the mock's fixed answers, not real model
    behaviour or cost. No claim is made that Persistent Mode completes more real tasks than another
    strategy; the benchmark shows verification, continuation counts and resting behaviour under
    identical inputs.
23. **No published performance numbers.** Results from `benchmarks/run.mjs` on one machine with a
    mock provider are reproducible but not representative of production workloads.

## Operations

24. **Storage grows with runs.** Finished runs are kept (with bounded history and 20 checkpoints each)
    so `/persistent history` and recovery work. Deleting runs is manual (`RunStore.delete`); no
    retention policy is implemented.
25. **Windows support is untested.** The command runner uses `cmd.exe /d /s /c` and the shell is
    configurable, but no Windows integration run was performed.
26. **A paused run keeps a lease.** The heartbeat renews leases for parked runs while the process is
    alive. If the process dies, the lease expires and recovery takes over, as designed; there is no
    cross-machine takeover protocol.
