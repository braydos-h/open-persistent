import { describe, expect, it } from "vitest"
import { createHarness } from "../../src/testing/index.js"

describe("admission gate", () => {
  it("refuses to resume a budget-exhausted run without an extension", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "work", checks: [], budgets: { maxIterations: 1 } })
    h.deliver()
    expect((await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "e1" }] })).action).toBe("admitted")
    expect((await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "e2" }] })).action).toBe("budget")

    const before = h.host.admitted.length
    const resumed = await h.controller.resume("ses_1")
    expect(resumed.ok).toBe(false)
    expect(resumed.message).toMatch(/exhausted/i)
    expect(h.host.admitted.length).toBe(before)
    expect((await h.controller.status("ses_1"))?.state).toBe("BUDGET_EXHAUSTED")
    await h.dispose()
  })

  it("a scheduled wake yields to an active native goal", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", {
      objective: "watch",
      restUntil: [{ id: "t", kind: "time", at: h.clock.now() + 1_000, reason: "later" }],
    })
    expect(h.host.admitted).toHaveLength(0)
    h.host.nativeGoalState = { id: "g", status: "active", objective: "native" }
    h.clock.advance(1_000)
    await h.flush()

    expect(h.host.admitted).toHaveLength(0)
    const run = await h.controller.status("ses_1")
    expect(run?.state).toBe("PAUSED")
    expect(run?.stopReason?.code).toBe("native_goal_conflict")
    await h.dispose()
  })

  it("a scheduled wake parks on a pending permission instead of admitting", async () => {
    const h = createHarness()
    const session = h.host.createSession("ses_1")
    await h.controller.start("ses_1", {
      objective: "watch",
      restUntil: [{ id: "t", kind: "time", at: h.clock.now() + 1_000, reason: "later" }],
    })
    session.permissions.push({ requestID: "per_1", action: "shell", resources: ["rm -rf build"] })
    h.clock.advance(1_000)
    await h.flush()

    expect(h.host.admitted).toHaveLength(0)
    const run = await h.controller.status("ses_1")
    expect(run?.state).toBe("WAITING_FOR_APPROVAL")
    expect(run?.approvals.map((approval) => approval.requestID)).toContain("per_1")
    await h.dispose()
  })

  it("initial execution parks when a permission is already pending", async () => {
    const h = createHarness()
    const session = h.host.createSession("ses_1")
    session.permissions.push({ requestID: "per_0", action: "edit", resources: ["src/a.ts"] })
    const started = await h.controller.start("ses_1", { objective: "work", checks: [] })
    expect(started.ok).toBe(true)
    expect(h.host.admitted).toHaveLength(0)
    expect((await h.controller.status("ses_1"))?.state).toBe("WAITING_FOR_APPROVAL")
    await h.dispose()
  })

  it("initial execution does not queue a second prompt when user input is already pending", async () => {
    const h = createHarness()
    const session = h.host.createSession("ses_1")
    session.pendingInput = 1
    const started = await h.controller.start("ses_1", { objective: "work", checks: [] })
    expect(started.ok).toBe(true)
    expect(h.host.admitted).toHaveLength(0)
    expect(started.message).toMatch(/already pending/i)
    await h.dispose()
  })
})
