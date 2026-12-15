import { describe, expect, it } from "vitest"
import { createHarness } from "../../src/testing/index.js"
import type { CheckSpec } from "../../src/core/types.js"

const PASS_CHECK: CheckSpec[] = [{ id: "test", kind: "command", target: "npm test", required: true }]
const FAIL_CHECK: CheckSpec[] = [{ id: "test", kind: "command", target: "npm test", required: true }]

function work(tools = 1, files: string[] = ["src/a.ts"]) {
  return {
    tools: Array.from({ length: tools }, (_, index) => ({ tool: "edit", ok: true, signature: `edit:${index}`, title: `edit ${index}` })),
    files,
  }
}

describe("persistent lifecycle", () => {
  it("1. reaches completion autonomously over several iterations", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"keep going","next_actions":["fix the next file"]}'
    const started = await h.controller.start("ses_1", { objective: "Migrate to TypeScript", checks: PASS_CHECK })
    expect(started.ok).toBe(true)
    expect(h.host.admitted).toHaveLength(1)

    const first = await h.turn("ses_1", work())
    expect(first.action).toBe("admitted")
    const second = await h.turn("ses_1", work(2, ["src/b.ts"]))
    expect(second.action).toBe("admitted")

    h.host.reviewer = () => '{"decision":"COMPLETE","reason":"all checks pass","evidence":["npm test exited 0"]}'
    const third = await h.turn("ses_1", work(1, ["src/c.ts"]))
    expect(third.action).toBe("completed")

    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("COMPLETED")
    expect(contract?.iteration).toBe(2)
    expect(contract?.stopReason?.code).toBe("completed")
    expect(h.host.admitted.length).toBe(3)
    await h.dispose()
  })

  it("2. rejects a completion claim when a required check fails", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.commands.on("npm test", { exitCode: 1, stdout: "2 tests failed", stderr: "", timedOut: false, durationMs: 5 })
    // The model insists it is done; the host must not believe it.
    h.host.reviewer = () => '{"decision":"COMPLETE","reason":"everything is finished","evidence":["I said so"]}'
    await h.controller.start("ses_1", { objective: "Fix the failing tests", checks: FAIL_CHECK })

    const outcome = await h.turn("ses_1", { ...work(), text: "All done, the task is complete." })
    expect(outcome.action).toBe("admitted")
    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("EXECUTING")
    // The deterministic check decided the outcome, so no reviewer call was spent.
    expect(h.host.generateCalls).toHaveLength(0)
    // The failing check is reported back to the model.
    const last = h.host.admitted.at(-1)
    expect(last?.text).toMatch(/Check test fail/)
    await h.dispose()
  })

  it("3. keeps the objective outside the conversation context", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "Long running migration", checks: [] })
    await h.turn("ses_1", work())

    const entries = h.host.instructionEntries.get("ses_1")
    const entry = entries?.get("persistent-goal")
    expect(entry).toBeDefined()
    expect(entry).toMatch(/state: EXECUTING/)
    expect(entry).toMatch(/objective_revision: 1/)
    // It stays small: the objective itself is not duplicated into the entry.
    expect(entry!.length).toBeLessThan(6_500)

    // A compaction must not lose it.
    await h.controller.handleEvent({ type: "compaction.ended", sessionID: "ses_1" })
    expect(h.host.instructionEntries.get("ses_1")?.get("persistent-goal")).toBeDefined()
    await h.dispose()
  })

  it("4. delivers user steering with the next continuation without dropping the objective", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more work"}'
    const started = await h.controller.start("ses_1", { objective: "Migrate to TypeScript", checks: [] })

    const steered = await h.controller.steer("ses_1", "prefer the smaller diff", "msg_9")
    expect(steered.ok).toBe(true)
    expect(steered.contract?.objective.current).toBe("Migrate to TypeScript")

    await h.turn("ses_1", work())
    const last = h.host.admitted.at(-1)
    expect(last?.text).toMatch(/User steering: prefer the smaller diff/)
    expect(last?.text).toMatch(/Migrate to TypeScript/)

    const after = await h.controller.status("ses_1")
    expect(after?.steering.every((note) => !note.pending)).toBe(true)
    expect(after?.objective.revision).toBe(started.contract?.objective.revision)
    await h.dispose()
  })

  it("5. a pause during review prevents the continuation", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => {
      void h.controller.pause("ses_1", "paused while the reviewer was thinking")
      return '{"decision":"CONTINUE","reason":"keep going"}'
    }
    await h.controller.start("ses_1", { objective: "Something long", checks: [] })
    const before = h.host.admitted.length

    const outcome = await h.turn("ses_1", work())
    expect(outcome.action).toBe("none")
    expect(h.host.admitted.length).toBe(before)

    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("PAUSED")
    await h.dispose()
  })

  it("6. cancellation during rest prevents the wake", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    const started = await h.controller.start("ses_1", {
      objective: "Monitor CI",
      restUntil: [{ id: "w1", kind: "time", at: h.clock.now() + 60_000, reason: "check CI again" }],
    })
    expect(started.contract?.state).toBe("RESTING")
    expect(h.host.modelCalls).toBe(0)

    await h.controller.cancel("ses_1")
    expect(h.controller.scheduler.armedCount(started.contract!.runID)).toBe(0)
    h.clock.advance(120_000)
    await h.flush()
    expect(h.host.modelCalls).toBe(0)
    expect((await h.controller.status("ses_1"))?.state).toBe("CANCELLED")
    await h.dispose()
  })

  it("7. a file event wakes a resting execution", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    const started = await h.controller.start("ses_1", {
      objective: "Watch the build output",
      restUntil: [{ id: "f1", kind: "file", path: "build/status.json", recursive: false, debounceMs: 200, reason: "build status changed" }],
    })
    expect(h.host.modelCalls).toBe(0)

    h.fs.emit("/workspace/build/status.json")
    h.clock.advance(200)
    await h.flush()

    expect(h.host.admitted).toHaveLength(1)
    expect(h.host.admitted[0]?.text).toMatch(/woke from rest/)
    expect((await h.controller.status("ses_1"))?.state).toBe("EXECUTING")
    expect(started.ok).toBe(true)
    await h.dispose()
  })

  it("8. resting makes no model calls at all", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", {
      objective: "Wait for the deploy",
      restUntil: [{ id: "t1", kind: "time", at: h.clock.now() + 3_600_000, reason: "deploy should be done" }],
    })
    expect(h.host.modelCalls).toBe(0)
    h.clock.advance(3_599_000)
    await h.flush()
    expect(h.host.modelCalls).toBe(0)
    expect(h.host.generateCalls).toHaveLength(0)
    // Passing the maximum rest duration parks the run instead of spending tokens on a guess.
    expect((await h.controller.status("ses_1"))?.state).toBe("BLOCKED")
    await h.dispose()
  })

  it("9. duplicate events do not create duplicate execution", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", {
      objective: "Watch a file",
      restUntil: [{ id: "f1", kind: "file", path: "build/status.json", recursive: false, debounceMs: 100, reason: "changed" }],
    })
    h.fs.emit("/workspace/build/status.json")
    h.fs.emit("/workspace/build/status.json")
    h.fs.emit("/workspace/build/status.json")
    h.clock.advance(100)
    await h.flush()
    expect(h.host.admitted).toHaveLength(1)

    // A later duplicate, after the condition was consumed, is ignored too.
    h.fs.emit("/workspace/build/status.json")
    h.clock.advance(1_000)
    await h.flush()
    expect(h.host.admitted).toHaveLength(1)
    await h.dispose()
  })

  it("10. durable checkpoints survive process termination", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    await h.turn("ses_1", work())

    const snapshot = h.storage.snapshot()
    await h.dispose()

    // A new process reads the same durable storage.
    const restarted = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    const contract = await restarted.controller.status("ses_1")
    expect(contract?.state).toBe("EXECUTING")
    expect(contract?.iteration).toBe(1)
    const checkpoints = await restarted.store.listCheckpoints(contract!.runID)
    expect(checkpoints.length).toBeGreaterThan(0)
    expect(snapshot[`run:${contract!.runID}`]).toBeDefined()
    await restarted.dispose()
  })

  it("11. restart reconciliation aborts in-flight operations instead of replaying them", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const started = await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    await h.turn("ses_1", work())
    const runID = started.contract!.runID
    await h.store.putOperation({ opID: `${runID}:99`, runID, kind: "admit", state: "intent", at: h.clock.now() })
    await h.dispose()

    // A new process owns the run now. The old lease has to expire first: a live lease is never stolen.
    const host2 = h.host
    ;(host2 as { owner: string }).owner = "boot-2"
    h.clock.advance(120_000)
    const restarted = createHarness({ host: host2, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    const admittedBefore = host2.admitted.length
    const plans = await restarted.controller.recover()

    expect(plans).toHaveLength(1)
    expect(plans[0]?.action).toBe("pause")
    const ops = await h.store.listOperations(runID)
    expect(ops.find((op) => op.opID === `${runID}:99`)?.state).toBe("aborted")
    // No prompt was replayed.
    expect(host2.admitted.length).toBe(admittedBefore)
    expect((await restarted.controller.status("ses_1"))?.state).toBe("PAUSED")
    await restarted.dispose()
  })

  it("12. two controllers cannot admit duplicate work", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    await h.turn("ses_1", work())
    const before = h.host.admitted.length

    // A second controller over the same store and host, as after a plugin reload.
    const second = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    const session = h.host.sessions.get("ses_1")!
    session.pendingInput = 0

    const [a, b] = await Promise.all([h.controller.handleIdle("ses_1", []), second.controller.handleIdle("ses_1", [])])
    expect([a.action, b.action].filter((action) => action === "admitted")).toHaveLength(1)
    expect(h.host.admitted.length).toBe(before + 1)
    await second.dispose()
    await h.dispose()
  })

  it("13. repeated provider failures stop the run after the configured limit", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "Long task", checks: [], budgets: { maxConsecutiveFailures: 2 } })

    await h.controller.handleEvent({ type: "execution.failed", sessionID: "ses_1", error: "429 rate limited" })
    // A transient provider failure enters a bounded retry backoff instead of failing immediately.
    expect((await h.controller.status("ses_1"))?.state).toBe("RETRYING")
    await h.controller.handleEvent({ type: "execution.failed", sessionID: "ses_1", error: "429 rate limited" })

    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("FAILED")
    expect(contract?.stopReason?.message).toMatch(/rate limited/)
    await h.dispose()
  })

  it("14. budget exhaustion stops further execution", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [], budgets: { maxIterations: 2 } })

    expect((await h.turn("ses_1", work())).action).toBe("admitted")
    expect((await h.turn("ses_1", work())).action).toBe("admitted")
    const third = await h.turn("ses_1", work())
    expect(third.action).toBe("budget")
    expect((await h.controller.status("ses_1"))?.state).toBe("PAUSED")

    // Extending the budget is a user action and re-opens the run.
    const extended = await h.controller.budget("ses_1", { maxIterations: 5 })
    expect(extended.ok).toBe(true)
    expect(extended.contract?.state).toBe("EXECUTING")
    await h.dispose()
  })

  it("15. repeated ineffective iterations trigger stagnation handling", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"same thing again"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })

    const actions: string[] = []
    for (let i = 0; i < 6; i++) {
      const outcome = await h.turn("ses_1", { tools: [{ tool: "bash", ok: false, signature: "bash:same", error: "boom" }] })
      actions.push(outcome.action)
      if (outcome.action === "paused") break
    }
    expect(actions.at(-1)).toBe("paused")
    const contract = await h.controller.status("ses_1")
    expect(contract?.stopReason?.code).toBe("stagnated")
    expect(contract?.strategyAttempts).toBeGreaterThan(0)
    // The escalation asked for a different strategy before pausing.
    expect(h.host.admitted.some((item) => item.text.includes("Change strategy"))).toBe(true)
    await h.dispose()
  })

  it("16. invalid reviewer output is rejected and pauses the run", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => "I think it looks fine to me!"
    await h.controller.start("ses_1", { objective: "Long task", checks: [], budgets: { maxReviewerRetries: 1 } })

    const outcome = await h.turn("ses_1", work())
    expect(outcome.action).toBe("paused")
    expect(h.host.generateCalls.length).toBe(2)
    const contract = await h.controller.status("ses_1")
    expect(contract?.state).toBe("PAUSED")
    expect(contract?.stopReason?.message).toMatch(/no usable verdict/)
    await h.dispose()
  })

  it("16b. a COMPLETE verdict without evidence is rejected", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"COMPLETE","reason":"trust me"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [], budgets: { maxReviewerRetries: 0 } })
    const outcome = await h.turn("ses_1", work())
    expect(outcome.action).toBe("paused")
    await h.dispose()
  })

  it("17. a pending permission request blocks execution", async () => {
    const h = createHarness()
    const session = h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    session.permissions.push({ requestID: "per_1", action: "shell", resources: ["rm -rf build"] })

    const before = h.host.admitted.length
    const outcome = await h.turn("ses_1", work())
    expect(outcome.action).toBe("waiting-approval")
    expect(h.host.admitted.length).toBe(before)
    expect((await h.controller.status("ses_1"))?.state).toBe("WAITING_FOR_APPROVAL")

    // Answering the request wakes the run.
    session.permissions = []
    await h.controller.handleEvent({ type: "permission.replied", sessionID: "ses_1", requestID: "per_1", reply: "once" })
    expect(h.host.admitted.length).toBe(before + 1)
    await h.dispose()
  })

  it("18. a denied permission is respected and never re-asked", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.permissionBehaviour = "deny"
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: PASS_CHECK })

    const first = await h.turn("ses_1", work())
    expect(first.action).toBe("admitted")
    expect(h.host.permissionCalls).toHaveLength(1)
    const contract = await h.controller.status("ses_1")
    expect(contract?.deniedCommands).toContain("npm test")

    await h.turn("ses_1", work(2, ["src/b.ts"]))
    // The denied command is not requested again.
    expect(h.host.permissionCalls).toHaveLength(1)
    await h.dispose()
  })

  it("19. multiple sessions keep isolated state", async () => {
    const h = createHarness()
    h.host.createSession("ses_a")
    h.host.createSession("ses_b")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const a = await h.controller.start("ses_a", { objective: "Task A", checks: [] })
    const b = await h.controller.start("ses_b", { objective: "Task B", checks: [] })
    expect(a.contract?.runID).not.toBe(b.contract?.runID)

    await h.turn("ses_a", work())
    const statusA = await h.controller.status("ses_a")
    const statusB = await h.controller.status("ses_b")
    expect(statusA?.iteration).toBe(1)
    expect(statusB?.iteration).toBe(0)
    expect(statusB?.objective.current).toBe("Task B")
    expect(h.storage.keys().filter((key) => key.startsWith("run:")).length).toBe(2)
    await h.dispose()
  })

  it("20. subagent activity is accounted against the parent run", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.createSession("ses_child", "ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })

    await h.controller.handleEvent({
      type: "step.ended",
      sessionID: "ses_child",
      usage: { source: "step", input: 1_000, output: 500, costUsd: 0.25 },
      files: [],
    })
    await h.turn("ses_1", work())

    const contract = await h.controller.status("ses_1")
    expect(contract?.usage.childTokens).toBe(1_500)
    expect(contract?.usage.childCostUsd).toBeCloseTo(0.25)
    await h.dispose()
  })

  it("21. a changed goal invalidates a stale reviewer verdict", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"COMPLETE","reason":"done","evidence":["tests pass"]}'
    await h.controller.start("ses_1", { objective: "First objective", checks: [] })
    const completed = await h.turn("ses_1", work())
    expect(completed.action).toBe("completed")

    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more to do"}'
    const edited = await h.controller.edit("ses_1", "Second objective with more scope")
    expect(edited.ok).toBe(true)
    expect(edited.contract?.objective.revision).toBe(2)
    expect(edited.contract?.verdict).toBeUndefined()
    expect(edited.contract?.state).toBe("EXECUTING")

    const next = await h.turn("ses_1", work())
    expect(next.action).toBe("admitted")
    await h.dispose()
  })

  it("23. never competes with native Goal Mode", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.nativeGoalState = { id: "g1", status: "active", objective: "native goal" }

    const refused = await h.controller.start("ses_1", { objective: "Persistent objective" })
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/native \/goal is active/)

    const takeover = await h.controller.start("ses_1", { objective: "Persistent objective", takeover: true })
    expect(takeover.ok).toBe(true)
    expect(h.host.nativeGoalState.status).toBe("paused")

    // If a native goal becomes active later, the persistent run yields.
    h.host.nativeGoalState = { id: "g2", status: "active", objective: "another native goal" }
    const outcome = await h.turn("ses_1", work())
    expect(outcome.action).toBe("paused")
    expect((await h.controller.status("ses_1"))?.stopReason?.code).toBe("native_goal_conflict")
    await h.dispose()
  })

  it("waits for background work instead of spending tokens", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })

    const before = h.host.modelCalls
    h.deliver()
    const outcome = await h.controller.handleIdle("ses_1", [
      { kind: "subagent", sessionID: "ses_1", id: "child_1", description: "researcher" },
    ])
    expect(outcome.action).toBe("none")
    expect(h.host.modelCalls).toBe(before)

    const contract = await h.controller.status("ses_1")
    expect(contract?.waits[0]?.kind).toBe("background")

    // When the subagent finishes, the run is woken.
    await h.controller.handleEvent({ type: "execution.succeeded", sessionID: "ses_1" })
    await h.controller.handleEvent({ type: "execution.succeeded", sessionID: "child_1" })
    await h.dispose()
  })

  it("persists a checkpoint on demand without a model call", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    const before = h.host.modelCalls
    const result = await h.controller.checkpoint("ses_1")
    expect(result.ok).toBe(true)
    expect(result.checkpoint?.seq).toBe(1)
    expect(h.host.modelCalls).toBe(before)
    expect(await h.controller.history("ses_1")).toHaveLength(1)
    await h.dispose()
  })

  it("pauses and resumes through the command surface", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })

    const paused = await h.controller.pause("ses_1")
    expect(paused.contract?.state).toBe("PAUSED")
    const afterPause = h.host.admitted.length
    const idle = await h.turn("ses_1", work())
    expect(idle.action).toBe("none")
    expect(h.host.admitted.length).toBe(afterPause)

    const resumed = await h.controller.resume("ses_1")
    expect(resumed.contract?.state).toBe("EXECUTING")
    expect(h.host.admitted.length).toBe(afterPause + 1)
    await h.dispose()
  })

  it("does not double-admit when input is already pending", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "Long task", checks: [] })
    const session = h.host.sessions.get("ses_1")!
    session.pendingInput = 1 // the user just sent a message

    const before = h.host.admitted.length
    const outcome = await h.controller.handleIdle("ses_1", [])
    expect(outcome.action).toBe("none")
    expect(h.host.admitted.length).toBe(before)
    await h.dispose()
  })
})
