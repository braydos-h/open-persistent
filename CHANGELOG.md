# Changelog

All notable changes to this project. The format follows Keep a Changelog and the project uses
semantic versioning. `0.x` releases may change internal APIs.

## [Unreleased]

### Fixed

- Command parsing preserves apostrophes in objectives, accepts escaped quotes in verification
  commands, and rejects unclosed quotes before starting a run. The opt-in real-model benchmark
  passes its full shell check through the command parser and creates sessions using the requested
  model instead of the mock provider.
- The README provides a copyable repository clone command and examples of quoted checks.
- **TUI no longer shows `[object Object]`.** The OpenCode RPC client throws plain
  `{ type, message }` objects, and `String(error)` rendered them as `[object Object]`. All
  user-facing error paths now extract the message (`src/core/errors.ts`). The TUI also retries
  `rpc.unavailable` while the server part is still registering (right after a session starts),
  refreshes its status line when a session is first rendered or selected, and running
  `/persistent <objective>` from the home screen creates and opens a session instead of
  dead-ending on "open a session first".
- **Windows path handling.** Rest file conditions, file checks and auto-discovered checks all
  rejected every path under a backslash directory (`C:\...`) because containment splits only on
  `/`. Path containment is now separator-agnostic (`src/core/paths.ts`), and the integration
  harness/benchmarks run on Windows (real `.exe` resolution instead of the `.cmd` shim,
  process-tree cleanup, platform-appropriate file-existence checks).

## [0.2.0] — 2026-12-13

Production-readiness and correctness release. No architecture rewrite; the OpenCode plugin entry
points and `/persistent` command surface are preserved.

### Fixed

- **Guarded writes are serialised.** `RunStore.replace` now performs compare-and-write as one
  critical section; lifecycle commands, lease renewal, recovery and continuation admission share
  the same per-run state lock. Concurrent pause/cancel/edit no longer lose an update.
- **Admission is fenced.** Every continuation carries a durable admission token and a monotonic
  control epoch. Pause, cancel, resume and objective edits bump the fence; a continuation that was
  queued under an old fence is retracted (or interrupted when the host cannot cancel its inbox)
  instead of running. Deterministic inbox ids make crash retries idempotent.
- **Cancellation, pause and revision win against in-flight admission.** The boundary re-reads the
  fence before and after `session.synthetic`; a command is not blocked behind a reviewer call.
- **Content-aware workspace fingerprints.** Git status plus patch text is hashed, so two edits with
  identical status and line counts are distinguishable. A metadata-only fallback is marked
  untrustworthy and forces re-verification.
- **Cached verification cannot outlive a workspace change.** `met` criteria carry the fingerprint
  they were verified against and are invalidated when it changes; reviewer verdicts are re-checked
  for content-aware fingerprints.
- **Usage and cost accounting.** `session.usage.updated` is treated as the cumulative snapshot it
  is, rather than summed as a delta (a confirmed double-count). Reviewer tokens/cost and retries are
  recorded; stateless reviewer usage is marked unknown instead of zero; child session cost is
  included in the parent total and cost budget; `session.get` cumulative usage is reconciled with
  the message list instead of added to it.
- **Every admission path is gated.** Initial execution, resume, edit, budget extension, scheduled
  wake, RPC wake and restart recovery all check ownership, budget, native Goal Mode, pending
  permissions/forms and pending input. Restart auto-resume no longer bypasses a budget.
- **Lease heartbeats** renew active runs and preserve `updatedAt`, so a long model call cannot lose
  its lease and a heartbeat cannot invalidate an in-flight guarded write.
- **Recovery** no longer aborts operation records owned by a live lease, skips completed runs, and
  applies recovered operation aborts under the durable write fence.
- A failed guarded decision no longer arms a rest timer, writes an uncommitted checkpoint or reports
  completion. `checkpoint` no longer crashes when its guarded write loses a race.
- A user message that wakes a resting run now moves it to `RUNNING` instead of leaving it parked.
- Objective edits reset stale progress, failures, verdicts and checkpoints.

### Added

- Adversarial concurrency tests using explicit barriers (no timing sleeps).
- Accounting regression tests for cumulative usage, reviewer retries and child cost.
- Admission-gate tests for budget, native goal, permissions and pending input.
- Integration scenarios: multi-iteration execution, context compaction, failed verification,
  provider failure, permission denial, and process termination with restart recovery.
- Optional real-model benchmark (`npm run bench:real`) comparing ordinary execution, native Goal
  Mode, Persistent Mode and a bounded Ralph loop under one external verification command.
- Clean-install package verification (`npm run verify:package`), built `core` and `testing` exports.
- `OPENCODE_PERSISTENT_LEASE_MS` for deployments/tests that need a shorter lease (minimum 1000 ms).

### Changed

- Version `0.2.0`; package files now include `CHANGELOG.md`; `prepack` builds `dist/`.
- Test count: 161 unit/recovery tests, 16 files; integration harness expanded from 5 to 11
  scenarios.

### Remaining limitations

See `docs/LIMITATIONS.md`. The important ones: no distributed lock across server processes (the
durable lease and guarded write are the cross-process guarantee), budgets are strict at admission
but a running request can overshoot, stateless reviewer usage is not reported by the host API, and
the benchmark's default mode still uses a mock provider.
