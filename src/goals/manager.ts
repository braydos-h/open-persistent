import type {
  Assumption,
  AuditEntry,
  CircuitState,
  Decision,
  FailedApproach,
  FeedbackNote,
  GoalContract,
  GoalVersion,
  ImprovementState,
  NotificationRecord,
  PendingEvent,
  PersistentState,
  PlanState,
  RetryState,
  StopCondition,
  SubagentRecord,
  Task,
  VerificationRecord,
} from "../core/types.js"
import { EMPTY_PROGRESS } from "../core/types.js"
import { redact, truncate } from "../core/goal-contract.js"
import { blockedTasks, completedTasks, pendingTasks } from "./task-graph.js"
import { contractConflicts, detectScopeCreep } from "./criteria.js"

export const MAX_DECISIONS = 50
export const MAX_ASSUMPTIONS = 50
export const MAX_FAILED_APPROACHES = 30
export const MAX_VERIFICATION_RESULTS = 30
export const MAX_GOAL_VERSIONS = 30
export const MAX_SUBAGENTS = 50
export const MAX_AUDIT = 100
export const MAX_NOTIFICATIONS = 30
export const MAX_PENDING_EVENTS = 30

let sequence = 0
function id(prefix: string, now: number): string {
  sequence = (sequence + 1) % 1_000_000
  return `${prefix}_${now.toString(36)}_${sequence.toString(36)}`
}

function boundedPush<T>(list: readonly T[], item: T, max: number): readonly T[] {
  return [...list, item].slice(-max)
}

export function recordAssumption(
  contract: GoalContract,
  text: string,
  source: Assumption["source"],
  now: number,
): GoalContract {
  const clean = truncate(text, 500)
  if (!clean) return contract
  if (contract.assumptions.some((item) => item.text.toLowerCase() === clean.toLowerCase())) return contract
  const assumption: Assumption = { id: id("as", now), text: clean, at: now, source }
  return { ...contract, assumptions: boundedPush(contract.assumptions, assumption, MAX_ASSUMPTIONS), updatedAt: now }
}

export function recordDecision(
  contract: GoalContract,
  text: string,
  source: Decision["source"],
  now: number,
  rationale?: string,
): GoalContract {
  const clean = truncate(text, 600)
  if (!clean) return contract
  const last = contract.decisions.at(-1)
  if (last && last.text === clean && now - last.at < 1_000) return contract
  const decision: Decision = {
    id: id("dc", now),
    text: clean,
    ...(rationale ? { rationale: truncate(rationale, 600) } : {}),
    at: now,
    source,
  }
  return { ...contract, decisions: boundedPush(contract.decisions, decision, MAX_DECISIONS), updatedAt: now }
}

export function recordFailedApproach(
  contract: GoalContract,
  approach: string,
  reason: string,
  signature: string,
  now: number,
): GoalContract {
  const existing = contract.failedApproaches.find((item) => item.signature === signature)
  if (existing) {
    return {
      ...contract,
      failedApproaches: contract.failedApproaches.map((item) =>
        item.signature === signature
          ? { ...item, reason: truncate(reason, 300), at: now, attempts: item.attempts + 1 }
          : item,
      ),
    }
  }
  const item: FailedApproach = {
    id: id("fa", now),
    approach: truncate(approach, 300),
    reason: truncate(reason, 300),
    signature,
    at: now,
    attempts: 1,
  }
  return { ...contract, failedApproaches: boundedPush(contract.failedApproaches, item, MAX_FAILED_APPROACHES) }
}

export function recordVerificationResult(
  contract: GoalContract,
  input: Omit<VerificationRecord, "seq" | "at" | "objectiveRevision">,
  now: number,
): GoalContract {
  const seq = (contract.verificationResults.at(-1)?.seq ?? 0) + 1
  const record: VerificationRecord = {
    ...input,
    seq,
    at: now,
    objectiveRevision: contract.objective.revision,
  }
  return {
    ...contract,
    verificationResults: boundedPush(contract.verificationResults, record, MAX_VERIFICATION_RESULTS),
    updatedAt: now,
  }
}

export function addFeedback(
  contract: GoalContract,
  input: { text: string; source?: FeedbackNote["source"]; priority?: FeedbackNote["priority"]; kind?: FeedbackNote["kind"]; messageID?: string },
  now: number,
): GoalContract {
  const text = truncate(input.text, 2_000)
  if (!text) return contract
  const note: FeedbackNote = {
    id: id("fb", now),
    text,
    at: now,
    source: input.source ?? "user",
    priority: input.priority ?? "normal",
    kind: input.kind ?? classifyFeedback(text),
    processed: false,
    ...(input.messageID ? { messageID: input.messageID } : {}),
  }
  return { ...contract, pendingFeedback: boundedPush(contract.pendingFeedback, note, 50), updatedAt: now }
}

export function classifyFeedback(text: string): FeedbackNote["kind"] {
  const lowered = text.trim().toLowerCase()
  if (/^(status|progress|what are you|where are you|how is it going)\b/.test(lowered)) return "status"
  if (/^(cancel|stop|abort|halt)\b/.test(lowered)) return "cancellation"
  if (/^(priority|urgent|immediately|do this first|before anything)/.test(lowered)) return "constraint"
  if (/\?$/.test(lowered) && !/\b(please|can you|could you|would you)\b/.test(lowered)) return "question"
  return "instruction"
}

export function markFeedbackProcessed(contract: GoalContract, ids: readonly string[], now: number): GoalContract {
  if (ids.length === 0) return contract
  const set = new Set(ids)
  return {
    ...contract,
    pendingFeedback: contract.pendingFeedback.map((item) => (set.has(item.id) ? { ...item, processed: true } : item)),
    updatedAt: now,
  }
}

export function addPendingEvent(
  contract: GoalContract,
  input: Omit<PendingEvent, "id" | "handled">,
  now: number,
): GoalContract {
  const event: PendingEvent = { ...input, id: id("ev", now), handled: false }
  return { ...contract, pendingEvents: boundedPush(contract.pendingEvents, event, MAX_PENDING_EVENTS) }
}

export function markPendingEventsHandled(contract: GoalContract, now: number): GoalContract {
  if (!contract.pendingEvents.some((event) => !event.handled)) return contract
  return {
    ...contract,
    pendingEvents: contract.pendingEvents.map((event) => (event.handled ? event : { ...event, handled: true })),
    updatedAt: now,
  }
}

export function recordNotification(
  contract: GoalContract,
  kind: NotificationRecord["kind"],
  message: string,
  now: number,
): GoalContract {
  const notification: NotificationRecord = {
    id: id("nt", now),
    kind,
    message: truncate(redact(message), 500),
    at: now,
    acknowledged: false,
  }
  return { ...contract, notifications: boundedPush(contract.notifications, notification, MAX_NOTIFICATIONS) }
}

export function acknowledgeNotifications(contract: GoalContract, now: number): GoalContract {
  return {
    ...contract,
    notifications: contract.notifications.map((item) => (item.acknowledged ? item : { ...item, acknowledged: true })),
    updatedAt: now,
  }
}

export function snapshotGoal(
  contract: GoalContract,
  reason: string,
  by: GoalVersion["by"],
  now: number,
): readonly GoalVersion[] {
  const version: GoalVersion = {
    version: (contract.goalHistory.at(-1)?.version ?? 0) + 1,
    at: now,
    objectiveRevision: contract.objective.revision,
    objective: contract.objective.current,
    constraints: [...contract.constraints],
    criteria: contract.criteria.map((criterion) => `${criterion.id}:${criterion.required ? "required" : "optional"}:${criterion.text}`),
    reason: truncate(reason, 200),
    by,
  }
  return boundedPush(contract.goalHistory, version, MAX_GOAL_VERSIONS)
}

export function addStopCondition(contract: GoalContract, condition: StopCondition): GoalContract {
  if (contract.stopConditions.some((item) => item.id === condition.id)) return contract
  return { ...contract, stopConditions: [...contract.stopConditions, condition] }
}

export function graphSize(tasks: readonly Task[]): number {
  return tasks.length
}

export interface StopEvaluation {
  readonly stopCondition?: StopCondition
  readonly reason?: string
}

/**
 * Deterministic stop-condition evaluation (time, iteration count, file existence). Command stop
 * conditions run through the same permission gate as verification checks in the boundary.
 */
export function evaluateStopConditions(
  contract: GoalContract,
  now: number,
  fileExists?: (path: string) => boolean | Promise<boolean>,
): Promise<StopEvaluation> | StopEvaluation {
  const pending: Promise<StopEvaluation>[] = []
  for (const condition of contract.stopConditions) {
    if (condition.kind === "time" && now >= condition.at) {
      return { stopCondition: condition, reason: condition.reason || "stop time reached" }
    }
    if (condition.kind === "iterations" && contract.iteration >= condition.max) {
      return { stopCondition: condition, reason: condition.reason || `iteration stop limit ${condition.max} reached` }
    }
    if (condition.kind === "event") continue
    if (condition.kind === "file-exists" && fileExists) {
      const result = fileExists(condition.path)
      if (typeof result === "boolean") {
        if (result) return { stopCondition: condition, reason: condition.reason || `${condition.path} exists` }
      } else {
        pending.push(
          result.then((exists) => (exists ? { stopCondition: condition, reason: condition.reason || `${condition.path} exists` } : {})),
        )
      }
    }
  }
  if (pending.length === 0) return {}
  return Promise.all(pending).then((results) => results.find((result) => result.stopCondition) ?? {})
}

export function stopConditionMatchedByEvent(contract: GoalContract, server: string | undefined, event: string): StopCondition | undefined {
  return contract.stopConditions.find(
    (condition) =>
      condition.kind === "event" &&
      (condition.event === event || condition.event === "*") &&
      (condition.server === undefined || condition.server === server),
  )
}

export function conflictsFor(contract: GoalContract): readonly string[] {
  return contractConflicts(contract)
}

export function scopeCreepFor(before: GoalContract, after: GoalContract): readonly string[] {
  return detectScopeCreep(
    { objective: before.objective.current, criteria: before.criteria.map((c) => c.text), constraints: before.constraints },
    {
      objective: after.objective.current,
      criteria: after.criteria.map((c) => c.text),
      constraints: after.constraints,
      tasks: after.tasks.map((task) => ({
        title: task.title,
        createdBy: task.createdBy,
        ...(task.requirementIDs ? { requirementIDs: task.requirementIDs } : {}),
      })),
    },
  )
}

export function emptyRetry(): RetryState {
  return { attempts: 0, consecutiveFailures: 0, totalRetries: 0 }
}

export function emptyCircuit(): CircuitState {
  return { state: "closed", failures: 0 }
}

export function emptyImprovement(): ImprovementState {
  return { iteration: 0, scores: [], diminishingReturns: false, lastImprovements: [] }
}

export function addAudit(contract: GoalContract, entry: AuditEntry): GoalContract {
  return { ...contract, audit: boundedPush(contract.audit, entry, MAX_AUDIT) }
}

export function upsertSubagent(contract: GoalContract, record: SubagentRecord): GoalContract {
  const exists = contract.subagents.some((item) => item.id === record.id)
  const subagents = exists
    ? contract.subagents.map((item) => (item.id === record.id ? record : item))
    : boundedPush(contract.subagents, record, MAX_SUBAGENTS)
  return { ...contract, subagents }
}

export function activeSubagents(contract: GoalContract): readonly SubagentRecord[] {
  return contract.subagents.filter((item) => item.status === "running" || item.status === "pending")
}

/** Convert the durable contract to the stable external state shape from the specification. */
export function toPersistentState(contract: GoalContract): PersistentState {
  return {
    version: contract.schemaVersion,
    runId: contract.runID,
    sessionId: contract.sessionID,
    projectId: contract.projectID,
    enabled: contract.enabled,
    status: contract.state,
    objective: contract.objective.current,
    constraints: [...contract.constraints],
    completionCriteria: contract.criteria.map((criterion) => criterion.text),
    plan: [...contract.tasks],
    completedTasks: [...completedTasks(contract.tasks)],
    pendingTasks: [...pendingTasks(contract.tasks)],
    blockedTasks: [...blockedTasks(contract.tasks)],
    decisions: [...contract.decisions],
    assumptions: contract.assumptions.map((item) => item.text),
    failedApproaches: contract.failedApproaches.map((item) => item.approach),
    verificationResults: [...contract.verificationResults],
    iteration: contract.iteration,
    consecutiveFailures: contract.consecutiveFailures,
    lastProgressAt: contract.lastProgressAt,
    tokensUsed: contract.usage.totalTokens,
    estimatedCost: contract.usage.costUsd,
    startedAt: contract.createdAt,
    updatedAt: contract.updatedAt,
    contextSummary: contract.contextSummary,
    pendingFeedback: contract.pendingFeedback.filter((item) => !item.processed).map((item) => item.text),
    pendingEvents: [...contract.pendingEvents],
    stoppingConditions: [...contract.stopConditions],
  }
}

export function defaultTasksState(tasks: readonly Task[], plan: PlanState): { readonly tasks: readonly Task[]; readonly plan: PlanState } {
  return { tasks, plan }
}

export function contextFingerprintOf(contract: GoalContract, workspaceFingerprint?: string): string {
  return `${contract.objective.revision}:${contract.plan.revision}:${workspaceFingerprint ?? contract.checkpoint?.testResults.join(",") ?? ""}`
}

export function emptyGoalDefaults(now: number): Pick<GoalContract,
  | "secondaryObjectives"
  | "assumptions"
  | "decisions"
  | "failedApproaches"
  | "verificationResults"
  | "stopConditions"
  | "pendingFeedback"
  | "pendingEvents"
  | "goalHistory"
  | "retry"
  | "circuit"
  | "improvement"
  | "subagents"
  | "audit"
  | "notifications"
  | "contextSummary"
  | "contextUpdatedAt"
  | "lastProgressAt"
  | "progress"
> {
  return {
    secondaryObjectives: [],
    assumptions: [],
    decisions: [],
    failedApproaches: [],
    verificationResults: [],
    stopConditions: [],
    pendingFeedback: [],
    pendingEvents: [],
    goalHistory: [],
    retry: emptyRetry(),
    circuit: emptyCircuit(),
    improvement: emptyImprovement(),
    subagents: [],
    audit: [],
    notifications: [],
    contextSummary: "",
    contextUpdatedAt: now,
    lastProgressAt: now,
    progress: EMPTY_PROGRESS,
  }
}
