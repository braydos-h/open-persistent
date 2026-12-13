# Research: Persistent Mode for OpenCode

Status: complete. All claims below were verified on 2026-12-13 against the exact commits and
releases listed. Where something could not be verified, it says so explicitly.

Environment used:

| Thing | Value |
|---|---|
| OpenCode upstream clone | `github.com/anomalyco/opencode` @ `7aceb4b1c581962b247f9696f409ca2eb7726dd8` (`dev`, 2026-12-13), root `package.json` version **2.5.1** |
| Installed CLI on this machine | `opencode v2.4.5` (`~/.opencode/bin/opencode`) |
| CLI used for integration tests | `opencode v2.5.1` release binary (`opencode-linux-x64.tar.gz`) |
| Codex clone | `github.com/openai/codex` @ `b067617d5e9c199c92c0cea85f5bad2bba3dd83c` (Apache-2.0) |
| Plugin SDK (V2) | `@opencode/plugin` 2.5.1 (older line: `@opencode-ai/plugin` 1.19.6) |

The brief referenced `anomalyco/opencode` PRs (#59437, #58508) and issues (#27167, #61676), and
source paths `packages/gui-plugins/src/goal`, `specs/goal/`, `@opencode/schema/session-goal`.
Those paths do not exist at HEAD; `specs/` now contains only `specs/v2/*`. The current native goal
implementation is at the paths below, and the brief's PR/issue numbers could not be resolved
publicly (the repository does not expose them in the shallow clone), so this report relies on the
source itself rather than on the PR descriptions.

---

## 1. OpenAI Codex: what is publicly verifiable

Sources fetched successfully:

- <https://learn.chatgpt.com/docs/long-running-work>
- <https://learn.chatgpt.com/docs/prompting>
- <https://learn.chatgpt.com/docs/reference/slash-commands>
- <https://learn.chatgpt.com/docs/use-cases/follow-goals>
- <https://learn.chatgpt.com/docs/developer-commands.md>
- <https://learn.chatgpt.com/docs/sandboxing.md>
- <https://github.com/openai/codex> @ `b067617d`

### 1.1 Two distinct mechanisms

The documentation distinguishes them explicitly:

> "The original `/goal` workflow relied on reminders between turns to resume unfinished work. In
> Persistent mode, Codex can act on feedback about one feature and continue with the rest of the
> migration in the same turn." — `docs/long-running-work`

| | Goal mode (`/goal`) | Persistent mode (`/persistent`, ∞) |
|---|---|---|
| Where it lives | Harness: `codex-rs/ext/goal/**` + SQLite | Model behaviour + developer instructions (`prompts/templates/persistent_mode.md`) |
| Continuation | A **new turn** on thread-idle | **Same turn**; the model is resampled/told to continue |
| State | `thread_goals` row (objective, status, budget, usage) | No separate goal record |
| Gate | feature flag `goals` | `ReasoningEffort::Persistent` + model support |

### 1.2 Goal mode implementation (public source)

- `codex-rs/ext/goal/src/extension.rs:186` — `on_thread_idle` calls `runtime.continue_if_idle()`.
- `codex-rs/ext/goal/src/runtime.rs:580-594` — `thread.start_goal_turn_if_idle(... { turn_trigger: "goal" })`.
- Idle is event-driven (`core/src/tasks/lifecycle.rs:58`), not a timer.
- Objective limit: `MAX_THREAD_GOAL_OBJECTIVE_CHARS = 4_000` (`protocol/src/protocol.rs:4648`).
- Model tools: `get_goal`, `create_goal`, `update_goal` with status `complete | blocked | paused`
  only (`tools/src/goal_spec.rs`); resume/budget changes are user/system-controlled.
- Persistence (`state/goals_migrations/0001_thread_goals.sql`): objective, status
  (`active|paused|blocked|usage_limited|budget_limited|complete`), optional `token_budget`,
  `tokens_used`, `time_used_seconds`, timestamps.
- Enforcement (`ext/goal/src/accounting.rs`, `state/src/runtime/goals.rs`): token budget,
  3 empty automatic turns, 3 consecutive exec-failure turns, terminal errors, usage limits.
- Waiting: an interruptible `clock.sleep` tool (`core/src/tools/handlers/sleep.rs`, max 12 h) races
  the sleep against incoming input. The model waits; the harness does not poll.
- Steering: `start_or_steer_turn` injects into the running turn; objective edits and budget notices
  use `inject_if_running` (`runtime.rs`), never silently queued.
- Pause/resume: interrupt during a goal turn pauses it; resume starts a continuation; state
  survives restarts because it is SQLite-backed.
- Context: the objective is re-supplied each continuation as untrusted context (XML-escaped,
  `<untrusted_objective>`), and user-authorised goal changes are a separate compaction-surviving
  fragment (`core/src/context/user_goal.rs`).
- Completion: the model decides via `update_goal(complete)`, under an audit prompt; the harness
  independently stops the loop on budgets/errors/no-progress. There is **no** reviewer-model gate
  for goal completion in the open-source code.

### 1.3 What is *not* publicly verifiable

- The ChatGPT desktop "Resting" state: documented ("Codex waits between checks and uses no model
  tokens") but not implemented in the public repo; the string does not appear there.
- The exact server-side orchestration of GPT-6.3 Astra persistent mode and its turn budget values.
- Internal approval-reviewer behaviour beyond the docs.

### 1.4 What we reproduce at the harness level

1. Durable goal record with status, budgets, usage, timestamps and an objective revision.
2. Idle-driven continuation that is *host-controlled*, with admission, deduplication and decline
   reasons.
3. An untrusted-objective contract and compaction survival.
4. Steering into the active run, pause/resume/cancel, restart behaviour.
5. Deterministic loop breakers and budget enforcement.
6. A true resting state that makes **zero model calls** and wakes on deterministic events.
7. Verification: unlike Codex Goal mode, completion must be supported by host-run checks or a
   structured reviewer verdict. This is a deliberate strengthening, not parity.

We copy no code or prompt text from `openai/codex`. Prompt wording in `src/context/prompts.ts` is
original and covers the same behaviours.

---

## 2. OpenCode: current source and native Goal Mode

### 2.1 Native goal plugin

- `packages/core/src/plugin/goal.ts` (501 lines, plugin id `opencode.goal`).
- Prompts: `packages/core/src/plugin/goal/{kickoff,continuation,judge,reminder}.txt`.
- State schema + RPC: `packages/schema/src/goal.ts` (`Goal.State`, `Goal.Definition` → method `get`,
  event `changed`, id `opencode.goal`).
- Tests: `packages/core/test/plugin/goal.test.ts`, `goal-watchdog.test.ts`.
- TUI: `packages/cli-rs/crates/tui/src/plugins/goal.rs`; Desktop: `packages/desktop/plugins/goal`.

Semantics (verified in source):

| Concern | Native behaviour |
|---|---|
| Continuation | `ctx.session.hook("experimental.idle")` → judge via `ctx.session.generate` → `ctx.session.synthetic` admitted **into the same execution** |
| Completion | Judge model returns `{verdict: done|continue|blocked|paused|wait, reason, next_step}`; host settles the goal |
| Limits | `MAX_ROUNDS = 50`, `MAX_STALLS = 3`, `WAIT_LIMIT = 30 min` |
| Restart | A goal armed by an earlier process is paused via a `boot` UUID on load and at the next idle |
| Storage | Plugin KV under `session:<sessionID>`, i.e. the server SQLite database |
| Compaction | Objective re-injected through the `context` hook only when not already visible; instruction position chosen to preserve the prompt-cache tail |
| Steering | A `/goal` command can pause/resume/clear/replace; the loop re-reads state after judging and refuses to overwrite a user command (id/time/status guard) |
| Background work | Idle does not judge while the session's own subagent/image/video/codemode work is pending; shells the session owns make `wait` possible |
| Permissions | None of its own; the session's permission rules apply to all tools |

### 2.2 Gaps relative to the brief

| Requirement | Native Goal Mode | Needed for Persistent Mode |
|---|---|---|
| Durable structured contract (constraints, criteria, checks, budgets, checkpoints, approvals, stop reason) | No (objective + status + counters only) | Yes |
| Deterministic verification (tests/build/typecheck/files/diff) | No | Yes |
| Reviewer model selection / structured evidence verdict | No (`generate` on the same session/model) | Yes |
| Token, cost, wall-clock and active-time budgets | Only a round cap | Yes |
| True resting with wake conditions (time, interval, file, MCP, external command) | No (only "wait" while the session's own shells run) | Yes |
| Crash recovery rules (abort in-flight ops, never replay side effects) | Pause-on-restart only | Yes |
| Parallel sessions with isolated state and leases | Goal per session; no lease concept | Yes |
| TUI status component with budget/progress | Goal pill/dialog only | Yes |
| `/persistent` command surface | `/goal` only | Yes |

Conclusion: Persistent Mode is a separate engine. It must **coordinate** with native Goal Mode, not
wrap it: two idle hooks that both admit synthetic messages would double-drive one session.

### 2.3 Plugin SDK facts (verified against 2.5.1 types and source)

- V2 plugin package: `@opencode/plugin`; package layout is one package with parts:
  `.` (server), `./tui`, `./gui-experimental`, `./rpc`.
- Server plugin shape: `export default { id, setup(ctx) }`; `setup` may return a cleanup function.
- Session APIs available in the plugin context (`packages/plugin/src/promise/session.ts`):
  `create, get, remove, switchAgent, switchModel, prompt, generate, command, compact, synthetic,
  interrupt, update, move, context, form, wait, instructions.entry`.
- Hooks: `fork, prompt, context, compaction, generate, title, experimental.model.resolve,
  model.request, http.request, http.response, experimental.ws.*, retry, experimental.idle`.
- `experimental.idle` exists in **both** 2.4.5 and 2.5.1 (`git show v2.4.5:packages/plugin/src/promise/session.ts`
  contains `readonly "experimental.idle": SessionIdle`).
- `ctx.storage` is KV-backed by the server SQLite database, namespaced per plugin id
  (`packages/core/src/plugin/host.ts`, `storage(kv, pluginID)`), so it is durable across restarts.
- RPC: `ctx.rpc.register(definition, handlers)`; `ctx.rpc(definition)` calls another plugin's RPC.
  The client does not validate output, so a permissive local schema can read `opencode.goal`.
  RPC events are published as `rpc.<id>.<event>` and are subscribable from `ctx.event.subscribe`.
- Permission action for shell commands in v2 is `"shell"` (`packages/core/src/shell/permissions.ts`);
  `ctx.permission.assert` evaluates the session's rules, prompts the user, and blocks until answered.
- Native automations (`ctx.experimental.automation.create/list/delete`) support `at|every|cron|event`
  triggers and `prompt|code|shell` actions, but are behind host availability; we do not depend on
  them for resting (in-process timers/watchers are used, which also work while the server is up).
- TUI part: `@opencode/plugin/tui`, with `ctx.ui.slot`, `ctx.keymap.layer`, `ctx.data.listen`,
  `ctx.client.rpc`.
- GUI: `./gui-experimental` is a separate, explicitly experimental API (recently reworked in
  `#70590`); it is not implemented here (see COMPATIBILITY.md).
- V1 plugins (`@opencode-ai/plugin` 1.x, bare function export or `{id, server}`) do not load on 2.x.

---

## 3. Community implementations evaluated

All repositories were cloned read-only (`git clone --depth 1`); no installation scripts were run.

| Repo | HEAD | Licence | API | Continuation | Verification | Budgets | Resting | Durability |
|---|---|---|---|---|---|---|---|---|
| `kryptobaseddev/open-goal` | `391acc2` | MIT | V2 | `session.execution.*` → pure `decide()` → synthetic admission | contract checks + read-only verifier child + owner accept | turns/wall/tokens/cost | `goal_wait` timer | `.opencode/goals/<slug>` + ledger + registry |
| `connollydavid/host-loop` | `dbce072` | **none** | V2 | none; drives native `/goal` | external `host-lifecycle` binary + operator | native rounds + 25-iteration/30-min belts | pauses native loop | none in plugin |
| `zignd/opencode-goal-plugin` | `8b70fb6` | MIT | V2 | execution events → judge → `session.prompt` | judge + `verify-cmd` + subgoals | `maxTurns` 20 | `goal_wait` backoff | `ctx.storage` |
| `bojackduy/opencode-loopd` | `841bb50` | **AGPL-3.0-or-later** | V1+V2 | child worker sessions, debounced idle | host checks + evaluator rejections | turns/tokens/cost | `await_quiescence`, schedules | `.opencode/loopd/*` |
| `danshapiro/opencode-goal-plugin` | `5e3cd81` | MIT (+Apache-2.0 prompt) | V1 | `session.idle` → prompt | model tool only | **none** | none | JSON file |
| `martsallan/goal-opencode` | `d30282f` | MIT | V1 | hidden trigger + message transform | model tool + magic token | none | none | per-worktree JSON |
| `watzon/opencode-goal` | `e1db4f8` | MIT | V1 | idle → promptAsync | model tool only | approximate token budget | none | JSON file |
| `anthropics/claude-code` | `2c55fe5` | proprietary | n/a | Stop hook / `/loop` | small-model evaluator + optional verify commands | turns/time in condition; 8-block hook cap | deferred evaluation + check-ins | session transcript |

Key lessons adopted:

1. **Every mature implementation adds deterministic backstops.** `zignd` documents why: a weak
   judge answered `continue` to twenty identical replies. We fingerprint evidence, track repeated
   failures and repeated recommendations, and escalate before pausing.
2. **Host-side checks beat model claims.** `open-goal`, `zignd`, `loopd` all run commands; the ones
   without checks (`danshapiro`, `watzon`) are the ones with measured runaway behaviour.
3. **A token-free wait primitive is essential.** Implemented here as a scheduler with timers, file
   watchers and bounded pollers, not as an LLM sleep loop.
4. **Boot/restart tokens or explicit demotion.** Native OpenCode, `martsallan` and `loopd` all
   address "looks running but nothing drives it"; we use a per-process owner id + lease + explicit
   recovery plans.
5. **One controller per session.** `host-loop` demonstrates the value of not adding a second loop;
   we coordinate with native Goal Mode instead of competing.
6. **Licence hygiene.** `bojackduy/opencode-loopd` is AGPL and `connollydavid/host-loop` has no
   licence; nothing was copied from either. This project is Apache-2.0 (the repository's existing
   licence).

Ralph-style loops (Huntley's `while :; do cat PROMPT.md | claude; done`, `snarktank/ralph` @
`6c53cb0`, MIT) were considered as a baseline only. They are unbounded, unverified and rely on
fresh context per iteration. We benchmark against a bounded variant (see `benchmarks/run.mjs`) and
adopt two ideas: a machine-readable durable work state and one concrete step per continuation.

---

## 4. Architectural conclusions

1. **Plugin-first.** Every required integration point exists in the documented V2 plugin API:
   idle hook, synthetic admission, storage, RPC, events, permissions, command registration, TUI
   slots. No core patch or fork is needed. The smallest risk is version-gating on the presence of
   `experimental.idle` and falling back gracefully when `instructions.entry` is unavailable.
2. **Same-execution continuation.** `experimental.idle` is a stop-hook: input admitted inside it
   continues the same execution, so Persistent Mode can be turn-efficient and preserve the prompt
   cache. This is the same primitive the native goal uses; there is no need to spawn new sessions.
3. **One controller.** The persistent engine owns the session's idle hook only when a persistent run
   exists. It refuses to start while a native goal is active, yields if one becomes active, and
   never touches sessions without a run. This is enforced in code and covered by tests.
4. **Deterministic host, model-agnostic worker.** The host decides admission, budgets, rest,
   verification and completion. The worker model only reasons and edits. Everything the host needs
   is observable: messages, tool outcomes, VCS status, command exit codes.
5. **Durable by construction.** The contract lives in plugin storage (SQLite) keyed by run id, with
   guarded writes, a lease, operation records and checkpoints. In-memory state is an optimisation,
   never the source of truth.
6. **Rest is a first-class state.** `RESTING` is a parked state with zero model calls. Wake
   conditions are durable and evaluated by deterministic adapters (timer, watcher, poller, event).
7. **Strictness where it matters.** Completion requires either a passing deterministic check or a
   validated reviewer verdict stamped with the objective revision and workspace fingerprint; both
   are required to agree when both exist.

See `docs/ARCHITECTURE.md` for the implementation and `docs/LIMITATIONS.md` for the honest gaps.
