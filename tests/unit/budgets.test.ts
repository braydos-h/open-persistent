import { describe, expect, it } from "vitest"
import { applyDelta, emptyUsage, evaluateBudgets, extendBudgets, reconcile } from "../../src/budgets/accounting.js"
import { DEFAULT_BUDGETS } from "../../src/core/goal-contract.js"

describe("budget accounting", () => {
  it("accumulates token and cost deltas", () => {
    let usage = emptyUsage()
    usage = applyDelta(usage, { input: 100, output: 20, costUsd: 0.01, modelCalls: 1 })
    usage = applyDelta(usage, { input: 50, output: 10, reasoning: 5, costUsd: 0.02, modelCalls: 1 })
    expect(usage.inputTokens).toBe(150)
    expect(usage.outputTokens).toBe(30)
    expect(usage.totalTokens).toBe(185)
    expect(usage.costUsd).toBeCloseTo(0.03)
    expect(usage.modelCalls).toBe(2)
    expect(usage.costKnown).toBe(true)
  })

  it("marks cost as unknown when a provider does not report it", () => {
    const usage = applyDelta(emptyUsage(), { input: 10, output: 5 })
    expect(usage.costKnown).toBe(false)
    expect(usage.costUsd).toBe(0)
  })

  it("rolls child usage up separately", () => {
    const usage = applyDelta(emptyUsage(), { input: 10, output: 5, costUsd: 0.5, child: true })
    expect(usage.childTokens).toBe(15)
    expect(usage.childCostUsd).toBeCloseTo(0.5)
    expect(usage.inputTokens).toBe(10)
  })

  it("never lowers a counter during reconciliation", () => {
    const counted = applyDelta(emptyUsage(), { input: 500, output: 100 })
    const observed = applyDelta(emptyUsage(), { input: 400, output: 90 })
    const merged = reconcile(counted, observed)
    expect(merged.inputTokens).toBe(500)
    expect(merged.outputTokens).toBe(100)
    const higher = reconcile(merged, applyDelta(emptyUsage(), { input: 900, output: 200 }))
    expect(higher.inputTokens).toBe(900)
  })

  it("reports exhaustion and warnings", () => {
    const usage = applyDelta(emptyUsage(), { input: 450_000, output: 10_000 })
    const status = evaluateBudgets(DEFAULT_BUDGETS, usage, 10, 0)
    expect(status.exhausted).toBe(false)
    expect(status.warning).toBe(true)

    const exhausted = evaluateBudgets(DEFAULT_BUDGETS, applyDelta(emptyUsage(), { input: 600_000 }), 10, 0)
    expect(exhausted.exhausted).toBe(true)
    expect(exhausted.reasons.join(" ")).toMatch(/total tokens/)
  })

  it("does not enforce a cost limit the provider cannot report", () => {
    const budgets = { ...DEFAULT_BUDGETS, maxCostUsd: 1 }
    const status = evaluateBudgets(budgets, applyDelta(emptyUsage(), { input: 10 }), 1, 0)
    expect(status.exhausted).toBe(false)
    expect(status.reasons.join(" ")).toMatch(/cannot be enforced/)
  })

  it("requires explicit authorisation for a budget extension", () => {
    expect(() => extendBudgets(DEFAULT_BUDGETS, { maxIterations: 500 }, false)).toThrow(/authorisation/)
    const extended = extendBudgets(DEFAULT_BUDGETS, { maxIterations: 500 }, true)
    expect(extended.maxIterations).toBe(500)
    expect(extended.maxTotalTokens).toBe(DEFAULT_BUDGETS.maxTotalTokens)
  })

  it("rejects unknown budget fields", () => {
    expect(() => extendBudgets(DEFAULT_BUDGETS, { nope: 1 } as never, true)).toThrow(/Unknown budget field/)
  })
})
