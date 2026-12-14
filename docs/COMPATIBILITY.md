# Compatibility

Verified against real OpenCode servers and the published plugin SDK. Anything not listed as tested
is "expected to work" at best, and is called out as such.

## Matrix

| OpenCode | Status | Notes |
|---|---|---|
| **2.5.1** | **Tested** — full integration harness (completion, multi-iteration, compaction, resting/wake, pause/resume/cancel, native-goal conflict, failed verification, provider failure, permission denial, restart recovery) plus unit suite | Release used for all integration claims |
| **2.4.5** | **Tested** — the same 11-scenario integration harness passes against the installed 2.4.5 CLI | `experimental.idle`, session APIs, storage and RPC are present; no inbox cancellation API |
| 2.4.0 – 2.4.x | Expected to work (same API surface) | Not individually exercised |
| 2.5.x other patches | Expected to work | Only 2.5.1 was pinned in CI |
| 2.6.x | Allowed by the version gate; not yet tested | Update this matrix and the integration assertion when testing |
| 2.3.x and older | **Refused** | `experimental.idle` and instruction entries are not guaranteed; the plugin loads, logs why, and does nothing |
| 1.x (V1 plugin API) | **Not supported** | V1 plugins use `@opencode-ai/plugin` and a different module shape; this package targets the V2 API only |
| Desktop GUI (`./gui-experimental`) | **Not implemented** | The GUI plugin API is explicitly experimental and has changed recently (`#70590`). The server part is GUI-agnostic, so a future GUI part can call the same RPC |
| TUI | **Implemented** (`./tui`) | Slash command, live status line above the composer, Alt+P/S/C, server-published updates. Retries `rpc.unavailable` until the server part finishes registering, and `/persistent <objective>` from the home screen creates and opens a session. Requires a TUI that loads V2 plugin TUI parts |
| Remote server | Expected to work | TUI talks RPC over the connected client; the server part is location-scoped. Not integration-tested remotely |

## Host capabilities used

| Capability | Where | Fallback when unavailable |
|---|---|---|
| `session.hook("experimental.idle")` | `src/plugin/server.ts` | **Required.** Without it the plugin logs and registers nothing (no half-working loop) |
| `session.synthetic` | admission | Required |
| `session.inbox.cancel` (runtime feature-detected) | retracting a fenced admission | `session.interrupt` is used instead; the durable fence still blocks further admission |
| `session.generate` | same-session reviewer | Use a stateless reviewer model through `experimental.generate.text` |
| `session.instructions.entry` | goal-outside-context | `context` hook reminder after compaction |
| `session.interrupt` | pause/cancel | State still stops future admission; in-flight work may finish |
| `permission.assert` | check commands | A check whose permission cannot be asserted is a `denied` check, never run anyway |
| `vcs.status` + `vcs.diff` | content-aware workspace fingerprint | Falls back to a metadata-only fingerprint; cached verdicts and criteria are then never trusted |
| `session.get` cumulative usage | accounting reconciliation | Falls back to step events and the message list |
| `rpc.register` / `rpc(definition)` | status surface and native goal read | Without RPC, `/persistent` still works; the TUI status line stays hidden |
| `event.subscribe` | usage, permissions, inbox, MCP, native goal | Missing events degrade accounting and wake conditions; boundaries still reconcile from the session |
| `ctx.experimental.generate.text` | stateless reviewer | Falls back to same-session review when a reviewer model is configured but the API is absent |
| `ctx.storage` | durability | Required |
| `command.transform` | `/persistent` | The RPC `command` method provides the same surface |

## Version gate

`isSupportedVersion` accepts major > 2, or major 2 with minor >= 4. Unknown version strings are
refused. On an unsupported host the plugin:

1. logs one explanatory line,
2. registers no hooks, commands, RPC or timers,
3. returns a no-op cleanup.

Ordinary OpenCode sessions are unaffected by an unsupported or disabled plugin.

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
