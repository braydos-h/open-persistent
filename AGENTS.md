# AGENTS.md — working in this repository

Read `PLAN.md` for current status and `docs/ARCHITECTURE.md` before changing the engine.

## Layout

- `src/core/` — domain, state machine, ports, controller, continuation engine. **No OpenCode imports.**
- `src/adapters/opencode/` — the only place that imports `@opencode/plugin` types or touches the host.
- `src/persistence/`, `src/verification/`, `src/scheduling/`, `src/context/`, `src/budgets/`,
  `src/progress/` — host-independent modules.
- `src/plugin/` — server part, `/persistent` parser, RPC contract.
- `src/tui.tsx` — TUI part (Solid JSX; OpenTUI types are declared locally in `src/types`).
- `src/testing/` — deterministic fakes and the test harness.
- `tests/unit`, `tests/recovery` — no network. `tests/integration` — real OpenCode + mock provider.

## Rules

1. Never import OpenCode into `src/core/*`. Add a port instead.
2. Every state change goes through `state-machine.ts`. Do not assign `state` directly.
3. Every durable write that races is a guarded write (`RunStore.replace`). Do not add unguarded writes
   to a live contract.
4. Persistent Mode must never approve a permission, widen a permission rule, or run a command without
   `host.assertPermission`.
5. Do not add a second continuation engine or drive a session the native goal owns.
6. Recovery must never replay a side-effectful operation. Abort `intent` records; admit a fresh
   "re-check state" continuation instead.
7. Tests must not be weakened to pass. If behaviour is wrong, fix the behaviour.
8. Keep the contract small: bounded history, bounded checkpoints, no transcripts or chain-of-thought.
9. When adding a wait kind or a state, update `types.ts`, `state-machine.ts`, documentation and tests
   together.
10. Build before integration tests: the harness copies `dist/`, not `src/`.

## Commands

```bash
npm run typecheck
npm run test
npm run build
OPENCODE_BIN=/path/to/2.5.x/opencode npm run test:integration
npm run bench
```
