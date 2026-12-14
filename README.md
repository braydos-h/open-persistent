# opencode-persistent

**Persistent Mode for OpenCode.** Give an agent an objective and let it work across many turns: the
host keeps the goal alive, verifies progress, rests without spending tokens, survives a server
restart, and stops when the work is verified. Model-agnostic, local-first, Apache-2.0.

```text
/persistent Migrate this repository from JavaScript to TypeScript. Preserve behaviour, enable
strict mode, remove unsafe `any`s, and continue until the full test suite and typecheck pass.
```

Persistent Mode is a plugin: it uses OpenCode's documented V2 plugin API, its permission system and
its existing session. It does not fork OpenCode, patch core, or require a particular provider.

## Status

| Area | Status |
|---|---|
| Core lifecycle, durable contract, guarded writes, admission fence | **Implemented and unit-tested** (161 tests, 16 files) |
| Deterministic checks, reviewer, budgets, resting/wake, recovery | **Implemented and unit-tested** |
| Real OpenCode integration | **Tested against OpenCode 2.5.1 and 2.4.5** (11 scenarios, deterministic mock provider) |
| OpenCode 2.4.x | **2.4.5 integration-tested**; other 2.4 patches share the API surface |
| OpenCode 2.6.x | Allowed by the version gate; **not yet tested** |
| TUI status line and shortcuts | **Implemented, unit-tested only**; no real-TUI integration run |
| Desktop GUI part | **Not implemented** (the GUI plugin API is experimental) |
| Real-model benchmark | **Experimental, opt-in** (`npm run bench:real`); no published real-model results |
| Distributed / multi-server execution | **Not supported**; one server process per database (lease + guarded write) |

The distinctions matter: "implemented" does not imply "verified against a real model", and the
default benchmark still uses a mock provider. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## What it does

- **Durable goal contract** — objective, revisions, constraints, criteria, checks, budgets, usage,
  checkpoints, approvals, admission token and stop reason, stored in OpenCode's plugin storage.
- **Verified completion** — deterministic checks (tests, build, typecheck, files, diffs) plus a
  structured reviewer verdict. A model cannot declare success without evidence, and a `met`
  criterion or reviewer verdict is invalidated when the workspace content changes.
- **True resting** — a `RESTING` state that makes **zero model calls** and wakes on a time, interval,
  file change, background job, user message, MCP event or an external command's output change.
- **Restart-safe** — leases, fenced admission records, operation records and recovery plans.
  Interrupted operations are aborted, never replayed; auto-resume re-checks the world first.
- **Coexists with native Goal Mode** — one controller per session, enforced at start, at every
  boundary, on resume, on wake and during recovery.
- **Responsive control** — pause/cancel/edit do not wait behind a reviewer model call, and a
  continuation queued under an old objective or control epoch is retracted.
- **TUI status line** — state, iteration, tokens, budget, criteria and the objective, with
  Alt+P / Alt+S / Alt+C. Implemented but not integration-tested (see status table).

## Install

Requires OpenCode **2.4+**. The integration suite is pinned to **2.5.1**. See
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

```bash
git clone <this repo> opencode-persistent
cd opencode-persistent
npm install
npm run build
```

### Option A: install into one project (clone)

```bash
./scripts/install-local.sh /path/to/your/project
```

It copies `dist/` into `<project>/.opencode/plugins/opencode-persistent` and prints the config entry.
No network, no sudo, no global changes. Then add the plugin to the project's `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./.opencode/plugins/opencode-persistent"]
}
```

### Option B: published package

```bash
opencode plugin add opencode-persistent
```

(When installing as a package, OpenCode resolves the `exports` map in `package.json`; `dist/` is
included in the published tarball. `npm run verify:package` checks the tarball and a clean install.)

### Uninstall

```bash
rm -rf /path/to/project/.opencode/plugins/opencode-persistent
# and remove the entry from "plugins" in opencode.json(c)
```

or `opencode plugin remove opencode-persistent` for the package form. Uninstalling leaves ordinary
sessions untouched; runs remain in the plugin's storage but nothing drives them.

Restart OpenCode. The TUI shows the status line when a run exists, and `/persistent` is available.

The plugin is inert until you start a run: it registers no timer and drives no session on its own.

## Use

| Command | What it does |
|---|---|
| `/persistent <objective>` | Start a run. Flags below. |
| `/persistent status` | State, elapsed, iterations, tokens, budget, criteria, checks, waits, stop reason |
| `/persistent pause` / `resume` / `cancel` | User control; pause/cancel interrupt in-flight work and retract a queued admission |
| `/persistent edit <objective>` | New objective revision; invalidates stale verdicts, criteria and queued admissions |
| `/persistent steer <instruction>` | Adds an instruction to the current run without changing the objective |
| `/persistent budget maxIterations=200` | Change budgets. Only the user can do this. |
| `/persistent history [n]` | Newest checkpoints |
| `/persistent checkpoint` | Write a checkpoint now (no model call) |
| `/persistent help` | Full help |

Start flags:

```text
--constraint <text>        user constraint (repeatable, authoritative)
--criterion <text>         required completion criterion (repeatable)
--check <command>          deterministic verification command (repeatable)
--no-checks                disable deterministic checks
--reviewer <provider/model>  dedicated reviewer model
--max-iterations <n>       iteration budget
--max-tokens <n>           total token budget
--max-wall <duration>      wall-clock budget (e.g. 2h)
--max-cost <usd>           cost budget (enforced from reported cost; see limitations)
--takeover                 pause a native /goal on this session first
--auto-resume              resume automatically after a server restart
--rest <kind:value>        start resting instead of working:
                           time:10m | interval:5m | file:build/status.json | user |
                           external:"gh run list"@5m | mcp:ci/check_failed
```

The user can keep typing while a run is active: a message steers the current run and is delivered to
the model; the original objective is not discarded. Pause and cancel stop admission immediately and
retract an admission that was queued under the old fence.

## How it works

At each idle boundary the host: reloads the durable contract, reconciles the real session, accounts
usage, checks budgets, checks for a native goal, pending input, approvals and background work,
collects evidence, runs permission-gated checks, asks a reviewer only if needed, detects stagnation,
persists its decision, and admits at most one continuation. Completion requires evidence that the
objective revision currently in force was met, against the current workspace content.

Admission is fenced. A continuation carries its objective revision, control epoch and lease epoch;
pause, cancel, resume and objective edits bump the fence. The host is re-read before and after the
prompt is queued, and a losing admission is retracted. Budget, native Goal Mode, permission and input
checks are shared by initial execution, resume, edit, budget extension, scheduled wake, RPC wake and
restart recovery. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Verified results

Unit/recovery suite: **161 tests in 16 files**, no network. Integration suite against real OpenCode
**2.5.1** with a deterministic mock provider (`npm run test:integration`, ~26 s):

| Scenario | Observed result |
|---|---|
| Autonomous completion, check-gated | `COMPLETED`; `test -f …` passed; reviewer cited evidence |
| Multi-iteration execution | `COMPLETED` after 2 continuations; 3 step files written |
| Context compaction mid-run | `COMPLETED`; objective survived compaction |
| Resting model calls | **0** while `RESTING`; a file creation woke the run with 1 request |
| Pause / resume / cancel | 0 calls while paused; 1 admission on resume; 0 after cancel |
| Native goal conflict | persistent run paused; second start refused |
| Failed verification | `PAUSED` (stagnation) or `FAILED`; check recorded as `fail`; **0 reviewer calls** |
| Provider failure | run stops (`PAUSED`/`FAILED`); never a silent completion |
| Permission denial | check recorded as `denied`; run never `COMPLETED`; 0 reviewer calls |
| Process kill + restart recovery | same durable run completed after a fresh server resumed it |
| Plugin disabled | ordinary session still completes and writes its file |

Mechanism benchmark (mock provider): [docs/BENCHMARKS.md](docs/BENCHMARKS.md). Real-model benchmark is
opt-in and has no published results.

## Development

```bash
npm install
npm run typecheck          # strict TypeScript
npm run test               # unit + recovery (no network)
npm run test:integration   # real OpenCode + deterministic mock provider
npm run test:e2e           # the integration harness on its own
npm run verify:package     # npm pack + clean install + import every export
npm run bench              # mechanism benchmark (mock model)
REAL_MODEL=provider/model npm run bench:real   # optional paid/local model benchmark
```

`npm run test:integration` needs an OpenCode 2.5.x binary:

```bash
OPENCODE_BIN=/path/to/opencode npm run test:integration
```

For a shorter lease in development (the integration harness uses 3 s):

```bash
OPENCODE_PERSISTENT_LEASE_MS=3000
```

The integration harness starts a real server, installs the built plugin in a temporary project, and
uses an OpenAI-compatible mock provider (`tests/fixtures/mock-provider.mjs`). No paid API calls.
Scenarios: completion, multi-iteration, compaction, resting/wake, pause/resume/cancel, native-goal
conflict, failed verification, provider failure, permission denial, restart recovery, and the plugin
disabled.

## Documentation

- [docs/RESEARCH.md](docs/RESEARCH.md) — sources, commits, Codex and OpenCode findings, community comparison
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — lifecycle, concurrency, persistence, verification, resting, recovery
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — matrix, capability fallbacks, packaging
- [docs/SECURITY.md](docs/SECURITY.md) — guarantees, threat model, non-guarantees
- [docs/LIMITATIONS.md](docs/LIMITATIONS.md) — what it does not do
- [docs/REVIEW.md](docs/REVIEW.md) — 2026-12-13 production-readiness review: confirmed bugs, fixes and test evidence
- [docs/DEMO.md](docs/DEMO.md) — reproducible demonstration and observed results
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — benchmark method, numbers and caveats

## Licence

Apache-2.0. See [LICENSE](LICENSE). No code or prompt text was copied from `openai/codex`
(Apache-2.0) or from the community plugins surveyed in RESEARCH.md.
