import { describe, expect, it } from "vitest"
import { renderCompact, renderHistory, renderStatus, stateLabel } from "../../src/plugin/rpc.js"
import { createContract, transition } from "../../src/core/goal-contract.js"
import type { Checkpoint } from "../../src/core/types.js"

const contract = createContract({
  runID: "run_status",
  sessionID: "ses_1",
  projectID: "p",
  directory: "/w",
  workspaceCanonical: "/w",
  objective: "Migrate the repository to TypeScript",
  constraints: ["keep the public API"],
  criteria: ["tests pass", "typecheck passes"],
  owner: "boot",
  now: 1_000,
  leaseMs: 60_000,
  budgets: { maxTotalTokens: 1_000_000, maxIterations: 100 },
})

describe("status rendering", () => {
  it("renders the target status block", () => {
    const running = transition(contract, "EXECUTING", "started", 2_000)
    const text = renderStatus(running, 2_000 + 5_040_000)
    expect(text).toContain("∞ Persistent Mode")
    expect(text).toContain("Objective: Migrate the repository to TypeScript")
    expect(text).toContain("State: Executing")
    expect(text).toContain("Elapsed: 01h 24m")
    expect(text).toContain("Iterations: 0/100")
    expect(text).toContain("Budget: 0%")
    expect(text).toContain("Criteria: 0/2 met")
    expect(text).toContain("Run: run_status")
  })

  it("shows waits and the stop reason", () => {
    const resting = {
      ...transition(contract, "RESTING", "waiting", 2_000),
      waits: [{ id: "f", kind: "file" as const, path: "build/status.json", recursive: false, debounceMs: 0, reason: "build changed" }],
      stopReason: { code: "paused" as const, message: "resting", at: 2_000 },
    }
    const text = renderStatus(resting, 3_000)
    expect(text).toContain("Waiting for:")
    expect(text).toContain("build changed")
    expect(text).toContain("Stop: paused")
    expect(stateLabel("PAUSED")).toBe("Paused")
    expect(stateLabel("EXECUTING")).toBe("Executing")
  })

  it("renders a compact line from a partial summary without throwing", () => {
    const partial = { state: "EXECUTING" } as unknown as Parameters<typeof renderCompact>[0]
    expect(renderCompact(partial)).toContain("Executing")
    expect(renderCompact(partial)).toContain("iter 0")
  })

  it("renders a compact line and checkpoint history", () => {
    const running = transition(contract, "EXECUTING", "started", 2_000)
    const compact = renderCompact(running)
    expect(compact).toContain("∞ Executing")
    expect(compact).toContain("iter 0")
    expect(renderHistory([])).toBe("No checkpoints yet.")
    const checkpoint: Checkpoint = {
      seq: 3,
      at: 2_000,
      objectiveRevision: 1,
      phase: "EXECUTING",
      objective: contract.objective.current,
      constraints: contract.constraints,
      completed: ["edit src/a.ts"],
      outstanding: ["c2: typecheck passes"],
      decisions: [],
      modifiedFiles: ["src/a.ts"],
      testResults: ["test: fail (exit 1)"],
      knownFailures: ["test fail"],
      blockers: [],
      nextActions: ["fix the type error"],
      usage: contract.usage,
      iteration: 2,
    }
    const history = renderHistory([checkpoint])
    expect(history).toContain("#3")
    expect(history).toContain("outstanding: c2")
    expect(history).toContain("failures: test fail")
  })
})
