import type {
  BudgetConfig,
  CheckSpec,
  Criterion,
  GoalContract,
  ModelRef,
  ObjectiveRevision,
  ReviewerVerdict,
  SteeringNote,
  StopCondition,
  StopReason,
  UsageSnapshot,
  VerificationConfig,
  WaitCondition,
} from "./types.js"
import { CURRENT_SCHEMA_VERSION, EMPTY_PROGRESS } from "./types.js"
import { HISTORY_LIMIT, applyTransition } from "./state-machine.js"
import { createInitialPlan, replanForObjectiveRevision } from "../goals/planner.js"

/** Objective ceiling, matching the native `/goal` and Codex limits. */
export const MAX_OBJECTIVE_CHARS = 4_000
export const MAX_CONSTRAINTS = 50
export const MAX_CRITERIA = 50
export const MAX_STEERING = 50
export const MAX_HISTORY_ENTRIES = HISTORY_LIMIT

export const DEFAULT_BUDGETS: BudgetConfig = {
  maxIterations: 100,
  maxWallTimeMs: 14_400_000,
  maxActiveTimeMs: 0,
  maxInputTokens: 0,
  maxOutputTokens: 0,
  maxTotalTokens: 500_000,
  maxCostUsd: 0,
  maxConsecutiveFailures: 3,
  maxStalledIterations: 3,
  maxReviewerRetries: 2,
  maxConcurrentSubagents: 3,
  maxSubagentDepth: 2,
  maxToolDurationMs: 300_000,
  maxRetries: 3,
  retryBaseMs: 1_000,
  retryMaxMs: 60_000,
  circuitFailureThreshold: 3,
  circuitCooldownMs: 300_000,
  wakeRateLimit: 30,
  wakeRateWindowMs: 60_000,
  maxImprovementIterations: 2,
  warnAt: 0.8,
}

export const DEFAULT_VERIFICATION: VerificationConfig = {
  enabled: true,
  checks: "auto",
  runEveryBoundary: false,
  timeoutMs: 600_000,
}

export const EMPTY_USAGE: UsageSnapshot = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  costKnown: true,
  costUsd: 0,
  wallTimeMs: 0,
  activeTimeMs: 0,
  modelCalls: 0,
  reviewerCalls: 0,
  childTokens: 0,
  childCostUsd: 0,
  childCostKnown: true,
}

export class ContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ContractError"
  }
}

export interface CreateContractInput {
  readonly runID: string
  readonly sessionID: string
  readonly projectID: string
  readonly directory: string
  readonly workspaceCanonical: string
  readonly objective: string
  readonly expectedOutcome?: string
  readonly secondaryObjectives?: readonly string[]
  readonly constraints?: readonly string[]
  readonly criteria?: readonly string[]
  readonly checks?: "auto" | readonly CheckSpec[]
  readonly budgets?: Partial<BudgetConfig>
  readonly reviewerModel?: "inherit" | ModelRef
  readonly model?: ModelRef
  readonly reasoningEffort?: string
  readonly agent?: string
  readonly autoResumeAfterRestart?: boolean
  readonly waits?: readonly WaitCondition[]
  readonly assumptions?: readonly string[]
  readonly stopConditions?: readonly StopCondition[]
  readonly tasks?: readonly {
    readonly title: string
    readonly description?: string
    readonly priority?: number
    readonly dependencies?: readonly string[]
    readonly files?: readonly string[]
  }[]
  readonly owner: string
  readonly now: number
  readonly leaseMs: number
}

export function validateObjective(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new ContractError("An objective is required.")
  if (trimmed.length > MAX_OBJECTIVE_CHARS)
    throw new ContractError(
      `An objective is limited to ${MAX_OBJECTIVE_CHARS} characters (got ${trimmed.length}). Put long instructions in a file and point the objective at it.`,
    )
  return trimmed
}

function criterion(id: string, text: string, source: "user" | "model", now: number): Criterion {
  return { id, text: text.trim(), source, required: true, status: "unknown", updatedAt: now }
}

export function createContract(input: CreateContractInput): GoalContract {
  const objective = validateObjective(input.objective)
  const now = input.now
  const constraints = (input.constraints ?? []).map((value) => value.trim()).filter(Boolean)
  if (constraints.length > MAX_CONSTRAINTS) throw new ContractError(`At most ${MAX_CONSTRAINTS} constraints are allowed.`)
  const criteria = (input.criteria ?? []).map((value, index) => criterion(`c${index + 1}`, value, "user", now))
  if (criteria.length > MAX_CRITERIA) throw new ContractError(`At most ${MAX_CRITERIA} criteria are allowed.`)

  const budgets: BudgetConfig = { ...DEFAULT_BUDGETS, ...(input.budgets ?? {}) }
  for (const [key, value] of Object.entries(budgets)) {
    if (typeof value === "number" && (!Number.isFinite(value) || value < 0))
      throw new ContractError(`Budget ${key} must be a finite, non-negative number.`)
  }
  if (budgets.maxIterations <= 0) throw new ContractError("maxIterations must be greater than zero.")
  if (budgets.warnAt <= 0 || budgets.warnAt >= 1) throw new ContractError("warnAt must be between 0 and 1 (exclusive).")

  const verification: VerificationConfig = {
    ...DEFAULT_VERIFICATION,
    ...(input.checks === undefined ? {} : { checks: input.checks }),
  }

  const revision: ObjectiveRevision = { revision: 1, text: objective, at: now, by: "user" }
  const { tasks, plan } = createInitialPlan({
    objective,
    ...(input.expectedOutcome ? { expectedOutcome: input.expectedOutcome } : {}),
    ...(input.secondaryObjectives ? { secondaryObjectives: input.secondaryObjectives } : {}),
    constraints,
    criteria: criteria.map((item) => ({ id: item.id, text: item.text })),
    ...(input.tasks ? { tasks: input.tasks } : {}),
    now,
  })
  const secondaryObjectives = (input.secondaryObjectives ?? []).map((value) => value.trim()).filter(Boolean)
  const assumptions = (input.assumptions ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
    .map((text, index) => ({ id: `as_init_${index + 1}`, text: truncate(text, 500), at: now, source: "user" as const }))
  const stopConditions = input.stopConditions ?? []

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    runID: input.runID,
    projectID: input.projectID,
    directory: input.directory,
    workspaceCanonical: input.workspaceCanonical,
    sessionID: input.sessionID,
    enabled: false,
    objective: { original: objective, current: objective, revision: 1, revisions: [revision] },
    ...(input.expectedOutcome ? { expectedOutcome: input.expectedOutcome.trim() } : {}),
    secondaryObjectives,
    constraints,
    criteria,
    verification,
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    reviewer: {
      model: input.reviewerModel ?? "inherit",
      retries: budgets.maxReviewerRetries,
      readOnly: true,
    },
    state: "DISABLED",
    budgets,
    usage: EMPTY_USAGE,
    iteration: 0,
    consecutiveFailures: 0,
    stalledIterations: 0,
    strategyAttempts: 0,
    plan,
    tasks,
    assumptions: assumptions.length > 0 ? assumptions : [],
    decisions: [],
    failedApproaches: [],
    verificationResults: [],
    stopConditions,
    pendingFeedback: [],
    pendingEvents: [],
    goalHistory: [
      {
        version: 1,
        at: now,
        objectiveRevision: 1,
        objective,
        constraints,
        criteria: criteria.map((item) => `${item.id}:required:${item.text}`),
        reason: "run created",
        by: "user",
      },
    ],
    retry: { attempts: 0, consecutiveFailures: 0, totalRetries: 0 },
    circuit: { state: "closed", failures: 0 },
    improvement: { iteration: 0, scores: [], diminishingReturns: false, lastImprovements: [] },
    subagents: [],
    audit: [],
    notifications: [],
    contextSummary: "",
    contextUpdatedAt: now,
    lastProgressAt: now,
    checkpointCount: 0,
    progress: EMPTY_PROGRESS,
    waits: input.waits ?? [],
    approvals: [],
    steering: [],
    history: [
      {
        at: now,
        kind: "state",
        state: "DISABLED",
        message: `Run created for objective: ${truncate(objective, 160)}`,
      },
    ],
    lease: {
      owner: input.owner,
      epoch: 1,
      acquiredAt: now,
      expiresAt: now + input.leaseMs,
    },
    controlEpoch: 0,
    deniedCommands: [],
    autoResumeAfterRestart: input.autoResumeAfterRestart ?? false,
    createdAt: now,
    updatedAt: now,
  }
}

/** Replace the objective. Increments the revision and invalidates any reviewer verdict. */
export function reviseObjective(
  contract: GoalContract,
  text: string,
  now: number,
  by: "user" | "system" = "user",
  note?: string,
): GoalContract {
  const next = validateObjective(text)
  const revision = contract.objective.revision + 1
  const entry: ObjectiveRevision = { revision, text: next, at: now, by, ...(note ? { note } : {}) }
  const history = [
    ...contract.history,
    {
      at: now,
      kind: "steer" as const,
      state: contract.state,
      message: `Objective revised to revision ${revision}`,
      data: { revision, by },
    },
  ].slice(-MAX_HISTORY_ENTRIES)
  const { verdict: _dropped, checkpoint: _checkpoint, admission: _admission, ...rest } = contract
  const replanned = replanForObjectiveRevision(contract.plan, contract.tasks, revision, now, `objective revised by ${by}${note ? `: ${note}` : ""}`)
  const goalVersion = {
    version: (contract.goalHistory.at(-1)?.version ?? 0) + 1,
    at: now,
    objectiveRevision: revision,
    objective: next,
    constraints: [...contract.constraints],
    criteria: contract.criteria.map((item) => `${item.id}:${item.required ? "required" : "optional"}:${item.text}`),
    reason: note ?? `objective revised by ${by}`,
    by,
  }
  return {
    ...rest,
    objective: {
      original: contract.objective.original,
      current: next,
      revision,
      revisions: [...contract.objective.revisions, entry].slice(-20),
    },
    // A stale verdict, checkpoint or admission must never gate or survive a new objective.
    criteria: contract.criteria.map(({ evidence: _evidence, verifiedFingerprint: _fingerprint, ...item }) => ({
      ...item,
      status: "unknown" as const,
      updatedAt: now,
    })),
    tasks: replanned.tasks,
    plan: replanned.plan,
    goalHistory: [...contract.goalHistory, goalVersion].slice(-30),
    progress: EMPTY_PROGRESS,
    consecutiveFailures: 0,
    stalledIterations: 0,
    strategyAttempts: 0,
    improvement: { iteration: 0, scores: [], diminishingReturns: false, lastImprovements: [] },
    retry: { attempts: 0, consecutiveFailures: 0, totalRetries: contract.retry.totalRetries },
    circuit: { state: "closed", failures: 0 },
    controlEpoch: contract.controlEpoch + 1,
    history,
    updatedAt: now,
  }
}

/** Record a user instruction delivered while the run is active. */
export function addSteering(
  contract: GoalContract,
  text: string,
  now: number,
  messageID?: string,
  options: { readonly priority?: "normal" | "priority"; readonly queue?: "steer" | "queue" } = {},
): GoalContract {
  const trimmed = text.trim()
  if (!trimmed) return contract
  const note: SteeringNote = {
    id: `st_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    text: truncate(trimmed, 2_000),
    at: now,
    pending: true,
    priority: options.priority ?? "normal",
    queue: options.queue ?? "steer",
    ...(messageID ? { messageID } : {}),
  }
  const steering = [...contract.steering, note].slice(-MAX_STEERING)
  return {
    ...contract,
    steering,
    history: [
      ...contract.history,
      { at: now, kind: "steer" as const, state: contract.state, message: `User steering: ${truncate(trimmed, 160)}` },
    ].slice(-MAX_HISTORY_ENTRIES),
    updatedAt: now,
  }
}

export function markSteeringDelivered(contract: GoalContract, ids: readonly string[], now: number): GoalContract {
  if (ids.length === 0) return contract
  const set = new Set(ids)
  return {
    ...contract,
    steering: contract.steering.map((note) => (set.has(note.id) ? { ...note, pending: false } : note)),
    updatedAt: now,
  }
}

export function pendingSteering(contract: GoalContract): readonly SteeringNote[] {
  return contract.steering.filter((note) => note.pending)
}

export function setCriterionStatus(
  contract: GoalContract,
  id: string,
  status: Criterion["status"],
  evidence: string | undefined,
  now: number,
  workspaceFingerprint?: string,
): GoalContract {
  return {
    ...contract,
    criteria: contract.criteria.map((item) =>
      item.id === id
        ? {
            ...item,
            status,
            ...(evidence ? { evidence } : {}),
            ...(status === "met" && workspaceFingerprint
              ? { verifiedFingerprint: workspaceFingerprint }
              : {}),
            updatedAt: now,
          }
        : item,
    ),
    updatedAt: now,
  }
}

export function addModelCriterion(contract: GoalContract, text: string, now: number): GoalContract {
  if (contract.criteria.length >= MAX_CRITERIA) return contract
  const id = `m${contract.criteria.length + 1}_${now.toString(36)}`
  const item: Criterion = {
    id,
    text: truncate(text.trim(), 500),
    source: "model",
    // Model-proposed criteria never become required on their own.
    required: false,
    status: "unknown",
    updatedAt: now,
  }
  return { ...contract, criteria: [...contract.criteria, item], updatedAt: now }
}

export function withStop(contract: GoalContract, reason: StopReason): GoalContract {
  return {
    ...contract,
    stopReason: reason,
    history: [
      ...contract.history,
      { at: reason.at, kind: "stop" as const, state: contract.state, message: `${reason.code}: ${reason.message}`, data: { code: reason.code } },
    ].slice(-MAX_HISTORY_ENTRIES),
    updatedAt: reason.at,
  }
}

/** Clear a stale stop reason when a run is explicitly re-opened by the user. */
export function clearStop(contract: GoalContract): GoalContract {
  if (!contract.stopReason) return contract
  const { stopReason: _stop, ...rest } = contract
  return rest
}

/** Bump the control fence and mark any queued admission as retracted. */
export function bumpControl(contract: GoalContract, now: number): GoalContract {
  return {
    ...contract,
    controlEpoch: contract.controlEpoch + 1,
    ...(contract.admission
      ? { admission: { ...contract.admission, status: "retracted" as const, at: now } }
      : {}),
    updatedAt: now,
  }
}

/** Record the outcome of an admission attempt without changing its fence. */
export function setAdmission(
  contract: GoalContract,
  admission: GoalContract["admission"],
): GoalContract {
  return admission ? { ...contract, admission } : contract
}

/**
 * A `met` criterion is only valid for the workspace content it was observed against. When the
 * fingerprint changed, the cached result is invalidated instead of being allowed to gate completion.
 */
export function invalidateStaleCriteria(
  contract: GoalContract,
  workspaceFingerprint: string,
  contentAware: boolean,
  now: number,
): GoalContract {
  if (!contentAware) {
    // Without a content-aware fingerprint we cannot reuse prior evidence at all.
    if (!contract.criteria.some((item) => item.required && item.status === "met")) return contract
    return {
      ...contract,
      criteria: contract.criteria.map((item) =>
        item.required && item.status === "met"
          ? { ...item, status: "unknown" as const, updatedAt: now }
          : item,
      ),
    }
  }
  let changed = false
  const criteria = contract.criteria.map((item) => {
    if (!item.required || item.status !== "met") return item
    if (item.verifiedFingerprint === undefined || item.verifiedFingerprint !== workspaceFingerprint) {
      changed = true
      return { ...item, status: "unknown" as const, updatedAt: now }
    }
    return item
  })
  return changed ? { ...contract, criteria } : contract
}

export function transition(
  contract: GoalContract,
  to: GoalContract["state"],
  message: string,
  now: number,
  data?: Record<string, unknown>,
): GoalContract {
  return applyTransition(contract, to, message, now, data)
}

export function recordHistory(
  contract: GoalContract,
  entry: Omit<GoalContract["history"][number], "at" | "state">,
  now: number,
): GoalContract {
  return {
    ...contract,
    history: [...contract.history, { ...entry, at: now, state: contract.state }].slice(-MAX_HISTORY_ENTRIES),
    updatedAt: now,
  }
}

/**
 * A verdict only applies to the objective revision and workspace state it was produced against.
 * Anything else is stale and must be re-reviewed.
 */
export function verdictIsStale(
  verdict: ReviewerVerdict | undefined,
  contract: GoalContract,
  workspaceFingerprint: string,
  contentAware = true,
): boolean {
  if (!verdict) return true
  if (verdict.objectiveRevision !== contract.objective.revision) return true
  // Without a content-aware fingerprint no cached verdict is trustworthy.
  if (!contentAware) return true
  if (verdict.workspaceFingerprint !== workspaceFingerprint) return true
  return false
}

export function requiredCriteriaUnmet(contract: GoalContract): readonly Criterion[] {
  return contract.criteria.filter((item) => item.required && item.status !== "met")
}

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat
}

const SECRET_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[redacted]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replacement: "[redacted]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[redacted]" },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[redacted]" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[redacted]" },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: "[redacted]" },
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, replacement: "$1[redacted]" },
  { pattern: /\b(Basic\s+)[A-Za-z0-9+/=]{16,}/gi, replacement: "$1[redacted]" },
  { pattern: /\b(api[_-]?key\s*[=:]\s*)(["']?)[^\s"']{8,}\2/gi, replacement: "$1[redacted]" },
  { pattern: /\b(token\s*[=:]\s*)(["']?)[^\s"']{8,}\2/gi, replacement: "$1[redacted]" },
  { pattern: /\b(password\s*[=:]\s*)(["']?)[^\s"']{4,}\2/gi, replacement: "$1[redacted]" },
  { pattern: /\b(secret\s*[=:]\s*)(["']?)[^\s"']{8,}\2/gi, replacement: "$1[redacted]" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[redacted private key]" },
  { pattern: /(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@]+:[^@\s/]+@/gi, replacement: "$1://[redacted]@" },
]

/**
 * Redact obvious credentials before anything is written to a checkpoint, log line or reviewer prompt.
 * This is a best-effort filter, not a guarantee: secrets in unexpected shapes can still leak into
 * tool output, which is why checkpoints store bounded excerpts rather than raw transcripts.
 */
export function redact(text: string): string {
  let out = text
  for (const { pattern, replacement } of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

export function boundText(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.6)
  const tail = max - head - 20
  return `${text.slice(0, head)}\n…[${text.length - head - tail} characters omitted]…\n${text.slice(text.length - tail)}`
}
