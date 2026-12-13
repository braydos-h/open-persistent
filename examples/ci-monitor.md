# Example: monitor CI and fix failures, resting between checks

```text
/persistent Monitor the CI pipeline for this branch. When a required check fails, investigate the
failure, fix the cause, push the fix, and continue until every required check passes or the
two-hour deadline is reached.

--criterion "All required CI checks pass on the latest commit"
--check "gh pr checks --watch --fail-fast"
--max-iterations 40
--max-wall 2h
--rest "external:gh pr checks --json state,conclusion --jq '.[] | .state + .conclusion'@2m"
```

How resting behaves:

- The run starts in `RESTING` (because `--rest` was given). It makes **zero model calls** while
  resting.
- Every two minutes (with exponential backoff) the host runs the `external` command through the
  permission gate and fingerprints its output. A change wakes the run and the agent investigates.
- A user message, a file change or an MCP event can also wake it; `/persistent pause` or `cancel`
  disarms the poller immediately.
- If nothing changes for the maximum rest duration, the run is parked as `BLOCKED` with a stop
  reason rather than burning tokens on a guess.
- Because the poller is inside the OpenCode server, it does not run while the server is stopped.
  Pause the run before shutting the machine down, then resume it later.

Prefer an MCP event over polling when your CI integration emits one:

```text
--rest mcp:github/check_run.completed
```

Verify the server and event names against the MCP server's advertised events; a non-matching event
will not wake the run.
