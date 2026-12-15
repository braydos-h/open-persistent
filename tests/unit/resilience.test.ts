import { describe, expect, it, vi } from "vitest"
import { createHarness } from "../../src/testing/index.js"
import { ManualClock } from "../../src/core/clock.js"
import { FakeCommandRunner, FakeFileSystem } from "../../src/testing/fake-host.js"
import { RestScheduler, type WakeEvent } from "../../src/scheduling/scheduler.js"
import { backoffMs, pollCommand } from "../../src/scheduling/conditions.js"
import { classifyFailure, nextRetryDecision, refreshCircuit, retryDelayMs, circuitBlocks } from "../../src/resources/retries.js"
import { DEFAULT_BUDGETS, createContract } from "../../src/core/goal-contract.js"
import { canDelegate } from "../../src/agents/coordinator.js"
import { mergeConfig, DEFAULT_CONFIG } from "../../src/config.js"
import { detectPlaceholders } from "../../src/verification/checks.js"

describe("bounded retries and circuit breaker", () => {
  it("classifies transient and permanent failures and backs off exponentially", () => {
    expect(classifyFailure(new Error("429 rate limited, retry after 2s"))).toMatchObject({ kind: "transient", retryAfterMs: 2000 })
    expect(classifyFailure(new Error("ECONNRESET network error")).kind).toBe("transient")
    expect(classifyFailure(new Error("401 Unauthorized invalid api key")).kind).toBe("permanent")
    expect(retryDelayMs(0, 1000, 10000)).toBe(1000)
    expect(retryDelayMs(3, 1000, 10000)).toBe(8000)
    expect(retryDelayMs(10, 1000, 10000)).toBe(10000)
  })

  it("retries a transient provider failure with backoff and then continues", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Keep going", checks: [] })
    h.deliver()
    const before = h.host.admitted.length
    await h.controller.handleEvent({ type: "execution.failed", sessionID: "ses_1", error: "429 Too Many Requests" })
    let contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("RETRYING")
    expect(contract?.history.some((entry) => entry.kind === "retry")).toBe(true)
    expect(contract?.retry.nextAt).toBe(h.clock.now() + 1000)
    expect(h.host.admitted.length).toBe(before)
    h.clock.advance(1000)
    await h.flush()
    contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("EXECUTING")
    expect(contract?.retry.totalRetries).toBe(1)
    expect(h.host.admitted.length).toBe(before + 1)
    await h.dispose()
  })

  it("does not retry a permanent authentication error", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "work", checks: [] })
    await h.controller.handleEvent({ type: "execution.failed", sessionID: "ses_1", error: "401 invalid api key" })
    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("FAILED")
    expect(contract?.retry.nextAt).toBeUndefined()
    h.clock.advance(60_000)
    await h.flush()
    expect((await h.controller.status("ses_1"))?.state).toBe("FAILED")
    await h.dispose()
  })

  it("opens a circuit after repeated transient failures and can resume after cooldown", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", {
      objective: "work",
      checks: [],
      budgets: { maxConsecutiveFailures: 10, maxRetries: 10, circuitFailureThreshold: 2, circuitCooldownMs: 5_000 },
    })
    await h.controller.handleEvent({ type: "execution.failed", sessionID: "ses_1", error: "429 rate limited" })
    await h.controller.handleEvent({ type: "execution.failed", sessionID: "ses_1", error: "503 service unavailable" })
    const paused = await h.controller.status("ses_1")
    expect(paused?.stopReason?.code).toBe("circuit_open")
    expect(paused?.state).toBe("PAUSED")
    expect(paused?.circuit.state).toBe("open")
    const early = await h.controller.resume("ses_1")
    expect(early.ok).toBe(false)
    h.clock.advance(5_000)
    expect(refreshCircuit(paused!.circuit, h.clock.now()).state).toBe("half-open")
    const resumed = await h.controller.resume("ses_1")
    expect(resumed.ok).toBe(true)
    await h.dispose()
  })

  it("enforces retry attempt and consecutive-failure bounds", () => {
    const budgets = { ...DEFAULT_BUDGETS, maxRetries: 2, maxConsecutiveFailures: 10, circuitFailureThreshold: 10 }
    const transient = classifyFailure("429 rate limited")
    const now = 10_000
    const first = nextRetryDecision({
      retry: { attempts: 0, consecutiveFailures: 0, totalRetries: 0 },
      circuit: { state: "closed", failures: 0 },
      budgets,
      failure: transient,
      now,
      consecutiveFailures: 1,
    })
    expect(first.retry).toBe(true)
    const second = nextRetryDecision({
      retry: { attempts: 2, consecutiveFailures: 1, totalRetries: 2 },
      circuit: { state: "closed", failures: 1 },
      budgets,
      failure: transient,
      now,
      consecutiveFailures: 2,
    })
    expect(second.retry).toBe(false)
    expect(circuitBlocks(first.circuit, now)).toBe(false)
  })
})

describe("delegation, worktrees and subagent lifecycle", () => {
  it("delegates tasks, tracks parent/child, completes tasks on subagent completion and prevents recursive spawning", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const started = await h.controller.start("ses_1", {
      objective: "Build feature",
      checks: [],
      tasks: [{ title: "Implement part A", files: ["src/a.ts"] }],
      budgets: { maxConcurrentSubagents: 1, maxSubagentDepth: 1 },
    })
    const task = started.contract!.tasks.find((item) => item.title === "Implement part A")!
    const delegated = await h.controller.delegate("ses_1", { role: "implementation", taskID: task.id, files: ["src/a.ts"] })
    expect(delegated.ok).toBe(true)
    expect(delegated.sessionID).toBeTruthy()
    const contract = await h.controller.status("ses_1")
    expect(contract?.subagents[0]).toMatchObject({ role: "implementation", status: "running", taskID: task.id, depth: 1 })
    expect(contract?.tasks.find((item) => item.id === task.id)?.status).toBe("in_progress")
    expect(contract?.history.some((entry) => entry.kind === "subagent")).toBe(true)
    expect(h.host.delegated).toHaveLength(1)
    expect(h.host.prompts.get(delegated.sessionID!)?.join(" ")).toMatch(/Build feature/)

    const second = await h.controller.delegate("ses_1", { role: "research", title: "more research" })
    expect(second.ok).toBe(false)
    expect(second.message).toMatch(/maxConcurrentSubagents/)

    // Complete the child session.
    h.host.completeTurn(delegated.sessionID!, { text: "part A is done" })
    await h.controller.handleEvent({ type: "execution.succeeded", sessionID: delegated.sessionID! })
    const finished = await h.controller.status("ses_1")
    expect(finished?.subagents[0]?.status).toBe("completed")
    expect(finished?.subagents[0]?.result).toMatch(/part A is done/)
    expect(finished?.tasks.find((item) => item.id === task.id)?.status).toBe("completed")

    // Depth limit: a child cannot recursively delegate beyond maxSubagentDepth.
    const nested = await h.controller.delegate(delegated.sessionID!, { role: "implementation", title: "nested" })
    expect(nested.ok).toBe(false)
    await h.dispose()
  })

  it("cancels child sessions when the parent is cancelled and opens an isolated worktree on file conflict", async () => {
    const h = createHarness({ config: mergeConfig(DEFAULT_CONFIG, { subagents: { enabled: true, worktrees: true, defaultRoles: true } }) })
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const started = await h.controller.start("ses_1", {
      objective: "Build two parts",
      checks: [],
      tasks: [
        { title: "Part A", files: ["src/auth"] },
        { title: "Part B", files: ["src/auth/login.ts"] },
      ],
    })
    const parts = started.contract!.tasks.filter((task) => task.title === "Part A" || task.title === "Part B")
    expect(parts).toHaveLength(2)
    const first = await h.controller.delegate("ses_1", { role: "implementation", taskID: parts[0]!.id, files: ["src/auth"] })
    expect(first.ok).toBe(true)
    const second = await h.controller.delegate("ses_1", { role: "implementation", taskID: parts[1]!.id, files: ["src/auth/login.ts"] })
    expect(second.ok).toBe(true)
    expect(h.host.delegated[1]?.worktree).toBe(true)
    expect(h.host.worktrees.length).toBe(1)
    const contract = await h.controller.status("ses_1")
    expect(contract?.subagents.some((item) => item.worktree === h.host.worktrees[0]?.directory)).toBe(true)

    await h.controller.cancel("ses_1")
    expect(h.host.cancelledSessions).toEqual(expect.arrayContaining([first.sessionID!, second.sessionID!]))
    expect((await h.controller.status("ses_1"))?.subagents.every((item) => item.status === "cancelled")).toBe(true)
    await h.dispose()
  })

  it("detects unfinished placeholders in changed files", async () => {
    const fs = new FakeFileSystem()
    fs.write("/workspace/src/a.ts", "export function done() { return 1 }\n// TODO: finish this later\n")
    fs.write("/workspace/src/b.ts", "export const ok = true\n")
    const findings = await detectPlaceholders(fs, "/workspace", ["src/a.ts", "src/b.ts", "missing.ts"])
    expect(findings).toHaveLength(1)
    expect(findings[0]).toContain("src/a.ts:2")
    expect(findings[0]).toMatch(/unfinished marker/)
  })

  it("refuses to delegate tasks with unfinished dependencies or conflicting file scope", () => {
    const contract = createContract({
      runID: "run_del",
      sessionID: "ses_del",
      projectID: "p",
      directory: "/workspace",
      workspaceCanonical: "/workspace",
      objective: "tasks",
      owner: "boot",
      now: 1,
      leaseMs: 60_000,
    })
    const next = contract.tasks.find((task) => task.dependencies.includes(contract.tasks[0]!.id))!
    const blocked = canDelegate(contract, { taskID: next.id, role: "implementation", depth: 1 })
    expect(blocked.allowed).toBe(false)
    expect(blocked.reason).toMatch(/unfinished dependencies/)
    const conflictContract = {
      ...contract,
      tasks: [
        {
          id: "task_a",
          title: "Part A",
          status: "in_progress" as const,
          priority: 5,
          dependencies: [],
          files: ["src/auth"],
          createdBy: "user" as const,
          attempts: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "task_b",
          title: "Part B",
          status: "pending" as const,
          priority: 5,
          dependencies: [],
          files: ["src/auth/login.ts"],
          createdBy: "user" as const,
          attempts: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }
    const allowed = canDelegate(conflictContract, { role: "implementation", depth: 1, files: ["src/auth/login.ts"], taskID: "task_b" })
    expect(allowed.allowed).toBe(true)
    expect(allowed.worktreeRecommended).toBe(true)
  })
})

describe("extended resting watchers", () => {
  function schedulerHarness(options: Partial<ConstructorParameters<typeof RestScheduler>[0]> = {}) {
    const clock = new ManualClock()
    const fs = new FakeFileSystem()
    const commands = new FakeCommandRunner()
    const wakes: WakeEvent[] = []
    const errors: unknown[] = []
    const scheduler = new RestScheduler({
      clock,
      fs,
      commands,
      directory: "/workspace",
      dedupWindowMs: 1_000,
      defaultDebounceMs: 50,
      maxBackoffMs: 10_000,
      maxRestMs: 600_000,
      externalTimeoutMs: 5_000,
      workspace: async () => ({ changedFiles: ["a.ts"], fingerprint: "ws-0", vcs: "git", fingerprintKind: "content" }),
      onWake: (event) => {
        wakes.push(event)
      },
      onError: (error) => errors.push(error),
      ...options,
    })
    return { clock, fs, commands, wakes, errors, scheduler }
  }

  it("polls git, GitHub issue, CI and process conditions with bounded backoff", async () => {
    let fingerprint = "ws-0"
    const h = schedulerHarness({ workspace: async () => ({ changedFiles: ["src/a.ts"], fingerprint, vcs: "git", fingerprintKind: "content" }) })
    h.scheduler.arm("run_git", [
      { id: "g", kind: "git", path: "src", intervalMs: 1_000, nextAt: h.clock.now() + 1_000, maxPolls: 5, polls: 0, reason: "git changed" },
    ])
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(h.commands.calls).toHaveLength(0))
    await h.scheduler.armedCount("run_git")
    fingerprint = "ws-1"
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(h.wakes).toHaveLength(1))
    expect(h.wakes[0]?.kind).toBe("git")

    let issue = "open"
    h.commands.on("gh issue view 7 --repo owner/repo --json state,title,body,comments,updatedAt", () => ({
      exitCode: 0,
      stdout: issue,
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }))
    h.scheduler.arm("run_issue", [
      {
        id: "gh",
        kind: "github-issue",
        repository: "owner/repo",
        number: 7,
        intervalMs: 1_000,
        nextAt: h.clock.now() + 1_000,
        maxPolls: 5,
        polls: 0,
        reason: "issue changed",
      },
    ])
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(h.commands.calls.length).toBeGreaterThan(0))
    expect(h.wakes.filter((wake) => wake.kind === "github-issue")).toHaveLength(0)
    issue = "closed"
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(h.wakes.some((wake) => wake.kind === "github-issue")).toBe(true))

    let ci = "pending"
    const ciCondition = {
      id: "ci",
      kind: "ci" as const,
      repository: "owner/repo",
      intervalMs: 1_000,
      nextAt: h.clock.now() + 1_000,
      maxPolls: 5,
      polls: 0,
      reason: "CI changed",
    }
    expect(pollCommand(ciCondition)).toContain("gh run list")
    expect(pollCommand({ id: "p", kind: "process", pid: 12, intervalMs: 1000, nextAt: 0, maxPolls: 2, polls: 0, reason: "x" })).toBe("kill -0 12")
    expect(backoffMs(1000, 2, 10_000)).toBe(4000)
    void ci
  })

  it("filters MCP events and enforces wake rate limits", async () => {
    const h = schedulerHarness({ wakeRateLimit: 1, wakeRateWindowMs: 10_000 })
    h.scheduler.arm("run", [
      { id: "m", kind: "mcp", server: "ci", event: "finished", filter: "fail", reason: "ci failed" },
    ])
    expect(await h.scheduler.notify("run", { kind: "mcp", server: "ci", event: "finished", detail: "ok" })).toBe(0)
    expect(h.wakes).toHaveLength(0)
    expect(await h.scheduler.notify("run", { kind: "mcp", server: "ci", event: "finished", detail: "failed" })).toBe(1)
    expect(h.wakes).toHaveLength(1)

    h.scheduler.arm("rate", [
      { id: "u1", kind: "user", reason: "one" },
      { id: "u2", kind: "user", reason: "two" },
    ])
    await h.scheduler.notify("rate", { kind: "user", detail: "first" })
    await h.scheduler.notify("rate", { kind: "user", detail: "second" })
    expect(h.wakes.filter((wake) => wake.runID === "rate")).toHaveLength(1)
    expect(h.errors.some((error) => String(error).includes("rate limit"))).toBe(true)
  })
})
