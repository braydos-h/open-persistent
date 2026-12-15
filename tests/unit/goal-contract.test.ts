import { describe, expect, it } from "vitest"
import {
  addSteering,
  boundText,
  createContract,
  DEFAULT_BUDGETS,
  markSteeringDelivered,
  pendingSteering,
  redact,
  reviseObjective,
  truncate,
  validateObjective,
  verdictIsStale,
} from "../../src/core/goal-contract.js"
import { CURRENT_SCHEMA_VERSION } from "../../src/core/types.js"

function contract(overrides: Parameters<typeof createContract>[0] extends never ? never : Partial<Parameters<typeof createContract>[0]> = {}) {
  return createContract({
    runID: "run_1",
    sessionID: "ses_1",
    projectID: "proj",
    directory: "/w",
    workspaceCanonical: "/w",
    objective: "Migrate the repository to TypeScript",
    owner: "boot-1",
    now: 1_000,
    leaseMs: 60_000,
    ...overrides,
  })
}

describe("goal contract", () => {
  it("creates a versioned contract with authoritative user constraints", () => {
    const created = contract({ constraints: ["keep the public API"], criteria: ["all tests pass"] })
    expect(created.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(created.state).toBe("DISABLED")
    expect(created.objective.revision).toBe(1)
    expect(created.constraints).toEqual(["keep the public API"])
    expect(created.criteria[0]?.source).toBe("user")
    expect(created.criteria[0]?.required).toBe(true)
    expect(created.budgets).toEqual(DEFAULT_BUDGETS)
  })

  it("rejects an empty or oversized objective", () => {
    expect(() => validateObjective("   ")).toThrow(/objective is required/i)
    expect(() => validateObjective("x".repeat(4_001))).toThrow(/4000 characters/)
  })

  it("rejects non-finite budgets", () => {
    expect(() => contract({ budgets: { maxIterations: Number.NaN } })).toThrow(/finite/)
    expect(() => contract({ budgets: { maxIterations: 0 } })).toThrow(/greater than zero/)
  })

  it("increments the objective revision and drops a stale verdict", () => {
    const created = contract()
    const withVerdict = {
      ...created,
      verdict: {
        decision: "COMPLETE" as const,
        reason: "done",
        evidence: ["tests pass"],
        unresolved: [],
        nextActions: [],
        objectiveRevision: 1,
        workspaceFingerprint: "ws-1",
        reviewerModel: "inherit",
        at: 1_500,
      },
    }
    expect(verdictIsStale(withVerdict.verdict, withVerdict, "ws-1")).toBe(false)
    const revised = reviseObjective(withVerdict, "Migrate to TypeScript and add tests", 2_000)
    expect(revised.objective.revision).toBe(2)
    expect(revised.verdict).toBeUndefined()
    expect(verdictIsStale(revised.verdict, revised, "ws-1")).toBe(true)
  })

  it("invalidates a verdict when the workspace changed", () => {
    const created = contract()
    const withVerdict = {
      ...created,
      verdict: {
        decision: "COMPLETE" as const,
        reason: "done",
        evidence: ["tests pass"],
        unresolved: [],
        nextActions: [],
        objectiveRevision: 1,
        workspaceFingerprint: "ws-1",
        reviewerModel: "inherit",
        at: 1_500,
      },
    }
    expect(verdictIsStale(withVerdict.verdict, withVerdict, "ws-2")).toBe(true)
  })

  it("records steering and marks it delivered", () => {
    const created = contract()
    const steered = addSteering(created, "prefer the smaller diff", 2_000, "msg_1")
    expect(pendingSteering(steered)).toHaveLength(1)
    const delivered = markSteeringDelivered(steered, pendingSteering(steered).map((note) => note.id), 2_500)
    expect(pendingSteering(delivered)).toHaveLength(0)
    expect(delivered.steering).toHaveLength(1)
  })

  it("redacts credentials", () => {
    const text = "key sk-abcdefghijklmnopqrstuvwxyz123456 and api_key=supersecretvalue"
    const redacted = redact(text)
    expect(redacted).not.toContain("abcdefghijklmnopqrstuvwxyz123456")
    expect(redacted).not.toContain("supersecretvalue")
    expect(redacted).toContain("[redacted]")
  })

  it("bounds long text without losing both ends", () => {
    const text = `${"a".repeat(5_000)}TAIL`
    const bounded = boundText(text, 1_000)
    expect(bounded.length).toBeLessThan(1_100)
    expect(bounded).toContain("TAIL")
    expect(truncate("  a   b  ", 10)).toBe("a b")
  })
})
