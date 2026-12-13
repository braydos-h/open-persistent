# opencode-persistent

**Persistent Mode for OpenCode.** Give an agent an objective and let it work for minutes, hours or
days: the host keeps the goal alive, verifies progress, rests without spending tokens, survives
restarts and stops when the work is actually done. Model-agnostic, local-first, Apache-2.0.

```text
/persistent Migrate this repository from JavaScript to TypeScript. Preserve behaviour, enable
strict mode, remove unsafe `any`s, and continue until the full test suite and typecheck pass.
```

Persistent Mode is a plugin: it uses OpenCode's documented V2 plugin API, its permission system and
its existing session. It does not fork OpenCode, patch core, or require a particular provider.

- **Durable goal contract** — objective, revisions, constraints, criteria, checks, budgets, usage,
  checkpoints, approvals, verdicts and stop reason, stored in OpenCode's own plugin storage.
- **Verified completion** — deterministic checks (tests, build, typecheck, files, diffs) plus a
  structured reviewer verdict. A model cannot declare success without evidence.
- **True resting** — a `RESTING` state that makes **zero model calls** and wakes on a time, interval,
  file change, background job, user message, MCP event or an external command's output change.
- **Restart-safe** — leases, operation records and recovery plans. In-flight work is aborted, never
  replayed.
- **Coexists with native Goal Mode** — one controller per session, enforced and tested.
- **Live TUI status** — state, iteration, tokens, budget, criteria and the objective, with
  Alt+P / Alt+S / Alt+C.

## Install

Requires OpenCode **2.4+** (tested end to end on **2.5.1**). See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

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
included in the published tarball.)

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
| `/persistent pause` / `resume` / `cancel` | User control; pause/cancel interrupt in-flight work |
| `/persistent edit <objective>` | New objective revision; invalidates stale verdicts and re-opens the run |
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
--max-cost <usd>           cost budget (only enforced when the provider reports cost)
--takeover                 pause a native /goal on this session first
--auto-resume              resume automatically after a server restart
--rest <kind:value>        start resting instead of working:
                           time:10m | interval:5m | file:build/status.json | user |
                           external:"gh run list"@5m | mcp:ci/check_failed
```

The user can keep typing while a run is active: a message steers the current run and is delivered to
the model; the original objective is not discarded. Pause and cancel stop admission immediately.

## How it works

At each idle boundary the host: reloads the durable contract, reconciles the real session, accounts
usage, checks budgets, checks for a native goal, pending input, approvals and background work,
collects evidence, runs permission-gated checks, asks a reviewer only if needed, detects stagnation,
persists its decision, and admits at most one continuation. Completion requires evidence that the
objective revision currently in force was met. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Native Goal Mode is respected: starting Persistent Mode while `/goal` is active is refused unless
`--takeover` is passed, and if a native goal appears later the persistent run pauses with
`native_goal_conflict`.

## Verified results

Against real OpenCode **2.5.1** with a deterministic mock provider (`npm run test:e2e`):

| Check | Result |
|---|---|
| Multi-step objective completed, check-gated | `COMPLETED`, `test -f …` passed, reviewer cited evidence |
| Resting model calls | **0** while `RESTING`; a file creation woke the run with 1 request |
| Pause / resume / cancel | 0 calls while paused; 1 admission on resume; 0 after cancel |
| Native goal conflict | persistent run paused, second start refused |
| Plugin disabled | ordinary session still completes and writes its file |
| Unit + recovery suite | **136 tests, 13 files, all passing** |
| Integration suite | 1 test, 5 scenarios, passing in ~11 s |

Full transcript and commands: [docs/DEMO.md](docs/DEMO.md). Mechanism benchmark and caveats:
[docs/BENCHMARKS.md](docs/BENCHMARKS.md).

## Browser/Desktop?

No GUI part yet; the server part and RPC are GUI-ready. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Development

```bash
npm install
npm run typecheck          # strict TypeScript
npm run test               # unit + recovery (no network)
npm run test:integration   # real OpenCode + deterministic mock provider
npm run test:e2e           # the integration harness on its own
npm run bench              # mechanism benchmark (mock model)
```

`npm run test:integration` needs an OpenCode 2.5.x binary:

```bash
OPENCODE_BIN=/path/to/opencode npm run test:integration
```

The integration harness starts a real server, installs the built plugin in a temporary project, and
uses an OpenAI-compatible mock provider (`tests/fixtures/mock-provider.mjs`). No paid API calls.
Scenarios: autonomous completion with a passing check, resting with zero model calls followed by a
file wake, pause/resume/cancel, and native-goal conflict.

## Documentation

- [docs/RESEARCH.md](docs/RESEARCH.md) — sources, commits, Codex and OpenCode findings, community comparison
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — lifecycle, persistence, verification, resting, recovery
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — matrix, capability fallbacks, packaging
- [docs/SECURITY.md](docs/SECURITY.md) — guarantees, threat model, non-guarantees
- [docs/LIMITATIONS.md](docs/LIMITATIONS.md) — what it does not do
- [docs/DEMO.md](docs/DEMO.md) — reproducible demonstration and observed results
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — benchmark method, numbers and caveats

## Licence

Apache-2.0. See [LICENSE](LICENSE). No code or prompt text was copied from `openai/codex`
(Apache-2.0) or from the community plugins surveyed in RESEARCH.md.
