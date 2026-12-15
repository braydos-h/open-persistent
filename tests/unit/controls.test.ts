import { describe, expect, it } from "vitest"
import { createHarness } from "../../src/testing/index.js"
import { FakeHost } from "../../src/testing/fake-host.js"
import { MemoryStorage, RunStore } from "../../src/persistence/store.js"
import { PersistentController } from "../../src/core/controller.js"
import { ManualClock } from "../../src/core/clock.js"
import { FakeCommandRunner, FakeFileSystem } from "../../src/testing/fake-host.js"
import { DEFAULT_CONFIG, loadPersistentConfig, mergeConfig } from "../../src/config.js"
import { parseCommand, parseBudgetValue, parseRest, parseStopCondition } from "../../src/plugin/command.js"
import { migrateContract, CURRENT_SCHEMA_VERSION } from "../../src/persistence/migrations.js"
import { createContract } from "../../src/core/goal-contract.js"
import { isExplicitCancellation } from "../../src/steering/feedback.js"
import type { CheckSpec } from "../../src/core/types.js"

const FAIL_CHECK: CheckSpec[] = [{ id: "test", kind: "command", target: "npm test", required: true }]

describe("configuration loading", () => {
  it("defaults to disabled and merges global, project, env and explicit options", () => {
    expect(DEFAULT_CONFIG.enabled).toBe(false)
    const files = new Map<string, string>([
      ["/home/u/.config/opencode/persistent.json", JSON.stringify({ defaults: { reasoningEffort: "medium", budgets: { maxIterations: 40 } }, rest: { maxRestMs: 120000 } })],
      ["/project/.opencode/persistent.json", JSON.stringify({ defaults: { reasoningEffort: "high", autoResumeAfterRestart: true, verification: { checks: ["npm run custom"] } }, logging: { level: "debug" } })],
    ])
    const loaded = loadPersistentConfig({
      directory: "/project",
      home: "/home/u",
      env: { OPENCODE_PERSISTENT_LOG_LEVEL: "warn" },
      explicit: { defaults: { budgets: { maxIterations: 7 } } },
      readFile: (path) => files.get(path),
    })
    expect(loaded.sources).toHaveLength(2)
    expect(loaded.config.enabled).toBe(false)
    expect(loaded.config.defaults.reasoningEffort).toBe("high")
    expect(loaded.config.defaults.autoResumeAfterRestart).toBe(true)
    expect(loaded.config.defaults.budgets.maxIterations).toBe(7)
    expect(loaded.config.defaults.verification.checks).toEqual([
      { id: "check1", kind: "command", target: "npm run custom", required: true, timeoutMs: 600000, inferred: true },
    ])
    expect(loaded.config.rest.maxRestMs).toBe(120000)
    expect(loaded.config.logging.level).toBe("warn")
  })

  it("reports invalid JSON and invalid fields without crashing", () => {
    const loaded = loadPersistentConfig({
      directory: "/project",
      home: "/home/u",
      env: {},
      readFile: (path) => (path.includes("persistent") && path.startsWith("/project") ? "{bad json" : undefined),
    })
    expect(loaded.warnings.join(" ")).toMatch(/not valid JSON/)
    expect(loaded.config.enabled).toBe(false)
    const merged = mergeConfig(DEFAULT_CONFIG, { defaults: { budgets: { maxIterations: 9 } } })
    expect(merged.defaults.budgets.maxIterations).toBe(9)
    expect(merged.defaults.budgets.maxTotalTokens).toBe(DEFAULT_CONFIG.defaults.budgets.maxTotalTokens)
  })
})

describe("command surface", () => {
  const context = { now: 1_700_000_000_000 }

  it("parses every control command from the checklist", () => {
    expect(parseCommand("on", context).kind).toBe("on")
    expect(parseCommand("off", context).kind).toBe("off")
    expect(parseCommand("restart", context).kind).toBe("restart")
    expect(parseCommand("verify", context).kind).toBe("verify")
    expect(parseCommand("plan", context).kind).toBe("plan")
    expect(parseCommand("clear", context).kind).toBe("clear")
    expect(parseCommand("reset", context).kind).toBe("reset")
    expect(parseCommand("export", context).kind).toBe("export")
    expect(parseCommand("logs 25", context)).toEqual({ kind: "logs", limit: 25 })
    expect(parseCommand("pending", context)).toEqual({ kind: "inspect", filter: "pending" })
    expect(parseCommand("completed", context)).toEqual({ kind: "inspect", filter: "completed" })
    expect(parseCommand("blockers", context)).toEqual({ kind: "inspect", filter: "blocked" })
    expect(parseCommand("notifications ack", context)).toEqual({ kind: "notifications", acknowledge: true })
    expect(parseCommand("priority do this now", context)).toEqual({ kind: "steer", text: "do this now", priority: "priority" })
    expect(parseCommand("queue later", context)).toEqual({ kind: "steer", text: "later", queue: "queue" })
    expect(parseCommand("emergency", context).kind).toBe("cancel")
    expect(parseCommand("settings", context).kind).toBe("settings")
  })

  it("parses extended start flags, waiting conditions and stopping conditions", () => {
    const parsed = parseCommand(
      'Build it --expected-outcome "works end to end" --secondary "keep docs" --assume "db exists" --task "first task" --reasoning high --max-tokens unlimited --max-iterations unlimited --stop-at 10m --stop-file done.flag --stop-when "npm test" --rest git:src@2m --rest github-issue:a/b#12@5m --rest github-pr:a/b#3@5m --rest ci:a/b@5m --rest process:node@5m',
      context,
    )
    expect(parsed.kind).toBe("start")
    if (parsed.kind !== "start") return
    expect(parsed.options.objective).toBe("Build it")
    expect(parsed.options.expectedOutcome).toBe("works end to end")
    expect(parsed.options.secondaryObjectives).toEqual(["keep docs"])
    expect(parsed.options.assumptions).toEqual(["db exists"])
    expect(parsed.options.tasks?.[0]?.title).toBe("first task")
    expect(parsed.options.reasoningEffort).toBe("high")
    expect(parsed.options.budgets?.maxTotalTokens).toBe(0)
    expect(parsed.options.budgets?.maxIterations).toBeGreaterThan(100_000)
    expect(parsed.options.stopConditions?.map((condition) => condition.kind)).toEqual(["time", "file-exists", "command"])
    expect(parsed.options.restUntil?.map((condition) => condition.kind)).toEqual([
      "git",
      "github-issue",
      "github-pr",
      "ci",
      "process",
    ])
    expect(parseBudgetValue("maxCostUsd", "unlimited")).toBe(0)
    expect(parseRest("github-issue:owner/repo#4@1m", context.now, 1)).toMatchObject({ repository: "owner/repo", number: 4, intervalMs: 60_000 })
    expect(parseStopCondition("event:github/push", context.now, 1)).toMatchObject({ kind: "event", server: "github", event: "push" })
  })
})

describe("execution controls", () => {
  it("persists every lifecycle phase and supports on/off without restart", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    const started = await h.controller.start("ses_1", { objective: "Ship the feature", checks: [] })
    expect(started.ok).toBe(true)
    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("EXECUTING")
    expect(contract?.enabled).toBe(true)
    const states = contract?.history.filter((entry) => entry.kind === "state").map((entry) => entry.state)
    expect(states).toEqual(expect.arrayContaining(["DISABLED", "INITIALIZING", "PLANNING", "EXECUTING"]))
    expect(contract?.tasks.length).toBeGreaterThan(0)

    const off = await h.controller.disable("ses_1")
    expect(off.ok).toBe(true)
    expect(off.contract?.state).toBe("DISABLED")
    expect((await h.controller.start("ses_1", { objective: "another", checks: [] })).ok).toBe(false)
    const on = await h.controller.enable("ses_1")
    expect(on.ok).toBe(true)
    expect(on.contract?.state).toBe("EXECUTING")
    expect(h.host.admitted.length).toBeGreaterThanOrEqual(2)
    await h.dispose()
  })

  it("restarts, clears and resets execution state", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "e1" }], files: ["a.ts"] })
    const before = await h.controller.status("ses_1")
    expect(before?.iteration).toBe(1)
    const restarted = await h.controller.restart("ses_1")
    expect(restarted.ok).toBe(true)
    expect(restarted.contract?.iteration).toBe(0)
    expect(restarted.contract?.usage.totalTokens).toBe(0)
    expect(restarted.contract?.state).toBe("EXECUTING")
    expect(restarted.contract?.tasks.every((task) => task.status === "pending")).toBe(true)

    const cleared = await h.controller.clear("ses_1")
    expect(cleared.ok).toBe(true)
    expect(cleared.contract?.state).toBe("CANCELLED")
    expect(cleared.contract?.objective.current).toBe("")
    const reset = await h.controller.reset("ses_1")
    expect(reset.ok).toBe(true)
    expect(await h.controller.status("ses_1")).toBeUndefined()
    await h.dispose()
  })

  it("runs immediate verification and returns a failing implementation to remediation", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.commands.on("npm test", { exitCode: 1, stdout: "1 failing", stderr: "", timedOut: false, durationMs: 5 })
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"fix the failing tests"}'
    await h.controller.start("ses_1", { objective: "Make tests pass", checks: FAIL_CHECK })
    h.deliver()
    const admittedBefore = h.host.admitted.length
    const verified = await h.controller.verify("ses_1")
    expect(verified.ok).toBe(true)
    expect(verified.message).toMatch(/Verification failed/)
    const after = await h.controller.status("ses_1")
    expect(after?.verificationResults.at(-1)?.passed).toBe(false)
    expect(after?.verificationResults.at(-1)?.checks[0]?.status).toBe("fail")
    expect(h.commands.calls.some((call) => call.command === "npm test")).toBe(true)
    expect(h.host.admitted.length).toBeGreaterThan(admittedBefore)
    expect(h.host.admitted.at(-1)?.text).toMatch(/Check test fail/)
    await h.dispose()
  })

  it("checks model compatibility and applies default reasoning effort and budgets from config", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.modelSupport = { tools: false, compatible: false, reason: "tools unsupported" }
    const refused = await h.controller.start("ses_1", { objective: "work", checks: [] })
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/Incompatible model/)

    h.host.modelSupport = { tools: true, compatible: true, reasoningEfforts: ["low"], variants: ["low"] }
    const unsupported = await h.controller.start("ses_1", { objective: "work", checks: [], reasoningEffort: "max" })
    expect(unsupported.ok).toBe(false)
    expect(unsupported.message).toMatch(/reasoning effort max/)

    h.host.modelSupport = { tools: true, compatible: true, reasoningEfforts: ["low", "high"], variants: ["low", "high"] }
    const custom = mergeConfig(DEFAULT_CONFIG, {
      defaults: {
        reasoningEffort: "high",
        budgets: { maxIterations: 12, maxTotalTokens: 12345 },
        reviewerModel: { providerID: "review", modelID: "model" },
      },
    })
    const configured = createHarness({ config: custom })
    configured.host.createSession("ses_2")
    const started = await configured.controller.start("ses_2", { objective: "configured work", checks: [] })
    expect(started.ok).toBe(true)
    expect(started.contract?.reasoningEffort).toBe("high")
    expect(started.contract?.budgets.maxIterations).toBe(12)
    expect(started.contract?.budgets.maxTotalTokens).toBe(12345)
    expect(started.contract?.reviewer.model).toEqual({ providerID: "review", modelID: "model" })
    await configured.dispose()
    await h.dispose()
  })

  it("isolates projects sharing storage and recovers a corrupted primary record from backup", async () => {
    const storage = new MemoryStorage()
    const store = new RunStore(storage)
    const clock = new ManualClock()
    const hostA = new FakeHost({ owner: "a", projectID: "project-a", directory: "/a", capabilities: {} })
    const hostB = new FakeHost({ owner: "b", projectID: "project-b", directory: "/b", capabilities: {} })
    hostA.createSession("ses_a")
    hostB.createSession("ses_b")
    const controllerA = new PersistentController({ host: hostA, store, clock, fs: new FakeFileSystem(), commands: new FakeCommandRunner() })
    const controllerB = new PersistentController({ host: hostB, store, clock, fs: new FakeFileSystem(), commands: new FakeCommandRunner() })
    await controllerA.start("ses_a", { objective: "A work", checks: [] })
    await controllerB.start("ses_b", { objective: "B work", checks: [] })
    expect((await controllerA.list()).map((run) => run.sessionID)).toEqual(["ses_a"])
    expect((await controllerB.list()).map((run) => run.sessionID)).toEqual(["ses_b"])
    expect(await controllerA.status("ses_b")).toBeUndefined()

    const runA = await controllerA.status("ses_a")
    await storage.set(`run:${runA!.runID}`, { corrupt: true } as never)
    const recovered = await store.get(runA!.runID)
    expect(recovered?.objective.current).toBe("A work")
    expect(recovered?.state).toBe("EXECUTING")

    await controllerA.dispose()
    await controllerB.dispose()
  })

  it("migrates legacy v3 states and fields", () => {
    const legacy = createContract({
      runID: "run_legacy",
      sessionID: "ses_legacy",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "legacy objective",
      owner: "boot",
      now: 1,
      leaseMs: 1_000,
    }) as unknown as Record<string, unknown>
    const migrated = migrateContract({
      ...legacy,
      schemaVersion: 3,
      state: "RUNNING",
      enabled: undefined,
      tasks: undefined,
      plan: undefined,
      stateLabel: undefined,
    })
    expect(migrated?.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(migrated?.state).toBe("EXECUTING")
    expect(migrated?.enabled).toBe(true)
    expect(migrated?.tasks.length).toBeGreaterThan(0)
    const waiting = migrateContract({ ...legacy, schemaVersion: 3, state: "WAITING_FOR_INPUT" })
    expect(waiting?.state).toBe("WAITING_FOR_USER")
    const budget = migrateContract({ ...legacy, schemaVersion: 3, state: "BUDGET_EXHAUSTED" })
    expect(budget?.state).toBe("PAUSED")
    expect(budget?.stopReason?.code).toBe("budget_exhausted")
  })

  it("handles live steering constraints, priority instructions, questions and explicit cancellation", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const started = await h.controller.start("ses_1", { objective: "Migrate auth", checks: [] })
    const runID = started.contract!.runID

    await h.controller.steer("ses_1", "why did you choose that approach?")
    let contract = await h.controller.status("ses_1")
    expect(contract?.pendingFeedback.some((note) => note.kind === "question")).toBe(true)
    expect(contract?.objective.current).toBe("Migrate auth")

    await h.controller.steer("ses_1", "constraint: never delete the audit table")
    contract = await h.controller.status("ses_1")
    expect(contract?.constraints).toContain("never delete the audit table")
    expect(contract?.tasks.some((task) => task.title.includes("Apply user constraint"))).toBe(true)

    await h.controller.steer("ses_1", "priority: ship the login fix first", undefined, { priority: "priority" })
    contract = await h.controller.status("ses_1")
    expect(contract?.steering.some((note) => note.priority === "priority")).toBe(true)
    expect(contract?.tasks.some((task) => task.title.includes("priority instruction"))).toBe(true)

    expect(isExplicitCancellation("cancel persistent run")).toBe(true)
    expect(isExplicitCancellation("cancel the CI pipeline build")).toBe(false)
    const cancelled = await h.controller.steer("ses_1", "please cancel persistent run")
    expect(cancelled.ok).toBe(true)
    expect((await h.controller.status("ses_1"))?.state).toBe("CANCELLED")
    expect((await h.controller.status("ses_1"))?.runID).toBe(runID)
    await h.dispose()
  })
})
