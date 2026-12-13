# Demonstration workflow

This is the reproducible end-to-end demonstration used to validate the implementation. It needs no
paid model API: a deterministic OpenAI-compatible mock provider stands in for the worker and the
reviewer.

## Prerequisites

- Node 20+
- A real OpenCode **2.5.x** binary. The verified run used the official `v2.5.1` Linux x64 release:

  ```bash
  curl -fsSL -o opencode.tar.gz \
    https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64.tar.gz
  tar xzf opencode.tar.gz -C /tmp/opencode
  /tmp/opencode/opencode --version   # opencode v2.5.1
  ```

- `npm install && npm run build` in this repository.

## One command

```bash
OPENCODE_BIN=/tmp/opencode/opencode npm run test:e2e
```

What the harness does:

1. Starts the mock provider on a random loopback port.
2. Creates a temporary project with `opencode.json` (mock provider, permissive permissions for the
   test), a git-less workspace, and the built plugin installed under
   `.opencode/plugins/opencode-persistent`.
3. Starts `opencode serve` with a known password.
4. Drives everything through the public HTTP API and the plugin RPC.

## Scenarios and observed results (OpenCode 2.5.1, 2026-12-13)

```json
{
  "completion": {
    "state": "COMPLETED",
    "iteration": 0,
    "stop": "completed",
    "checks": ["check1: pass (exit 0)"],
    "modelCalls": 2,
    "reviewerCalls": 1
  },
  "resting": {
    "stateWhileResting": "RESTING",
    "modelCallsWhileResting": 0,
    "stateAfterWake": "RUNNING",
    "modelCallsAfterWake": 1
  },
  "control": {
    "paused": "PAUSED",
    "callsWhilePaused": 0,
    "cancelled": "CANCELLED",
    "stop": "cancelled",
    "callsAfterCancel": 0
  },
  "nativeGoal": {
    "paused": "PAUSED",
    "stop": "native_goal_conflict",
    "refusedSecondStart": true
  },
  "withoutPlugin": {
    "messages": 4,
    "wroteFile": true
  },
  "pluginLoaded": true
}
```

Interpretation:

- **Completion**: the worker created the file, the host ran `test -f COMPLETED.txt` through the
  permission system, it passed, the reviewer returned a structured verdict with evidence, and the
  run completed. No user follow-up was needed after the first command.
- **Resting**: the run started in `RESTING`, made **zero** model requests for two seconds, then a
  file creation woke it and exactly one new request was made.
- **Control**: pausing produced no requests while paused; resuming admitted one; cancelling froze
  the run (no requests afterwards).
- **Native goal**: starting a native `/goal` on the same session paused the persistent run with
  `native_goal_conflict`, and a second start was refused. One controller per session holds.
- **Without the plugin**: an ordinary session on a project without the plugin still completed its
  turn and wrote its file.

## Unit / recovery suite

```bash
npm test
```

```text
Test Files  13 passed (13)
     Tests  136 passed (136)
```

## Integration suite

```bash
OPENCODE_BIN=/tmp/opencode/opencode npm run test:integration
```

```text
✓ tests/integration/persistent.integration.test.ts (1 test) 11.2s
```

The integration test refuses to run against a version outside the pinned 2.5.x/2.6.x range, so an
accidental host upgrade fails loudly instead of silently claiming compatibility.

## Benchmark

```bash
OPENCODE_BIN=/tmp/opencode/opencode npm run bench
```

Observed mechanism metrics on the mock provider (one run, not a performance claim):

| strategy | model requests | wall time (ms) | user prompts | verified |
|---|---|---|---|---|
| ordinary | 2 | 1667 | 1 | no |
| native goal | 3 | 299 | 1 | no |
| persistent | 3 | 336 | 1 | yes |
| bounded Ralph loop | 2 | 69 | 1 | no |

Persistent Mode spent one extra request (the reviewer) and is the only strategy whose completion
was established by the host. Wall times reflect the mock's fixed answers, not model latency. See
`docs/BENCHMARKS.md` for methodology and caveats.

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
