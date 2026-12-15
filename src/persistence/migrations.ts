import type { GoalContract, PlanState, Task } from "../core/types.js"
import { CURRENT_SCHEMA_VERSION, EMPTY_PROGRESS } from "../core/types.js"
import { isRunState } from "../core/state-machine.js"
import { DEFAULT_BUDGETS, DEFAULT_VERIFICATION, EMPTY_USAGE } from "../core/goal-contract.js"
import { createInitialPlan } from "../goals/planner.js"

/**
 * Versioned persistence schema.
 *
 * `CURRENT_SCHEMA_VERSION` is bumped whenever the stored shape changes; `migrateContract` upgrades
 * older records in place. A record that cannot be understood is rejected (returns `undefined`)
 * rather than guessed at, so a corrupt entry can never drive a live run.
 */
export { CURRENT_SCHEMA_VERSION }

export interface Migration {
  readonly from: number
  readonly to: number
  readonly describe: string
  apply(raw: Record<string, unknown>): Record<string, unknown>
}

const MIGRATIONS: readonly Migration[] = [
  {
    from: 1,
    to: 2,
    describe: "add progress bookkeeping, denied-command cache and reviewer configuration",
    apply(raw) {
      const next = { ...raw }
      if (!next["progress"]) next["progress"] = EMPTY_PROGRESS
      if (!Array.isArray(next["deniedCommands"])) next["deniedCommands"] = []
      if (!next["reviewer"]) next["reviewer"] = { model: "inherit", retries: 2, readOnly: true }
      if (typeof next["checkpointCount"] !== "number") next["checkpointCount"] = 0
      if (typeof next["strategyAttempts"] !== "number") next["strategyAttempts"] = 0
      return next
    },
  },
  {
    from: 2,
    to: 3,
    describe: "add the control-epoch fence and admission tracking",
    apply(raw) {
      const next = { ...raw }
      if (typeof next["controlEpoch"] !== "number" || !Number.isFinite(next["controlEpoch"])) next["controlEpoch"] = 0
      return next
    },
  },
  {
    from: 3,
    to: 4,
    describe: "add canonical lifecycle state names, plan/task graph, goal memory, retries, subagents and observability",
    apply(raw) {
      const next: Record<string, unknown> = { ...raw }
      const legacyState = next["state"]
      if (legacyState === "RUNNING") next["state"] = "EXECUTING"
      else if (legacyState === "WAITING_FOR_INPUT") next["state"] = "WAITING_FOR_USER"
      else if (legacyState === "CREATED") next["state"] = "DISABLED"
      else if (legacyState === "BUDGET_EXHAUSTED") {
        next["state"] = "PAUSED"
        if (!next["stopReason"]) {
          const at = typeof next["updatedAt"] === "number" ? next["updatedAt"] : Date.now()
          next["stopReason"] = { code: "budget_exhausted", message: "budget exhausted", at }
        }
      }
      const state = next["state"]
      if (next["enabled"] === undefined) next["enabled"] = state !== "DISABLED"
      if (next["secondaryObjectives"] === undefined) next["secondaryObjectives"] = []
      if (next["assumptions"] === undefined) next["assumptions"] = []
      if (next["decisions"] === undefined) next["decisions"] = []
      if (next["failedApproaches"] === undefined) next["failedApproaches"] = []
      if (next["verificationResults"] === undefined) next["verificationResults"] = []
      if (next["stopConditions"] === undefined) next["stopConditions"] = []
      if (next["pendingFeedback"] === undefined) next["pendingFeedback"] = []
      if (next["pendingEvents"] === undefined) next["pendingEvents"] = []
      if (next["retry"] === undefined) next["retry"] = { attempts: 0, consecutiveFailures: 0, totalRetries: 0 }
      if (next["circuit"] === undefined) next["circuit"] = { state: "closed", failures: 0 }
      if (next["improvement"] === undefined)
        next["improvement"] = { iteration: 0, scores: [], diminishingReturns: false, lastImprovements: [] }
      if (next["subagents"] === undefined) next["subagents"] = []
      if (next["audit"] === undefined) next["audit"] = []
      if (next["notifications"] === undefined) next["notifications"] = []
      if (next["contextSummary"] === undefined) next["contextSummary"] = ""
      if (typeof next["contextUpdatedAt"] !== "number")
        next["contextUpdatedAt"] = typeof next["updatedAt"] === "number" ? next["updatedAt"] : Date.now()
      if (typeof next["lastProgressAt"] !== "number")
        next["lastProgressAt"] = typeof next["updatedAt"] === "number" ? next["updatedAt"] : Date.now()
      if (next["goalHistory"] === undefined) {
        const objective = isRecord(next["objective"]) ? next["objective"] : {}
        next["goalHistory"] = [
          {
            version: 1,
            at: typeof next["createdAt"] === "number" ? next["createdAt"] : Date.now(),
            objectiveRevision: typeof objective["revision"] === "number" ? objective["revision"] : 1,
            objective: typeof objective["current"] === "string" ? objective["current"] : "",
            constraints: Array.isArray(next["constraints"]) ? next["constraints"] : [],
            criteria: Array.isArray(next["criteria"])
              ? (next["criteria"] as Array<Record<string, unknown>>).map((item) => `${String(item["id"])}:${item["required"] ? "required" : "optional"}:${String(item["text"])}`)
              : [],
            reason: "migrated from schema 3",
            by: "system",
          },
        ]
      }
      if (!Array.isArray(next["tasks"]) || !isRecord(next["plan"])) {
        const objective = isRecord(next["objective"]) && typeof next["objective"]["current"] === "string" ? next["objective"]["current"] : ""
        const criteria = Array.isArray(next["criteria"])
          ? (next["criteria"] as Array<Record<string, unknown>>).map((item, index) => ({
              id: typeof item["id"] === "string" ? item["id"] : `c${index + 1}`,
              text: typeof item["text"] === "string" ? item["text"] : "",
            }))
          : []
        const plan = createInitialPlan({
          objective,
          criteria,
          constraints: Array.isArray(next["constraints"]) ? (next["constraints"] as string[]) : [],
          now: typeof next["createdAt"] === "number" ? next["createdAt"] : Date.now(),
        })
        next["tasks"] = plan.tasks
        next["plan"] = plan.plan
      }
      return next
    },
  },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

const LEGACY_PHASES: Readonly<Record<string, string>> = {
  RUNNING: "EXECUTING",
  WAITING_FOR_INPUT: "WAITING_FOR_USER",
  CREATED: "DISABLED",
  BUDGET_EXHAUSTED: "PAUSED",
}

function normalizeStoredState(value: unknown): unknown {
  return typeof value === "string" ? (LEGACY_PHASES[value] ?? value) : value
}

/** Structural validation. Returns `undefined` for anything that is not a usable contract. */
export function validateContract(raw: unknown): GoalContract | undefined {
  if (!isRecord(raw)) return undefined
  const requiredStrings = ["runID", "sessionID", "projectID", "directory", "workspaceCanonical"] as const
  for (const key of requiredStrings) if (typeof raw[key] !== "string" || raw[key] === "") return undefined
  if (typeof raw["schemaVersion"] !== "number") return undefined
  const state = normalizeStoredState(raw["state"])
  if (!isRunState(state)) return undefined
  const objective = raw["objective"]
  if (!isRecord(objective)) return undefined
  if (typeof objective["current"] !== "string" || typeof objective["original"] !== "string") return undefined
  if (typeof objective["revision"] !== "number") return undefined
  if (!Array.isArray(objective["revisions"])) return undefined
  const lease = raw["lease"]
  if (!isRecord(lease) || typeof lease["owner"] !== "string" || typeof lease["expiresAt"] !== "number") return undefined

  const contract = raw as unknown as GoalContract
  const { admission: rawAdmission, ...withoutAdmission } = contract
  const admission =
    isRecord(rawAdmission) &&
    typeof rawAdmission["opID"] === "string" &&
    typeof rawAdmission["objectiveRevision"] === "number" &&
    typeof rawAdmission["controlEpoch"] === "number"
      ? (rawAdmission as unknown as GoalContract["admission"])
      : undefined
  const now = finiteNumber(contract.updatedAt, finiteNumber(contract.createdAt, 0))
  const criteria = Array.isArray(contract.criteria) ? contract.criteria : []
  const planFallback =
    isRecord(contract.plan) && typeof contract.plan.revision === "number"
      ? (contract.plan as PlanState)
      : ({ revision: 0, versions: [], updatedAt: now } satisfies PlanState)
  const tasks = Array.isArray(contract.tasks) ? (contract.tasks as Task[]) : []
  const checkpoint =
    isRecord(contract.checkpoint) && typeof contract.checkpoint === "object"
      ? {
          ...contract.checkpoint,
          phase: isRunState(normalizeStoredState(contract.checkpoint.phase))
            ? (normalizeStoredState(contract.checkpoint.phase) as GoalContract["state"])
            : (state as GoalContract["state"]),
        }
      : undefined
  // Fill anything a migration may legitimately have left out, without inventing semantics.
  return {
    ...withoutAdmission,
    state: state as GoalContract["state"],
    enabled: contract.enabled !== false && state !== "DISABLED",
    ...(contract.expectedOutcome ? { expectedOutcome: contract.expectedOutcome } : {}),
    secondaryObjectives: Array.isArray(contract.secondaryObjectives) ? contract.secondaryObjectives : [],
    constraints: Array.isArray(contract.constraints) ? contract.constraints : [],
    criteria,
    verification: { ...DEFAULT_VERIFICATION, ...(contract.verification ?? {}) },
    budgets: { ...DEFAULT_BUDGETS, ...(contract.budgets ?? {}) },
    usage: { ...EMPTY_USAGE, ...(contract.usage ?? {}) },
    plan: planFallback,
    tasks,
    assumptions: Array.isArray(contract.assumptions) ? contract.assumptions : [],
    decisions: Array.isArray(contract.decisions) ? contract.decisions : [],
    failedApproaches: Array.isArray(contract.failedApproaches) ? contract.failedApproaches : [],
    verificationResults: Array.isArray(contract.verificationResults) ? contract.verificationResults : [],
    stopConditions: Array.isArray(contract.stopConditions) ? contract.stopConditions : [],
    pendingFeedback: Array.isArray(contract.pendingFeedback) ? contract.pendingFeedback : [],
    pendingEvents: Array.isArray(contract.pendingEvents) ? contract.pendingEvents : [],
    goalHistory: Array.isArray(contract.goalHistory) ? contract.goalHistory : [],
    retry: isRecord(contract.retry)
      ? {
          attempts: finiteNumber(contract.retry.attempts, 0),
          consecutiveFailures: finiteNumber(contract.retry.consecutiveFailures, 0),
          totalRetries: finiteNumber(contract.retry.totalRetries, 0),
          ...(contract.retry.nextAt !== undefined ? { nextAt: contract.retry.nextAt } : {}),
          ...(contract.retry.lastError !== undefined ? { lastError: contract.retry.lastError } : {}),
          ...(contract.retry.lastKind !== undefined ? { lastKind: contract.retry.lastKind } : {}),
        }
      : { attempts: 0, consecutiveFailures: 0, totalRetries: 0 },
    circuit: isRecord(contract.circuit)
      ? {
          state: contract.circuit.state === "open" || contract.circuit.state === "half-open" ? contract.circuit.state : "closed",
          failures: finiteNumber(contract.circuit.failures, 0),
          ...(contract.circuit.openedAt !== undefined ? { openedAt: contract.circuit.openedAt } : {}),
          ...(contract.circuit.openUntil !== undefined ? { openUntil: contract.circuit.openUntil } : {}),
        }
      : { state: "closed", failures: 0 },
    improvement: isRecord(contract.improvement)
      ? {
          iteration: finiteNumber(contract.improvement.iteration, 0),
          ...(contract.improvement.bestScore !== undefined ? { bestScore: contract.improvement.bestScore } : {}),
          scores: Array.isArray(contract.improvement.scores) ? contract.improvement.scores : [],
          diminishingReturns: contract.improvement.diminishingReturns === true,
          lastImprovements: Array.isArray(contract.improvement.lastImprovements) ? contract.improvement.lastImprovements : [],
          ...(contract.improvement.lastReviewFingerprint
            ? { lastReviewFingerprint: contract.improvement.lastReviewFingerprint }
            : {}),
        }
      : { iteration: 0, scores: [], diminishingReturns: false, lastImprovements: [] },
    subagents: Array.isArray(contract.subagents) ? contract.subagents : [],
    audit: Array.isArray(contract.audit) ? contract.audit : [],
    notifications: Array.isArray(contract.notifications) ? contract.notifications : [],
    contextSummary: typeof contract.contextSummary === "string" ? contract.contextSummary : "",
    ...(contract.contextFingerprint !== undefined ? { contextFingerprint: contract.contextFingerprint } : {}),
    contextUpdatedAt: finiteNumber(contract.contextUpdatedAt, now),
    lastProgressAt: finiteNumber(contract.lastProgressAt, finiteNumber(contract.createdAt, now)),
    ...(checkpoint ? { checkpoint } : {}),
    waits: Array.isArray(contract.waits) ? contract.waits : [],
    approvals: Array.isArray(contract.approvals) ? contract.approvals : [],
    steering: Array.isArray(contract.steering) ? contract.steering : [],
    history: Array.isArray(contract.history) ? contract.history : [],
    progress: contract.progress ?? EMPTY_PROGRESS,
    deniedCommands: Array.isArray(contract.deniedCommands) ? contract.deniedCommands : [],
    controlEpoch: typeof contract.controlEpoch === "number" && Number.isFinite(contract.controlEpoch) ? contract.controlEpoch : 0,
    ...(admission ? { admission } : {}),
    reviewer: contract.reviewer ?? { model: "inherit", retries: 2, readOnly: true },
    checkpointCount: typeof contract.checkpointCount === "number" ? contract.checkpointCount : 0,
    iteration: typeof contract.iteration === "number" ? contract.iteration : 0,
    consecutiveFailures: typeof contract.consecutiveFailures === "number" ? contract.consecutiveFailures : 0,
    stalledIterations: typeof contract.stalledIterations === "number" ? contract.stalledIterations : 0,
    strategyAttempts: typeof contract.strategyAttempts === "number" ? contract.strategyAttempts : 0,
    autoResumeAfterRestart: contract.autoResumeAfterRestart === true,
  }
}

/** Upgrade a stored record to {@link CURRENT_SCHEMA_VERSION}. */
export function migrateContract(raw: unknown): GoalContract | undefined {
  if (!isRecord(raw)) return undefined
  let version = typeof raw["schemaVersion"] === "number" ? raw["schemaVersion"] : 0
  let current: Record<string, unknown> = { ...raw }
  if (version < 1) version = 1 // records written before versioning
  if (version > CURRENT_SCHEMA_VERSION) {
    // A newer plugin wrote this record. Refuse to drive it rather than misinterpret it.
    return undefined
  }
  while (version < CURRENT_SCHEMA_VERSION) {
    const migration = MIGRATIONS.find((candidate) => candidate.from === version)
    if (!migration) return undefined
    current = migration.apply(current)
    version = migration.to
    current["schemaVersion"] = version
  }
  return validateContract(current)
}

export function migrations(): readonly Migration[] {
  return MIGRATIONS
}
