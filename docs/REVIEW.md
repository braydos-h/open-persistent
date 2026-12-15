# Production-readiness review — 2026-12-13

Scope: the existing `opencode-persistent` repository at version `0.1.0`, reviewed and hardened for
`0.2.0`. Architecture and public plugin integration were preserved. This document records what was
confirmed broken, what changed, what was tested, and what remains limited.

## Method

- Read every module under `src/`, the unit/recovery/integration tests, the mock provider and the
  benchmark harness.
- Ran the existing suite before changes: **136 tests, 13 files, passing**.
- Ran the integration harness against real OpenCode 2.5.1 and 2.4.5 with the deterministic mock
  provider.
- Added barrier-based concurrency tests (no timing sleeps), accounting tests, admission-gate tests
  and new integration scenarios.
- Checked the npm tarball and installed it in a clean temporary directory with `--omit=dev`.

## Confirmed bugs and fixes

### State and concurrency

1. **Guarded writes were not atomic.** `RunStore.replace` read, compared, then wrote. Two writers
   could both pass the compare against the same snapshot and the second silently overwrote the
   first. Fixed by a store-level critical section, a shared per-run state mutex for lifecycle
   read-modify-write, and a compare that includes the control epoch. Regression test:
   `tests/unit/concurrency.test.ts` (gated storage, exactly one winner).
2. **Lifecycle commands could lose a race with a lease renewal or boundary write.** Commands now use
   the same state mutex as recovery and lease renewal; the lock is never held across a model call.
3. **Cancellation/pause could be overtaken by a continuation admitted immediately afterwards.**
   Admission now carries a durable token (operation id, objective revision, control epoch, lease
   epoch). The contract is re-read before and after `session.synthetic`; a losing admission is
   retracted through inbox cancellation (or `interrupt` when unavailable).
4. **Admission retries were not idempotent.** `AdmitInput.id` existed but was never passed; retries
   could enqueue duplicate prompts. The host now receives a deterministic `msg_…` id derived from
   the operation id. Regression test covers a duplicate admit.
5. **Active runs were not heartbeat-renewed.** Only parked runs renewed leases, so a long model call
   could let the lease expire; a heartbeat could also invalidate an in-flight guarded write by
   changing `updatedAt`. `touchLease` renews every owned run while preserving `updatedAt`.
6. **Recovery mutated operation records under a live lease.** It aborted intents before checking
   whether another process still owned the run. It now checks the lease first, skips terminal runs,
   and applies aborts after the recovered contract commits.
7. **Recovery plans lost their `abortedOperations` list.** The plan field was always empty. Fixed.
8. **A failed rest decision still armed the scheduler.** Checkpoints/instruction entries were also
   written before the guarded write committed. Decision side effects now follow a committed write;
   the rest timer is armed only on success.
9. **`/persistent checkpoint` could throw after losing a write race.** It now writes a checkpoint
   record only when the mutation returned a committed contract.
10. **A user message that woke a resting run left it in `RESTING`.** It is now moved to `EXECUTING`
    without queueing a second synthetic prompt; the user's turn is governed by the next boundary.
11. **Editing a resting/waiting run admitted a continuation while still resting.** Objective edits
    now disarm the scheduler, re-open parked states to `EXECUTING`, retract an old admission, and reset
    stale progress/failure/criterion state.
12. **A deleted child session cancelled the parent run.** Event handling now only applies
    session deletion, native-goal conflict and matching permission replies to the run's own session.
13. **`maxIterations` could be set to zero**, which the budget evaluator treated as "unlimited".
    Budget extension now rejects zero; partial known cost over the cap is still enforced.
14. **`/persistent --rest time:10m` was silently ignored.** A duration was interpreted as an epoch.
    Relative durations now resolve to `now + duration`; a regression assertion was added.
15. **External wait pollers ran commands without `assertPermission`**, contradicting the security
    document. They now pass through the host permission gate. File wake paths are confined to the
    run directory.
16. **The rest-expiry timer was attached to the first wait condition**, so an invalid/consumed first
    condition could remove the only maximum-rest bound. It is now a run-level timer.
17. **Interval/external conditions accepted non-finite `nextAt`/`polls`.** Validation now rejects
    them, and in-place condition updates clear a stale debounce timer.

### Verification and fingerprints

18. **Workspace fingerprints were content-blind.** They hashed path/status/additions/deletions, so
    `enabled = true` → `enabled = false` was invisible. The adapter now hashes status plus the
    working-tree patch text. A metadata-only fallback is marked untrustworthy.
19. **Cached verdicts/criteria could survive content changes.** `met` criteria carry
    `verifiedFingerprint` and are invalidated when content changes; a metadata-only fingerprint
    forces re-review. Inferred check specs are re-inferred when the fingerprint changes.
20. **A complete verdict could be reported after a failed commit.** Completion now returns only
    after the guarded write succeeds. Reviewer calls on a failed deterministic check remain zero.

### Accounting

21. **`session.usage.updated` was summed as a delta.** That event carries cumulative session totals;
    summing it inflated every counter. It is now ignored for delta purposes and cumulative
    `session.get` totals are reconciled.
22. **Cumulative session totals and the message list were added together.** They describe the same
    calls; the code now reconciles them by maximum.
23. **Reviewer tokens/cost were discarded.** `requestVerdict` now returns a token breakdown and cost,
    including failed attempts; continuation adds it once and skips the host's `generate` usage event
    to avoid double counting. Stateless reviewer usage is marked unknown rather than zero.
24. **Child session cost was excluded from the parent cost budget.** Child deltas now add to the
    top-level cost and the child subtotal; child cumulative totals are reconciled.
25. **Usage could be lost when a boundary returned early** (pending input or a lost race). Uncommitted
    deltas are kept in `pendingUsage` and cleared only after a successful guarded write.
26. **`maxReviewerRetries` changes did not update the reviewer retry count.** The budget command keeps
    them in sync.

### Admission audit

27. **Initial execution, resume, edit, budget extension, scheduled wake, RPC wake and recovery had
    different checks.** They now share one gate: ownership/lease, budget, native Goal Mode, pending
    permissions/forms and pending input. Resume of a budget-exhausted run is refused until the user
    extends the budget. Recovery auto-resume cannot bypass budget or native-goal conflicts.

### Packaging and documentation

28. **`./core` and `./testing` exports pointed at TypeScript source**, so runtime imports failed.
    Both now build to `dist/core.js` and `dist/testing.js`; the clean-install check imports them.
29. **`dist/` was not guaranteed to exist at pack time.** Added `prepack`; added
    `npm run verify:package` (tarball contents + clean install + every export).
30. **The TUI re-fetched its run on every render**, causing a render/fetch loop. Removed.
31. **README over-claimed** "verified results" and blurred implemented/tested/experimental/planned
    features. The README now has an explicit status table and separates mock, real-model, TUI,
    Windows and 2.6.x claims.
32. **A late write for an older terminal run could steal the session index.** `RunStore.put` only
    links an absent or matching index; `/persistent start` links a replacement run explicitly.
    Regression test covers a delayed write for the old run.

## Reproducible test results

All commands were run on this machine on 2026-12-13. OpenCode 2.5.1 was installed from
`@opencode/cli@2.5.1`; 2.4.5 is the local CLI.

### Typecheck

```text
$ npm run typecheck
> tsc --noEmit
(exit 0)
```

### Unit and recovery suite

```text
$ npm test
Test Files  16 passed (16)
     Tests  161 passed (161)
```

Includes the original 136 assertions plus:

- `tests/unit/concurrency.test.ts` — gated compare-and-write, lease heartbeat, pause during review,
  cancel/edit during a blocked admission, concurrent start/control, idempotent admission, child
  deletion.
- `tests/unit/accounting.test.ts` — content fingerprints, cumulative usage, reviewer retries, child
  cost, stateless reviewer unknown cost.
- `tests/unit/admission.test.ts` — budget resume refusal, wake vs native goal, wake vs permission,
  initial permission/input parking.
- scheduler/command additions for permission-gated external pollers and relative `time:` rests.

### Integration suite (real OpenCode, deterministic mock provider)

```text
$ OPENCODE_BIN=/tmp/opencode-2.5.1/node_modules/@opencode/cli-linux-x64/bin/opencode npm run test:integration
✓ tests/integration/persistent.integration.test.ts (1 test) 25.9s
```

```text
$ OPENCODE_BIN=/home/bh/.opencode/bin/opencode npx vitest run tests/integration   # OpenCode 2.4.5
✓ tests/integration/persistent.integration.test.ts (1 test) 27.4s
```

Observed 2.5.1 harness result (one run):

| Scenario | Result |
|---|---|
| completion | `COMPLETED`, check pass, reviewer 1 |
| resting / file wake | `RESTING` with 0 calls; wake → `EXECUTING`, 1 call |
| pause / resume / cancel | 0 calls paused, 1 admission resume, 0 after cancel |
| native goal | `PAUSED` (`native_goal_conflict`), second start refused |
| multi-iteration | `COMPLETED`, iteration 2, 3 step writes |
| compaction | `COMPLETED`, iteration 2 |
| failed verification | `PAUSED` (stagnation) or `FAILED`, check `fail`, 0 reviewer calls |
| provider failure | `PAUSED`/`FAILED`, never `COMPLETED` |
| permission denial | check `denied`, `PAUSED`/`FAILED`, 0 reviewer calls |
| kill + restart | `COMPLETED` after restart, 5 calls after restart, history contains recovery |

### Package

```text
$ npm run verify:package
clean install imports the plugin, RPC, core and testing entry points
package verified: opencode-persistent-0.2.0.tgz (53 files)
```

### Benchmark (mechanism, mock provider)

```text
$ OPENCODE_BIN=... npm run bench
ordinary       2 requests, 1769 ms, verified no
native goal    3 requests,  337 ms, verified no
persistent     3 requests,  372 ms, verified yes
ralph loop     2 requests,  123 ms, verified no
```

The optional real-model benchmark was **not run**: no real provider credentials were supplied. It is
documented as experimental and has no published result.

## Remaining limitations

See `docs/LIMITATIONS.md`. The review did not remove these:

- no distributed lock across server processes (durable lease + guarded write only);
- budgets are strict at admission but an in-flight request can overshoot;
- the V2 plugin API does not expose `session.inbox.cancel`; the adapter feature-detects it and falls
  back to `interrupt`, so a queued prompt may not be removable;
- recovery can duplicate one model turn if a pre-existing queued prompt cannot be inspected;
- stateless reviewer usage is not reported by the host API and is recorded as unknown;
- no Windows integration run, no 2.6.x integration run, no Desktop GUI;
- the TUI status line has unit tests only;
- the default benchmark is mechanism-only; real-model results are unpublished.

## Not published

Version was bumped to `0.2.0` and `CHANGELOG.md` was added. Nothing was published to npm or any
registry; publishing requires explicit authorisation.
