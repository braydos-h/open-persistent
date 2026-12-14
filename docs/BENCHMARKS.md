# Benchmarks

## What is measured

`benchmarks/run.mjs` runs the same objective through four strategies on the same machine, the same
real OpenCode 2.5.1 server and the same deterministic mock provider:

1. **ordinary** — one user prompt, the agent works until the session goes idle.
2. **native goal** — `/goal <objective>`, the built-in goal plugin's reviewer decides completion.
3. **persistent** — `/persistent <objective> --check "test -f BENCH.txt"`.
4. **bounded Ralph loop** — up to four `session.prompt("Continue…")` calls, stopping when the file
   exists.

Recorded per strategy: model requests (provider hits), wall-clock time, user prompts, whether the
system established completion (verified), and continuation count.

## What is *not* measured

- **Model quality, token cost or real latency.** The mock provider returns fixed answers and
  synthetic usage, so token figures and wall times are harness overhead, not production behaviour.
- **Task difficulty.** Every strategy completes this trivially small objective; the benchmark
  illustrates the mechanism (verification, rest, continuation), not a capability difference.

No claim is made that Persistent Mode completes more real-world tasks than another strategy. A
meaningful task-completion benchmark needs real models, multiple seeds and a task suite; that is out
of scope for a self-contained, no-paid-API repository and is listed in `LIMITATIONS.md`.

## Observed run (2026-12-13, OpenCode 2.5.1, mock provider)

| strategy | model requests | wall time (ms) | user prompts | verified |
|---|---|---|---|---|
| ordinary | 2 | 1769 | 1 | no |
| native goal | 3 | 337 | 1 | no |
| persistent | 3 | 372 | 1 | yes |
| bounded Ralph loop | 2 | 123 | 1 | no |

Notes:

- "verified" means the host established completion with a deterministic check (or would require a
  structured reviewer verdict). Native goal completion is a model decision; ordinary and Ralph
  completion is a model claim.
- Persistent Mode's extra request is the reviewer call. It is skipped when the deterministic check
  fails, when nothing changed, or when a non-stale verdict already exists for the same objective
  revision and workspace fingerprint.
- The Ralph loop stopped after one prompt here because the mock wrote the file immediately; with a
  model that does not finish, the loop would spend one request per prompt with no verification.

## Optional real-model benchmark (experimental)

`benchmarks/real-model.mjs` is opt-in and makes no claims on its own. It compares ordinary execution,
native Goal Mode, Persistent Mode and a bounded Ralph loop on one task with one *external*
verification command (`test -f REAL_BENCH.txt && [ "$(cat REAL_BENCH.txt)" = done ]`).

```bash
REAL_MODEL=provider/model OPENCODE_BIN=/path/to/opencode npm run bench:real
```

Environment: `REAL_BENCH_REPEATS` (default 1), `REAL_BENCH_TIMEOUT_MS`, `REAL_BENCH_RALPH_TURNS`. It
uses the user's OpenCode provider authentication and can cost money. It counts `session.step.ended`
events per strategy, records wall time, and verifies the file outside the agent. No real-model result
has been published from this repository; a self-contained run with an unavailable provider would be
misleading, so the mock benchmark remains the reproducible default.

## Reproduce

```bash
OPENCODE_BIN=/path/to/opencode-2.5.x npm run bench
```
