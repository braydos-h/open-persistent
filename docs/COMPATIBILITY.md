# Compatibility

Verified against real OpenCode servers and the published plugin SDK. Anything not listed as tested
is "expected to work" at best, and is called out as such.

## Matrix

| OpenCode | Status | Notes |
|---|---|---|
| **2.5.1** | **Tested** — 12-scenario integration harness (completion, multi-iteration, compaction, resting/wake, pause/resume/cancel, on/off/reset controls, native-goal conflict, failed verification, provider failure, permission denial, restart recovery, plugin disabled) plus unit suite | Release used for all current integration claims |
| **2.4.5** | **Previously tested** on the earlier 11-scenario core harness | `experimental.idle`, session APIs, storage and RPC are present; new controls/hooks should be re-run against 2.4.5 before claiming parity |
| 2.4.0 – 2.4.x | Expected to work (same API surface) | Not individually exercised |
| 2.5.x other patches | Expected to work | Only 2.5.1 was pinned in CI |
| 2.6.x | Allowed by the version gate; not yet tested | Update this matrix and the integration assertion when testing |
| 2.3.x and older | **Refused** | `experimental.idle` and instruction entries are not guaranteed; the plugin loads, logs why, and does nothing |
| 1.x (V1 plugin API) | **Not supported** (optional checklist item) | V1 plugins use `@opencode-ai/plugin` and a different module shape; this package targets the V2 API only |
| Desktop GUI (`./gui-experimental`) | **Not shipped** (conditional checklist item) | The GUI plugin API is explicitly experimental and has changed recently (`#70590`). The server part is GUI-agnostic, so a future GUI part can call the same RPC |
| TUI | **Implemented** (`./tui`) | `/persistent` + `/goal` slash alias, live status line above the composer, expandable details (`Alt+D`), settings panel (`Alt+,`), shortcuts (`Alt+P/R/S/C/V/E/D`), attention notifications, server-published updates and elapsed ticker. Retries `rpc.unavailable` until the server part finishes registering; `/persistent <objective>` from the home screen creates and opens a session. Unit-tested only |
| Remote server | Expected to work | TUI talks RPC over the connected client; the server part is location-scoped. Not integration-tested remotely |

## Host capabilities used

| Capability | Where | Fallback when unavailable |
|---|---|---|
| `session.hook("experimental.idle")` | `src/plugin/server.ts` | Cross-turn fallback subscribes to `session.execution.succeeded` and runs the same idle boundary |
| `session.hook("prompt")` | live steering / explicit cancellation | Falls back to inbox events; `/persistent steer` still works |
| `session.hook("context")` + `session.instructions.entry` | goal-outside-context and compaction restoration | `context` hook reminder after compaction |
| `session.hook("compaction")` | re-assert goal instructions during compaction | `session.compaction.ended` event also refreshes the entry |
| `session.hook("retry")` | bounded provider-failure retry policy | Host default retry behaviour remains if the hook is unavailable |
| `session.hook("model.request")` / `experimental.model.resolve` | fixed reasoning effort while active | Only applied when the model reports variant/effort support; incompatible models are rejected at start |
| `session.synthetic` | admission | Required |
| `session.inbox.cancel` (runtime feature-detected) | retracting a fenced admission | `session.interrupt` is used instead; the durable fence still blocks further admission |
| `session.generate` | same-session reviewer | Use a stateless reviewer model through `experimental.generate.text` |
| `session.interrupt` | pause/cancel | State still stops future admission; in-flight work may finish |
| `session.create` + `session.prompt` | child-session subagent delegation | `persistent_delegate` unavailable if missing |
| `ctx.worktree` | isolated worktree for conflicting file scopes | Delegation refuses conflicting scope when worktrees are disabled/unavailable |
| `ctx.model.list` + `session.get` | model compatibility and reasoning-effort detection | Unknown custom providers are allowed; clearly incompatible tools/effort are refused |
| `permission.assert` | check commands and external/monitor pollers | A denied command is recorded and never run/re-asked |
| `vcs.status` + `vcs.diff` | content-aware workspace fingerprint | Falls back to a metadata-only fingerprint; cached verdicts and criteria are then never trusted |
| `session.get` cumulative usage | accounting reconciliation | Falls back to step events and the message list |
| `rpc.register` / `rpc(definition)` | status surface, report and native goal read | Without RPC, `/persistent` still works; the TUI status line stays hidden |
| `event.subscribe` | usage, permissions, inbox, MCP, retries, native goal, cross-turn fallback | Stream reconnects with backoff; boundaries still reconcile from the session |
| `ctx.experimental.generate.text` | stateless reviewer | Falls back to same-session review when a reviewer model is configured but the API is absent |
| `ctx.storage` | durability and backup recovery | Required |
| `command.transform` | `/persistent` (+ `/goal` alias when no native goal command exists) | The RPC `command` method and TUI `/goal` alias provide the same surface |
| `tool.transform` / `tool.hook(execute.before/after)` | persistent tools, boundary protection, audit and tool intent records | Tools unavailable if missing; audits fall back to execution events |
| `agent.transform` | role metadata/instructions for existing matching agents | AgentEditor cannot create new agents; role prompts still apply to delegated child sessions |

## Version gate

`isSupportedVersion` accepts major > 2, or major 2 with minor >= 4. Unknown version strings are
refused. On an unsupported host the plugin:

1. logs one explanatory line,
2. registers no hooks, commands, RPC or timers,
3. returns a no-op cleanup.

Ordinary OpenCode sessions are unaffected by an unsupported or disabled plugin.

## `/goal` alias and native Goal Mode

OpenCode ships its own `/goal` command/plugin. Persistent Mode must never overwrite it. The TUI
registers `/goal` as a slash alias that routes raw arguments through the Persistent RPC command;
the server registers a `/goal` command alias only when `command.list()` shows no native `/goal`
command. Native Goal Mode coordination (start refusal/takeover, pause-on-conflict at start,
boundary, resume, wake and recovery) is unchanged and covered by the integration harness.

## Configuration

- Global: `~/.config/opencode/persistent.json`
- Project: `<project>/.opencode/persistent.json`
- Precedence: defaults < global < project < `OPENCODE_PERSISTENT_*` environment variables < explicit
  plugin options. Invalid JSON/fields are reported as warnings and ignored safely. Persistent Mode
  is disabled by default and activates per session.

## Plugin packaging

- `package.json` exports: `.` → `dist/server.js`, `./tui` → `dist/tui.js`, `./rpc` → `dist/rpc.js`,
  `./core` → `dist/core.js`, `./testing` → `dist/testing.js`. Type declarations resolve to `src/`.
- `dist/` is produced by `npm run build` (esbuild, no runtime dependencies); `prepack` builds before
  packing. `npm run verify:package` checks the tarball and a clean install.
- The server bundle is self-contained (node builtins only); the TUI bundle externalises
  `solid-js`, `@opencode/*` and `@opentui/*`, which the host provides.
- Local installation can use the built `dist` via a directory with `index.js` re-exporting
  `dist/server.js` (see `examples/install/` and `tests/integration/lib.mjs`).

## Model providers

Persistent Mode never talks to a provider directly. It uses the session for worker turns, and either
the session (`reviewerModel: "inherit"`) or `experimental.generate.text` (a configured reviewer
model) for review. Therefore any provider OpenCode supports works, including OpenAI, Anthropic,
Google, OpenRouter, local OpenAI-compatible servers and OpenCode's own providers.

Two provider caveats are surfaced rather than hidden:

- Cost limits are only enforced when the provider reports cost. Otherwise the budget reports
  "cost limit cannot be enforced" and relies on token/iteration/time limits.
- Token accounting is reconciled from step events and session messages; providers that report no
  usage yield `0`/unknown rather than fabricated numbers.
