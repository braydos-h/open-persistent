import { describe, expect, it } from "vitest"
import { createContract, reviseObjective } from "../../src/core/goal-contract.js"
import { createHarness } from "../../src/testing/index.js"
import {
  addTasks,
  completeTask,
  fileConflicts,
  readyTasks,
  startTask,
  validateTaskGraph,
} from "../../src/goals/task-graph.js"
import {
  completeActiveTask,
  createInitialPlan,
  planProgress,
  replanForObjectiveRevision,
  updatePlanFromReview,
} from "../../src/goals/planner.js"
import { detectRequirementConflicts, detectScopeCreep } from "../../src/goals/criteria.js"
import {
  evaluateStopConditions,
  recordAssumption,
  recordDecision,
  recordFailedApproach,
  scopeCreepFor,
  toPersistentState,
} from "../../src/goals/manager.js"
import { evaluateImprovement } from "../../src/verification/improvement.js"
import { parseVerdict } from "../../src/verification/reviewer.js"
import { RUN_STATES } from "../../src/core/types.js"

function base(overrides: Partial<Parameters<typeof createContract>[0]> = {}) {
  return createContract({
    runID: "run_goals",
    sessionID: "ses_goals",
    projectID: "p",
    directory: "/workspace",
    workspaceCanonical: "/workspace",
    objective: "Migrate the auth system and add tests",
    constraints: ["keep the public API"],
    criteria: ["login works", "tests pass"],
    owner: "boot-1",
    now: 1_000,
    leaseMs: 60_000,
    ...overrides,
  })
}

describe("required state machine and goal contract", () => {
  it("contains every required lifecycle state", () => {
    for (const state of [
      "DISABLED",
      "INITIALIZING",
      "PLANNING",
      "EXECUTING",
      "VERIFYING",
      "REVIEWING",
      "REFINING",
      "RESTING",
      "RETRYING",
      "WAITING_FOR_USER",
      "WAITING_FOR_APPROVAL",
      "BLOCKED",
      "PAUSED",
      "RECOVERING",
      "COMPLETED",
      "FAILED",
      "CANCELLED",
    ])
      expect(RUN_STATES).toContain(state)
  })

  it("creates a structured goal record with an initial dependency plan, assumptions and stopping conditions", () => {
    const contract = base({
      expectedOutcome: "auth rebuilt",
      secondaryObjectives: ["keep docs current"],
      assumptions: ["the database is reachable"],
      stopConditions: [{ id: "s1", kind: "iterations", max: 5, reason: "stop after 5" }],
    })
    expect(contract.enabled).toBe(false)
    expect(contract.state).toBe("DISABLED")
    expect(contract.expectedOutcome).toBe("auth rebuilt")
    expect(contract.secondaryObjectives).toEqual(["keep docs current"])
    expect(contract.assumptions[0]?.text).toBe("the database is reachable")
    expect(contract.stopConditions[0]?.kind).toBe("iterations")
    expect(contract.tasks.length).toBeGreaterThanOrEqual(5)
    expect(validateTaskGraph(contract.tasks)).toEqual([])
    expect(contract.plan.revision).toBe(1)
    expect(contract.plan.activeTaskID).toBe(readyTasks(contract.tasks)[0]?.id)
    const state = toPersistentState(contract)
    expect(state.runId).toBe("run_goals")
    expect(state.plan.length).toBe(contract.tasks.length)
    expect(state.completionCriteria).toEqual(["login works", "tests pass"])
    expect(state.stoppingConditions).toHaveLength(1)
  })

  it("records assumptions, decisions, failed approaches and goal history", () => {
    let contract = base()
    contract = recordAssumption(contract, "the auth store is SQL-backed", "user", 2_000)
    contract = recordDecision(contract, "use a repository abstraction", "system", 3_000, "keeps tests isolated")
    contract = recordFailedApproach(contract, "rewrite handlers first", "broke callers", "sig1", 4_000)
    contract = recordFailedApproach(contract, "rewrite handlers first", "still broke callers", "sig1", 5_000)
    expect(contract.assumptions).toHaveLength(1)
    expect(contract.decisions[0]?.rationale).toBe("keeps tests isolated")
    expect(contract.failedApproaches[0]?.attempts).toBe(2)
    const revised = reviseObjective(contract, "Migrate auth and add unit + integration tests", 6_000, "user", "expanded scope")
    expect(revised.goalHistory).toHaveLength(2)
    expect(revised.plan.revision).toBe(2)
    expect(revised.tasks.some((task) => task.title.includes("Revalidate"))).toBe(true)
  })
})

describe("task graph and planner", () => {
  it("orders tasks by dependency and priority and detects cycles", () => {
    const now = 10
    const plan = createInitialPlan({
      objective: "do work",
      criteria: [{ id: "c1", text: "a works" }],
      now,
    })
    expect(validateTaskGraph(plan.tasks)).toEqual([])
    const ready = readyTasks(plan.tasks)
    expect(ready).toHaveLength(1)
    expect(ready[0]?.kind).toBe("research")
    let tasks = startTask(plan.tasks, ready[0]!.id, now)
    tasks = completeTask(tasks, ready[0]!.id, now + 1, "done")
    const next = readyTasks(tasks)
    expect(next.length).toBeGreaterThan(0)
    expect(next[0]?.kind).toBe("implementation")

    const cyclic = addTasks(
      [
        {
          id: "a",
          title: "a",
          status: "pending",
          priority: 1,
          dependencies: [],
          createdBy: "system",
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      [{ title: "b", dependencies: ["missing"] }],
      now,
    )
    expect(cyclic.tasks.some((task) => task.title === "b")).toBe(false)
    expect(cyclic.rejected.join(" ")).toMatch(/missing task/)
    expect(validateTaskGraph([
      { id: "x", title: "x", status: "pending", priority: 1, dependencies: ["y"], createdBy: "system", attempts: 0, createdAt: 1, updatedAt: 1 },
      { id: "y", title: "y", status: "pending", priority: 1, dependencies: ["x"], createdBy: "system", attempts: 0, createdAt: 1, updatedAt: 1 },
    ]).some((problem) => problem.code === "cycle")).toBe(true)
  })

  it("updates plans from review feedback, deduplicates tasks and re-opens verification on regression", () => {
    const plan = createInitialPlan({ objective: "fix login", criteria: [{ id: "c1", text: "login works" }], now: 1 })
    let tasks = plan.tasks
    const active = plan.plan.activeTaskID!
    tasks = startTask(tasks, active, 2)
    const completed = completeActiveTask(plan.plan, tasks, 3, "inspected", "ws1")
    expect(completed.plan.activeTaskID).toBeUndefined()
    let next = { plan: completed.plan, tasks: completed.tasks }
    next = updatePlanFromReview(
      next.plan,
      next.tasks,
      {
        decision: "COMPLETE",
        reason: "done",
        evidence: ["tests pass"],
        unresolved: [],
        nextActions: ["add an edge-case test"],
        improvements: ["handle expired sessions"],
        qualityScore: 0.8,
        objectiveRevision: 1,
        workspaceFingerprint: "ws1",
        reviewerModel: "inherit",
        at: 4,
      },
      1,
      4,
    )
    expect(next.tasks.some((task) => task.title === "add an edge-case test")).toBe(true)
    expect(next.tasks.some((task) => task.title === "handle expired sessions")).toBe(true)
    const again = updatePlanFromReview(next.plan, next.tasks, next.tasks.length > 0 ? {
      decision: "CONTINUE",
      reason: "again",
      evidence: [],
      unresolved: [],
      nextActions: ["add an edge-case test"],
      objectiveRevision: 1,
      workspaceFingerprint: "ws2",
      reviewerModel: "inherit",
      at: 5,
    } : undefined, 1, 5)
    expect(again.tasks.filter((task) => task.title === "add an edge-case test")).toHaveLength(1)
    const regressed = updatePlanFromReview(next.plan, next.tasks, undefined, 1, 6, { regression: "test" })
    expect(regressed.tasks.some((task) => task.kind === "verification" && task.status === "pending")).toBe(true)
    expect(planProgress(regressed.tasks).remaining).toBeGreaterThan(0)
  })

  it("replans on objective revisions, preserves completed work but flags revalidation", () => {
    const plan = createInitialPlan({ objective: "first", criteria: [{ id: "c1", text: "one" }], now: 1 })
    let tasks = plan.tasks
    const research = plan.plan.activeTaskID!
    tasks = completeTask(tasks, research, 2, "done")
    const replanned = replanForObjectiveRevision(plan.plan, tasks, 2, 3)
    const preserved = replanned.tasks.find((task) => task.id === research)!
    expect(preserved.status).toBe("completed")
    expect(preserved.revalidationRequired).toBe(true)
    expect(replanned.plan.revision).toBe(2)
    expect(replanned.tasks.some((task) => task.kind === "revalidation")).toBe(true)
  })

  it("detects file conflicts between parallel tasks", () => {
    const tasks = [
      { id: "a", title: "a", status: "in_progress", priority: 1, dependencies: [], files: ["src/auth"], createdBy: "system", attempts: 1, createdAt: 1, updatedAt: 1 },
      { id: "b", title: "b", status: "pending", priority: 1, dependencies: [], files: ["src/auth/login.ts"], createdBy: "system", attempts: 0, createdAt: 1, updatedAt: 1 },
    ] as const
    expect(fileConflicts(tasks)).toHaveLength(1)
  })
})

describe("goal conflicts, scope creep and stopping conditions", () => {
  it("detects contradictory requirements and refuses a conflicting start", async () => {
    expect(
      detectRequirementConflicts({
        objective: "Update config",
        constraints: ["must keep the public API"],
        criteria: ["must not keep the public API"],
      }),
    ).not.toHaveLength(0)
    const h = createHarness()
    h.host.createSession("ses_1")
    const started = await h.controller.start("ses_1", {
      objective: "Do work",
      constraints: ["must keep the public API"],
      criteria: ["must not keep the public API"],
    })
    expect(started.ok).toBe(false)
    expect(started.message).toMatch(/Conflicting requirements/)
    await h.dispose()
  })

  it("detects scope creep from unrelated model tasks", () => {
    const contract = base({ objective: "fix login validation", criteria: ["login works"] })
    const after = {
      ...contract,
      tasks: [
        ...contract.tasks,
        {
          ...contract.tasks[0]!,
          id: "tmodel",
          title: "Rewrite the unrelated billing system",
          createdBy: "model" as const,
          dependencies: [],
        },
      ],
    }
    expect(detectScopeCreep(
      { objective: contract.objective.current, criteria: ["login works"], constraints: [] },
      {
        objective: contract.objective.current,
        criteria: ["login works"],
        constraints: [],
        tasks: after.tasks,
      },
    ).join(" ")).toMatch(/exceed scope/)
    expect(scopeCreepFor(contract, after).join(" ")).toMatch(/exceed scope/)
  })

  it("evaluates time, iteration and file stopping conditions", async () => {
    const contract = {
      ...base(),
      iteration: 3,
      stopConditions: [
        { id: "i", kind: "iterations" as const, max: 2, reason: "iteration cap" },
        { id: "f", kind: "file-exists" as const, path: "done.flag", reason: "flag exists" },
      ],
    }
    expect((await evaluateStopConditions(contract, contract.createdAt + 1000)).stopCondition?.id).toBe("i")
    const fileStop = await evaluateStopConditions(
      { ...contract, iteration: 0, stopConditions: [{ id: "f", kind: "file-exists", path: "done.flag", reason: "flag exists" }] },
      contract.createdAt + 1000,
      () => true,
    )
    expect(fileStop.stopCondition?.id).toBe("f")
  })
})

describe("reviewer verdict extensions and improvement loop", () => {
  it("parses optional improvements, quality score, assumptions and tasks", () => {
    const parsed = parseVerdict(
      JSON.stringify({
        decision: "COMPLETE",
        reason: "core is verified",
        evidence: ["tests pass"],
        improvements: ["add a regression test"],
        quality_score: 0.8,
        assumptions: ["production uses the same schema"],
        tasks: [{ title: "add regression test", priority: 7, depends_on: [] }],
      }),
    )
    expect(parsed?.improvements).toEqual(["add a regression test"])
    expect(parsed?.qualityScore).toBe(0.8)
    expect(parsed?.assumptions).toEqual(["production uses the same schema"])
    expect(parsed?.tasks?.[0]?.title).toBe("add regression test")
    expect(parseVerdict('{"decision":"COMPLETE","reason":"x","evidence":["e"],"quality_score":2}')).toBeUndefined()
  })

  it("stops refining on diminishing returns or max iterations", () => {
    const verdict = {
      decision: "COMPLETE" as const,
      reason: "done",
      evidence: ["tests pass"],
      unresolved: [],
      nextActions: [],
      improvements: ["polish"],
      qualityScore: 0.8,
      objectiveRevision: 1,
      workspaceFingerprint: "ws",
      reviewerModel: "inherit",
      at: 1,
    }
    const first = evaluateImprovement({ iteration: 0, scores: [], diminishingReturns: false, lastImprovements: [] }, { verdict, maxIterations: 2, currentFingerprint: "a" })
    expect(first.refine).toBe(true)
    expect(first.state.iteration).toBe(1)
    const plateau = evaluateImprovement(
      { iteration: 1, scores: [0.8, 0.8, 0.8], bestScore: 0.8, diminishingReturns: false, lastImprovements: ["polish"] },
      { verdict, maxIterations: 5, currentFingerprint: "b" },
    )
    expect(plateau.refine).toBe(false)
    expect(plateau.state.diminishingReturns).toBe(true)
    const lower = evaluateImprovement(
      { iteration: 1, scores: [0.9], bestScore: 0.9, diminishingReturns: false, lastImprovements: [] },
      { verdict: { ...verdict, qualityScore: 0.5 }, maxIterations: 5, currentFingerprint: "c" },
    )
    expect(lower.refine).toBe(false)
    expect(lower.revertRecommended).toBe(true)
    const capped = evaluateImprovement({ iteration: 2, scores: [], diminishingReturns: false, lastImprovements: [] }, { verdict, maxIterations: 2, currentFingerprint: "d" })
    expect(capped.refine).toBe(false)
  })

  it("runs a refinement round before completing", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    let call = 0
    h.host.reviewer = () => {
      call++
      if (call === 1)
        return JSON.stringify({
          decision: "COMPLETE",
          reason: "verified, with one improvement",
          evidence: ["tests pass"],
          improvements: ["handle an expired session"],
          quality_score: 0.8,
        })
      return JSON.stringify({ decision: "COMPLETE", reason: "all verified", evidence: ["tests pass"], quality_score: 0.95 })
    }
    await h.controller.start("ses_1", { objective: "Fix auth", checks: [] })
    const first = await h.turn("ses_1", {
      tools: [{ tool: "edit", ok: true, signature: "edit:1" }],
      files: ["src/auth.ts"],
    })
    expect(first.action).toBe("admitted")
    const refining = await h.controller.status("ses_1")
    expect(refining?.improvement.iteration).toBe(1)
    expect(refining?.state).toBe("EXECUTING")
    expect(h.host.admitted.at(-1)?.text).toMatch(/Refinement/)
    const second = await h.turn("ses_1", {
      tools: [{ tool: "edit", ok: true, signature: "edit:2" }],
      files: ["src/auth.ts"],
    })
    expect(second.action).toBe("completed")
    expect((await h.controller.status("ses_1"))?.decisions.some((decision) => /verified/.test(decision.text))).toBe(true)
    await h.dispose()
  })
})
