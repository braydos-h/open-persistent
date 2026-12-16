# opencode-persistent

**Persistent Mode for OpenCode.** Give an agent an objective and let it work across many turns: the
host keeps the goal alive, verifies progress, rests without spending tokens, survives a server
restart, and stops when the work is verified. Model-agnostic, local-first, Apache-2.0.

[**▶ Watch the 15-second demo**](docs/demo-short.mp4) · [Long demo (58 s)](docs/demo.mp4)

```text
/persistent Migrate this repository from JavaScript to TypeScript. Preserve behaviour, enable
strict mode, remove unsafe `any`s, and continue until the full test suite and typecheck pass.
```

Persistent Mode is a plugin: it uses OpenCode's documented V2 plugin API, its permission system and
its existing session. It does not fork OpenCode, patch core, or require a particular provider.

## Status

| Area | Status |
|---|---|
| Core lifecycle, durable contract, guarded writes, admission fence | **Implemented and unit-tested** (227 tests, 22 files) |
| Goal planning/task graph, steering, continuous improvement, checks, reviewer, budgets, retries/circuit breaker, resting/wake, recovery, telemetry, subagents/worktrees, config, security | **Implemented and unit-tested** |
| Real OpenCode integration | **Tested against OpenCode 2.5.1** (12 scenarios, deterministic mock provider); 2.4.5 was exercised by an earlier core harness run |
| OpenCode 2.4.x | Peer-compatible; version gate accepts 2.4+; re-run the integration harness before claiming new-feature coverage on 2.4.x |
| OpenCode 2.6.x | Allowed by the version gate; **not yet tested** |
| TUI status line, details, settings and shortcuts | **Implemented, unit-tested only**; no real-TUI integration run |
| Desktop GUI part | **Not shipped** (conditional checklist item; the GUI plugin API is experimental) |
| Real-model benchmark | **Experimental, opt-in** (`npm run bench:real`); no published real-model results |
| Distributed / multi-server execution | **Not supported**; one server process per database (lease + guarded write) |

The item-by-item audit against the requested Persistent Mode checklist is in
[docs/CHECKLIST.md](docs/CHECKLIST.md).

The distinctions matter: "implemented" does not imply "verified against a real model", and the
default benchmark still uses a mock provider. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## What it does

- **Durable goal contract** — canonical state machine (`DISABLED`, `INITIALIZING`, `PLANNING`,
  `EXECUTING`, `VERIFYING`, `REVIEWING`, `REFINING`, `RESTING`, `RETRYING`, `WAITING_FOR_USER`,
  `WAITING_FOR_APPROVAL`, `BLOCKED`, `PAUSED`, `RECOVERING`, `COMPLETED`, `FAILED`, `CANCELLED`),
  objective revisions, expected outcome/secondary objectives, constraints, assumptions, decisions,
  failed approaches, criteria, verification evidence, task dependency graph, plan versions,
  budgets, usage, subagents, checkpoints, approvals, admission token and stop reasons.
- **Goal planning and steering** — automatic decomposition into dependency-ordered tasks, dynamic
  replanning on reviewer feedback/revisions, live priority/queued instructions and new constraints.
- **Verified completion** — deterministic checks (tests, integration/regression tests, build,
  typecheck, linting, files, diffs, placeholders) plus a structured reviewer verdict with optional
  improvements/quality score. Completion is rejected if checks fail, criteria are unmet, unfinished
  markers remain, or the reviewer gives no evidence.
- **Continuous improvement** — reviewer-driven `REFINING` rounds with score tracking, repeated
  review detection and diminishing-returns stop; unsuccessful refinements are remembered as failed
  approaches.
- **True resting** — `RESTING` makes **zero model calls** and wakes on time, interval, file change,
  git change, background job, user message, MCP event, GitHub issue/PR activity, CI/CD status,
  background process or external command output change, with filters, dedup, rate limits, backoff
  and maximum rest duration.
- **Resilient** — bounded transient-failure retries with exponential backoff, circuit breaker,
  restart-safe leases/fenced admission/operation intents (including tool calls), event-stream
  reconnect and recovery that never replays side effects.
- **Coordinated subagents** — durable parent/child records, concurrency/depth/dependency limits,
  file-conflict detection with optional worktree isolation, result aggregation and child cleanup.
- **Configurable and secure** — global/project JSON config, fixed reasoning effort where supported,
  model compatibility checks, protected policy paths, permission-gated commands, secret redaction,
  structured/rotating logs and exportable reports.
- **Coexists with native Goal Mode** — one controller per session, enforced at start, at every
  boundary, on resume, on wake and during recovery. The server does not overwrite OpenCode's native
  `/goal` command when present; the TUI `/goal` alias routes to Persistent Mode.
- **Responsive control** — pause/cancel/edit/on/off do not wait behind a reviewer model call, and a
  continuation queued under an old objective or control epoch is retracted.
- **TUI status line** — infinity/resting indicator, state, objective, phase/subtask, tasks, agents,
  iterations, elapsed, tokens, cost, criteria, checks, next wake, blockers/notifications, pause/
  resume/stop/details/edit/verify/settings shortcuts. Implemented and unit-tested, not
  integration-tested in a real TUI (see status table).

## Install

Requires OpenCode **2.4+**. The integration suite is pinned to **2.5.1**. See
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

```bash
git clone https://github.com/braydos-h/open-persistent.git opencode-persistent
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
| `/persistent <objective>` / `/goal <objective>` | Start a run. `/goal` is the TUI alias (and a server alias when no native goal command exists). Flags below. |
| `/persistent on` / `off` | Enable/disable Persistent Mode for this session without restarting OpenCode |
| `/persistent status` | Objective, state/phase, subtask, tasks, agents, elapsed, tokens/cost, criteria, verification, waits, next wake, blockers, notifications, stop reason |
| `/persistent pause` / `resume` / `stop` (`cancel`) | User control; pause/cancel interrupt in-flight work, cancel children and retract a queued admission |
| `/persistent restart` | Restart execution of the same objective from the plan |
| `/persistent edit <objective>` | New objective revision; invalidates stale verdicts/criteria, replans and flags affected work for revalidation |
| `/persistent steer <instruction>` | Add an instruction (supports `--priority`, `--queue`, `constraint: ...`) without changing the objective |
| `/persistent priority <text>` / `queue <text>` | Immediate priority or queued instruction; priority instructions update the active plan |
| `/persistent plan` | Show the task dependency graph and active subtask |
| `/persistent pending` / `completed` / `blockers` | Inspect task lists and blockers |
| `/persistent verify` | Run deterministic verification immediately; failures return to remediation |
| `/persistent budget [key=value ...]` | Inspect resource usage, or change budgets (user-authorised; supports `unlimited`) |
| `/persistent history [n]` | Newest checkpoints plus recent execution history |
| `/persistent logs [n]` / `export` | Structured logs or a full Markdown execution report |
| `/persistent checkpoint` | Write a checkpoint now (no model call) |
| `/persistent clear` / `reset` | Clear the active objective / delete saved execution state for the session |
| `/persistent notifications [ack]` | Show or acknowledge notifications |
| `/persistent settings` | Show persistent-mode settings and config sources |
| `/persistent help` | Full help |

Start flags:

```text
--expected-outcome <text>  define the expected outcome
--secondary <text>         secondary objective (repeatable)
--constraint <text>        user constraint (repeatable, authoritative)
--criterion <text>         required completion criterion (repeatable)
--assume <text>            record an assumption (repeatable)
--task <title>             add an explicit initial task (repeatable)
--check <command>          deterministic verification command (repeatable)
--no-checks                disable deterministic checks
--reviewer <provider/model>  dedicated reviewer model
--model <provider/model>   request a specific model
--agent <name>             request an agent
--reasoning <effort>       fixed reasoning effort while active (low|medium|high|...)
--max-iterations <n>       iteration budget (or "unlimited")
--max-tokens <n>           total token budget ("unlimited" or 0 disables)
--max-wall <duration>      wall-clock budget (e.g. 2h)
--max-cost <usd>           cost budget (enforced from reported cost; see limitations)
--max-failures <n>         maximum consecutive failures
--max-retries <n>          bounded retries for transient provider failures
--max-tool-duration <dur>  maximum single check/tool duration
--stop-at <duration|date>  stop at time
--stop-iterations <n>      stop after n iterations
--stop-file <path>         stop when a file exists
--stop-when <command>      stop when a command succeeds
--stop <condition>         generic stopping condition
--takeover                 pause a native /goal on this session first
--auto-resume              resume automatically after a server restart
--rest <kind:value>        start resting instead of working:
                           time:10m | interval:5m | file:build/status.json | user |
                           git[:path] | external:"gh run list"@5m | mcp:ci/check_failed |
                           github-issue:owner/repo#12@5m | github-pr:owner/repo#12@5m |
                           ci:owner/repo@5m | process:name@5m
```

Use single or double quotes around option values containing spaces. For a shell check containing
double quotes, wrap the check in single quotes or escape the inner double quotes as `\"`
inside a double-quoted value. Inside double quotes, `\\` represents a literal backslash.

```text
/persistent Fix the user's profile --check "npm test" --max-iterations 3
/persistent Create READY.txt --check 'test "$(cat READY.txt)" = done' --max-iterations 12
```

Project configuration lives in `.opencode/persistent.json`, global configuration in
`~/.config/opencode/persistent.json`, with environment overrides (`OPENCODE_PERSISTENT_*`).
Persistent Mode is disabled by default and activates per session on `/persistent`.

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

Unit/recovery suite: **227 tests in 22 files**, no network. Integration suite against real OpenCode
**2.5.1** with a deterministic mock provider (`npm run test:integration`, ~28 s):

| Scenario | Observed result |
|---|---|
| Autonomous completion, check-gated | `COMPLETED`; `test -f …` passed; reviewer cited evidence |
| Multi-iteration execution | `COMPLETED` after 2 continuations; 3 step files written |
| Context compaction mid-run | `COMPLETED`; objective survived compaction |
| Resting model calls | **0** while `RESTING`; a file creation woke the run with 1 request |
| Pause / resume / cancel | 0 calls while paused; 1 admission on resume; 0 after cancel |
| On / off / reset controls | `DISABLED` after `/persistent off`; new start refused; `/persistent on` resumed; `/persistent reset` cleared state |
| Native goal conflict | persistent run paused; second start refused |
| Failed verification | `PAUSED` (stagnation); check recorded as `fail`; **0 reviewer calls** |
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
- [docs/CHECKLIST.md](docs/CHECKLIST.md) — item-by-item audit against the requested Persistent Mode checklist
- [docs/REVIEW.md](docs/REVIEW.md) — 2026-12-13 production-readiness review: confirmed bugs, fixes and test evidence
- [docs/DEMO.md](docs/DEMO.md) — reproducible demonstration, observed results and demo videos ([long](docs/demo.mp4), [15 s short](docs/demo-short.mp4))
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — benchmark method, numbers and caveats

## Licence

Apache-2.0. See [LICENSE](LICENSE). No code or prompt text was copied from `openai/codex`
(Apache-2.0) or from the community plugins surveyed in RESEARCH.md.
