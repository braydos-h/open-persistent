# Demonstration workflow

This is the reproducible end-to-end demonstration used to validate the implementation. It needs no
paid model API: a deterministic OpenAI-compatible mock provider stands in for the worker and the
reviewer.

## Demo videos

- [**Long demo**](demo.mp4) (58 s, 1920×1080) — recorded against real OpenCode 2.5.1 with the
  deterministic mock provider: autonomous completion with check-gated verification and a reviewer
  verdict, followed by a resting run that spends zero tokens until a file wakes it.
- [**15-second short**](demo-short.mp4) (15 s, 1920×1080) — condensed cut covering the same two
  beats: one command with host-verified completion, then a zero-token resting run woken by a file.
  Silent, suitable for sharing.

## Prerequisites

- Node 20+
- A real OpenCode **2.5.x** binary. The verified run used the official `v2.5.1` Linux x64 release.
  The npm CLI package also works:

  ```bash
  mkdir -p /tmp/opencode-2.5.1 && cd /tmp/opencode-2.5.1
  npm install @opencode/cli@2.5.1
  ./node_modules/@opencode/cli-linux-x64/bin/opencode --version   # opencode v2.5.1
  ```

- `npm install && npm run build` in this repository.

## One command

```bash
OPENCODE_BIN=/tmp/opencode-2.5.1/node_modules/@opencode/cli-linux-x64/bin/opencode npm run test:e2e
```

What the harness does:

1. Starts the mock provider on a random loopback port.
2. Creates a temporary project with `opencode.json` (mock provider, permissive permissions for the
   test), a workspace without VCS metadata, and the built plugin installed under
   `.opencode/plugins/opencode-persistent`.
3. Starts `opencode serve` with a known password and a 3 s lease for the restart scenario.
4. Drives everything through the public HTTP API and the plugin RPC.

## Scenarios and observed results (OpenCode 2.5.1, 2026-12-13)

| Scenario | Observed result |
|---|---|
| Autonomous completion, check-gated | `COMPLETED`; `check1: pass (exit 0)`; reviewerCalls 1 |
| Multi-iteration execution | `COMPLETED` after 2 continuations; `STEP3.txt` present |
| Context compaction mid-run | `COMPLETED`; objective survived compaction |
| Resting | `RESTING` with **0** model calls; file wake → `EXECUTING` with 1 request |
| Pause / resume / cancel | `PAUSED` with 0 calls; resume admits 1; `CANCELLED` with 0 after |
| On / off / reset controls | `DISABLED` after `/persistent off`; new start refused; `/persistent on` resumed; `/persistent reset` cleared state |
| Native goal conflict | persistent run `PAUSED` (`native_goal_conflict`); second start refused |
| Failed verification | `PAUSED` (stagnation) or `FAILED`; check `fail`; **0 reviewer calls** |
| Provider failure | run stops (`PAUSED`/`FAILED`); never `COMPLETED` |
| Permission denial | check `denied`; run never `COMPLETED`; 0 reviewer calls |
| Process kill + restart | same durable run `COMPLETED` after a fresh server resumed it |
| Plugin disabled | ordinary session completes and writes its file |

Interpretation:

- **Completion**: the worker created the file, the host ran the check through the permission system,
  it passed, the reviewer returned a structured verdict with evidence, and the run completed. No user
  follow-up was needed after the first command.
- **Multi-iteration**: the mock writes one step file per turn and stops, so the boundary has to
  continue twice before the required `STEP3.txt` exists.
- **Resting**: the run started in `RESTING`, made no model requests, then a file creation woke it and
  exactly one new request was made.
- **Control**: pausing produced no requests while paused; resuming admitted one; cancelling froze
  the run (no requests afterwards).
- **Native goal**: starting a native `/goal` on the same session paused the persistent run with
  `native_goal_conflict`, and a second start was refused. One controller per session holds.
- **Recovery**: the server was killed mid-run, the lease expired, a new server adopted the same run,
  and auto-resume admitted a fresh "re-check the state" continuation. The write was not replayed.
- **Without the plugin**: an ordinary session on a project without the plugin still completed its
  turn and wrote its file.

## Unit / recovery suite

```bash
npm test
```

```text
Test Files  22 passed (22)
     Tests  227 passed (227)
```

## Integration suite

```bash
OPENCODE_BIN=/tmp/opencode-2.5.1/.../opencode npm run test:integration
```

```text
✓ tests/integration/persistent.integration.test.ts (1 test) ~28 s
```

The integration test refuses to run against a version outside the pinned 2.5.x/2.6.x range, so an
accidental host upgrade fails loudly instead of silently claiming compatibility. The harness also
runs with a plugin-disabled project and a shell-permission-denied project.

## Benchmark

```bash
OPENCODE_BIN=/path/to/opencode npm run bench
```

Observed mechanism metrics on the mock provider (one run, not a performance claim):

| strategy | model requests | wall time (ms) | user prompts | verified |
|---|---|---|---|---|
| ordinary | 2 | 1769 | 1 | no |
| native goal | 3 | 337 | 1 | no |
| persistent | 3 | 372 | 1 | yes |
| bounded Ralph loop | 2 | 123 | 1 | no |

Persistent Mode spent one extra request (the reviewer) and is the only strategy whose completion
was established by the host. Wall times reflect the mock's fixed answers, not model latency. See
`docs/BENCHMARKS.md` for methodology and caveats.

The optional real-model benchmark is not run here and has no published results:

```bash
REAL_MODEL=provider/model OPENCODE_BIN=/path/to/opencode npm run bench:real
```

## Manual demonstration in a real session

With a real provider configured:

```text
/persistent Add a `--json` flag to the CLI, update the docs and tests, and continue until
`npm test` and `npm run typecheck` pass.

--check "npm test"
--check "npm run typecheck"
--criterion "the flag is documented in README.md"
--max-iterations 40
--max-wall 2h
```

Then watch `/persistent status` (or the TUI status line) and try `/persistent steer`, `pause`,
`resume`, `history`, `checkpoint`, `cancel`. To exercise resting:

```text
/persistent Watch CI for this branch and fix failures until it is green.
--rest "external:gh pr checks --json state --jq '.[] | .state'@2m"
```
