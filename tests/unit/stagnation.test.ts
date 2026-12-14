import { describe, expect, it } from "vitest"
import { detectStagnation, fingerprintEvidence, hash, normalise, type RoundEvidence } from "../../src/progress/stagnation.js"
import { EMPTY_PROGRESS } from "../../src/core/types.js"

function evidence(overrides: Partial<RoundEvidence> = {}): RoundEvidence {
  return {
    toolOutcomes: [],
    checkResults: [],
    changedFiles: [],
    workspaceFingerprint: "ws-1",
    resolvedErrors: [],
    newFindings: [],
    ...overrides,
  }
}

describe("stagnation detection", () => {
  it("does not flag a round that changed files and used tools", () => {
    const report = detectStagnation(
      EMPTY_PROGRESS,
      evidence({ toolOutcomes: [{ tool: "edit", ok: true, signature: "edit:a" }], changedFiles: ["a.ts"] }),
      0,
      { maxStalledIterations: 3, maxStrategyAttempts: 2 },
    )
    expect(report.stalled).toBe(false)
    expect(report.strategy).toBe("none")
  })

  it("flags a round with no tool calls", () => {
    const report = detectStagnation(EMPTY_PROGRESS, evidence(), 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    expect(report.stalled).toBe(true)
    expect(report.reasons.join(" ")).toMatch(/no tools/)
    expect(report.strategy).toBe("alternative")
  })

  it("escalates from alternative to reassess to pause", () => {
    const round = evidence()
    expect(detectStagnation(EMPTY_PROGRESS, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 1 }).strategy).toBe("alternative")
    expect(detectStagnation(EMPTY_PROGRESS, round, 1, { maxStalledIterations: 3, maxStrategyAttempts: 1 }).strategy).toBe("reassess")
    expect(detectStagnation(EMPTY_PROGRESS, round, 2, { maxStalledIterations: 3, maxStrategyAttempts: 1 }).strategy).toBe("pause")
  })

  it("recognises research progress that does not touch files", () => {
    const report = detectStagnation(
      EMPTY_PROGRESS,
      evidence({ toolOutcomes: [{ tool: "grep", ok: true, signature: "grep:x" }], newFindings: ["the parser lives in src/parse.ts"] }),
      0,
      { maxStalledIterations: 3, maxStrategyAttempts: 2 },
    )
    expect(report.stalled).toBe(false)
  })

  it("detects an identical round repeating", () => {
    const round = evidence({ toolOutcomes: [{ tool: "edit", ok: true, signature: "edit:a" }], changedFiles: ["a.ts"] })
    const first = detectStagnation(EMPTY_PROGRESS, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    expect(first.stalled).toBe(false)
    const second = detectStagnation(first.next, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    expect(second.stalled).toBe(true)
    expect(second.reasons.join(" ")).toMatch(/same observable evidence/)
  })

  it("detects the same failure repeating three times", () => {
    const round = evidence({
      toolOutcomes: [{ tool: "bash", ok: false, signature: "bash:pytest", error: "2 tests failed" }],
    })
    let record = EMPTY_PROGRESS
    for (let i = 0; i < 3; i++) {
      const report = detectStagnation(record, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
      record = report.next
      if (i === 2) expect(report.reasons.join(" ")).toMatch(/same failure repeated/)
    }
  })

  it("detects repeated ineffective tool calls", () => {
    const round = evidence({ toolOutcomes: [{ tool: "bash", ok: false, signature: "bash:same", error: "boom" }] })
    let record = EMPTY_PROGRESS
    let report = detectStagnation(record, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    record = report.next
    report = detectStagnation(record, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    record = report.next
    report = detectStagnation(record, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    expect(report.reasons.join(" ")).toMatch(/repeated ineffective tool calls/)
  })

  it("detects a reviewer repeating the same recommendation", () => {
    const verdict = {
      decision: "CONTINUE" as const,
      reason: "the tests still fail",
      evidence: [],
      unresolved: [],
      nextActions: ["run the tests"],
      objectiveRevision: 1,
      workspaceFingerprint: "ws-1",
      reviewerModel: "inherit",
      at: 1,
    }
    const round = evidence({ toolOutcomes: [{ tool: "bash", ok: true, signature: "bash:1" }], changedFiles: ["a.ts"], verdict })
    let record = EMPTY_PROGRESS
    let report = detectStagnation(record, round, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    record = report.next
    report = detectStagnation(record, { ...round, changedFiles: ["b.ts"] }, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    record = report.next
    report = detectStagnation(record, { ...round, changedFiles: ["c.ts"] }, 0, { maxStalledIterations: 3, maxStrategyAttempts: 2 })
    expect(report.reasons.join(" ")).toMatch(/same recommendation/)
  })

  it("enforces the maxStalledIterations budget even before strategy attempts run out", () => {
    const round = evidence({
      toolOutcomes: [{ tool: "edit", ok: true, signature: "edit:a" }],
      changedFiles: [],
    })
    let record = EMPTY_PROGRESS
    let report = detectStagnation(record, { ...round, changedFiles: [] }, 0, {
      maxStalledIterations: 2,
      maxStrategyAttempts: 5,
    })
    record = report.next
    expect(report.strategy).toBe("alternative")
    report = detectStagnation(record, { ...round, changedFiles: [] }, 0, {
      maxStalledIterations: 2,
      maxStrategyAttempts: 5,
    })
    expect(report.strategy).toBe("pause")
  })

  it("produces stable fingerprints and hashes", () => {
    const a = fingerprintEvidence(evidence({ changedFiles: ["b", "a"] }))
    const b = fingerprintEvidence(evidence({ changedFiles: ["a", "b"] }))
    expect(a).toBe(b)
    expect(hash("x")).toBe(hash("x"))
    expect(normalise("  A   B ")).toBe("a b")
  })
})
