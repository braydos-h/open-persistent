import { describe, expect, it } from "vitest"
import { createHarness } from "../../src/testing/index.js"
import { workspaceFingerprint } from "../../src/adapters/opencode/plugin-adapter.js"
import { createContract, invalidateStaleCriteria, setCriterionStatus, verdictIsStale } from "../../src/core/goal-contract.js"
import { mapEvent } from "../../src/adapters/opencode/plugin-adapter.js"

describe("content-aware workspace fingerprints", () => {
  it("distinguishes a content edit with identical status and line counts", () => {
    const status = [{ file: "src/a.ts", status: "modified", additions: 1, deletions: 1 }]
    const before = workspaceFingerprint(status, [
      { file: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "-enabled = true\n+enabled = false" },
    ])
    const after = workspaceFingerprint(status, [
      { file: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "-enabled = true\n+enabled = null" },
    ])
    expect(before.contentAware).toBe(true)
    expect(before.fingerprint).not.toBe(after.fingerprint)
  })

  it("marks a metadata-only fallback as not content-aware", () => {
    const result = workspaceFingerprint([{ file: "a", status: "modified", additions: 1, deletions: 1 }], undefined)
    expect(result.contentAware).toBe(false)
  })

  it("never lets a met criterion or verdict survive a workspace change", () => {
    let contract = createContract({
      runID: "r",
      sessionID: "s",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "ship it",
      criteria: ["tests pass"],
      owner: "boot",
      now: 1,
      leaseMs: 1_000,
    })
    contract = setCriterionStatus(contract, "c1", "met", "npm test exited 0", 2, "ws-old")
    expect(contract.criteria[0]?.status).toBe("met")
    const invalidated = invalidateStaleCriteria(contract, "ws-new", true, 3)
    expect(invalidated.criteria[0]?.status).toBe("unknown")

    const verdict = {
      decision: "COMPLETE" as const,
      reason: "done",
      evidence: ["tests pass"],
      unresolved: [],
      nextActions: [],
      objectiveRevision: contract.objective.revision,
      workspaceFingerprint: "ws-old",
      reviewerModel: "inherit",
      at: 2,
    }
    expect(verdictIsStale(verdict, contract, "ws-old", true)).toBe(false)
    expect(verdictIsStale(verdict, contract, "ws-new", true)).toBe(true)
    expect(verdictIsStale(verdict, contract, "ws-old", false)).toBe(true)
  })
})

describe("usage accounting", () => {
  it("ignores the cumulative session.usage.updated event instead of summing it", () => {
    const mapped = mapEvent({
      type: "session.usage.updated",
      data: { sessionID: "s", cost: 5, tokens: { input: 1_000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } } },
    })
    expect(mapped).toBeUndefined()
  })

  it("does not double count a step that appears in both the event and the session totals", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "work", checks: [] })
    h.deliver()
    await h.turn("ses_1", {
      tools: [{ tool: "edit", ok: true, signature: "edit:1" }],
      files: ["src/a.ts"],
      usage: { input: 100, output: 50, costUsd: 0.1 },
    })
    const usage = (await h.controller.status("ses_1"))?.usage
    expect(usage?.inputTokens).toBe(100)
    expect(usage?.outputTokens).toBe(50)
    expect(usage?.costUsd).toBeCloseTo(0.1)
    await h.dispose()
  })

  it("counts reviewer tokens and cost, including retries", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    let calls = 0
    h.host.reviewer = () => {
      calls++
      return calls === 1
        ? { text: "not json", tokens: { input: 10, output: 2, reasoning: 1, cacheRead: 3, cacheWrite: 4 }, costUsd: 0.01 }
        : {
            text: '{"decision":"CONTINUE","reason":"more"}',
            tokens: { input: 20, output: 5, reasoning: 2, cacheRead: 6, cacheWrite: 8 },
            costUsd: 0.02,
          }
    }
    await h.controller.start("ses_1", { objective: "work", checks: [], budgets: { maxReviewerRetries: 2 } })
    h.deliver()
    await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "edit:1" }] })
    const usage = (await h.controller.status("ses_1"))?.usage
    expect(usage?.reviewerCalls).toBe(2)
    expect(usage?.inputTokens).toBe(30)
    expect(usage?.outputTokens).toBe(7)
    expect(usage?.reasoningTokens).toBe(3)
    expect(usage?.cacheReadTokens).toBe(9)
    expect(usage?.cacheWriteTokens).toBe(12)
    expect(usage?.costUsd).toBeCloseTo(0.03)
    await h.dispose()
  })

  it("does not pretend a stateless reviewer's usage is known", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", {
      objective: "work",
      checks: [],
      reviewerModel: { providerID: "openai", modelID: "reviewer" },
    })
    h.deliver()
    await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "edit:1" }] })
    const usage = (await h.controller.status("ses_1"))?.usage
    expect(usage?.reviewerCalls).toBe(1)
    expect(usage?.costKnown).toBe(false)
    await h.dispose()
  })

  it("includes child session cost in the parent total and enforces a cost budget", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.createSession("ses_child", "ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "work", checks: [], budgets: { maxCostUsd: 0.1 } })
    h.deliver()
    await h.controller.handleEvent({
      type: "step.ended",
      sessionID: "ses_child",
      usage: { source: "step", input: 100, output: 50, costUsd: 0.25 },
      files: [],
    })
    const outcome = await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "edit:1" }] })
    expect(outcome.action).toBe("budget")
    const usage = (await h.controller.status("ses_1"))?.usage
    expect(usage?.childTokens).toBe(150)
    expect(usage?.childCostUsd).toBeCloseTo(0.25)
    expect(usage?.costUsd).toBeCloseTo(0.25)
    await h.dispose()
  })
})
