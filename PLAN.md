# PLAN.md

Living document. Status as of 2026-12-13.

## Milestones

| # | Milestone | Status |
|---|-----------|--------|
| 0 | Research: upstream source, plugin SDK, Codex, community repos | **done** — `docs/RESEARCH.md` |
| 1 | Project skeleton, core domain (contract, state machine, budgets, progress, checkpoints) | **done** |
| 2 | Persistence (versioned store, migrations, recovery) | **done** |
| 3 | Verification (deterministic checks + reviewer) | **done** |
| 4 | Scheduling (resting, wake conditions, dedup/backoff) | **done** |
| 5 | OpenCode adapter + plugin server part + RPC + `/persistent` command | **done** |
| 6 | Unit + recovery tests (fake adapter, controllable clock) | **done** — 161 tests in 16 files (adversarial concurrency included) |
| 7 | Integration tests against pinned real OpenCode + fake model provider | **done** — OpenCode 2.5.1 and 2.4.5, 11 scenarios |
| 8 | TUI status component | **done** (composer status line, slash command, Alt+P/S/C; unit-tested only) |
| 9 | Docs (RESEARCH/ARCHITECTURE/COMPATIBILITY/SECURITY/LIMITATIONS/DEMO/BENCHMARKS), README, examples, CI | **done** |
| 10 | Benchmarks | **done** — mechanism benchmark; optional real-model benchmark (`bench:real`) |

## Acceptance criteria

1. `/persistent <objective>` starts autonomous execution and continues without user prompts — **verified**
   (integration: completion; unit: multi-iteration).
2. Objective survives compaction — instruction entry + context-hook fallback, unit-tested.
3. steer / pause / resume / cancel / edit / budget / history / checkpoint / status / help — implemented
   and unit-tested; pause/resume/cancel verified against a real server.
4. Deterministic checks gate completion; reviewer verdicts validated, stamped and staleness-checked — implemented and tested.
5. Resting consumes zero model tokens; wake conditions time/interval/file/background/user/MCP/external;
   duplicate events do not double-execute — unit-tested; zero-call rest + file wake verified against a real server.
6. Durable state survives process termination; recovery never replays side effects — unit/recovery tested.
7. Budgets and permission boundaries enforced; denied permissions respected — unit-tested; permission
   assert path exercised in the integration harness.
8. Native Goal Mode never runs concurrently — verified against a real server (`native_goal_conflict`).
9. Test suite passes; integration demo succeeds — see `docs/DEMO.md`.
10. Documentation complete; unsupported capabilities listed — `docs/LIMITATIONS.md`.

## Resolved questions

- **Are instruction entries available in 2.4.5?** Yes: `packages/plugin/src/promise/session.ts` in
  `v2.4.5` includes `Pick<ExperimentalSessionApi, "wait" | "instructions">`. The adapter still
  degrades to the context hook if the call fails.
- **Do automations gate resting?** No. They are behind host availability, so the scheduler uses
  in-process timers/watchers/pollers and documents that the server must be running.

## Known gaps (tracked in docs/LIMITATIONS.md)

- No Desktop GUI part (experimental API).
- TUI status is a composer line, not a pinned panel with a live elapsed ticker; not integration-tested.
- Benchmark defaults to a mock model; the real-model benchmark is opt-in and unpublished.
- 2.4.5 and 2.5.1 are integration-tested; 2.6.x is allowed by the gate but untested.
- No Windows integration run.
- No distributed lock across server processes; durable lease + guarded write only.

## Decisions

- Plugin-first; no core patch or fork.
- Own continuation engine on `experimental.idle`, coordinated with native Goal Mode (never two
  controllers).
- Deterministic host, model-agnostic worker; completion needs evidence.
- Plugin KV (SQLite) for durability; leases + operation records for safe recovery.
- Apache-2.0; no code or prompt text copied from Codex or the surveyed community plugins.
