/**
 * Shared domain types for Persistent Mode.
 *
 * Everything in `src/core` is free of OpenCode imports: the host integration lives behind the
 * `OpenCodeAdapter` interface (see `src/adapters/opencode/types.ts`), which keeps the lifecycle
 * deterministic and testable without a model provider.
 */

/**
 * Version of the persisted goal-contract shape. Bump when the stored structure changes and add a
 * migration in `persistence/migrations.ts`.
 */
export const CURRENT_SCHEMA_VERSION = 4

/** Lifecycle states of a persistent run. */
export const RUN_STATES = [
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
] as const

export type RunState = (typeof RUN_STATES)[number]

/** States from which no further work is admitted without explicit user action. */
export const TERMINAL_STATES: readonly RunState[] = ["COMPLETED", "CANCELLED"]

/** States in which the controller may admit new model work at an idle boundary. */
export const ADMISSIBLE_STATES: readonly RunState[] = [
  "PLANNING",
  "EXECUTING",
  "VERIFYING",
  "REVIEWING",
  "REFINING",
  "RETRYING",
]

/** States in which the run is parked and only external events or the user can move it. */
export const PARKED_STATES: readonly RunState[] = [
  "DISABLED",
  "RESTING",
  "WAITING_FOR_USER",
  "WAITING_FOR_APPROVAL",
  "PAUSED",
  "BLOCKED",
]

export type StopCode =
  | "completed"
  | "cancelled"
  | "paused"
  | "blocked"
  | "budget_exhausted"
  | "failed"
  | "stagnated"
  | "native_goal_conflict"
  | "lease_lost"
  | "unsupported_runtime"
  | "recovered_unsafe"
  | "stop_condition"
  | "circuit_open"

export interface StopReason {
  readonly code: StopCode
  readonly message: string
  readonly at: number
}

/** A user- or model-authored completion criterion. User criteria are authoritative. */
export interface Criterion {
  readonly id: string
  readonly text: string
  readonly source: "user" | "model"
  /** Only `required` criteria gate completion. */
  readonly required: boolean
  readonly status: "unknown" | "met" | "unmet"
  /** Evidence that established the status, as observed by the host. */
  readonly evidence?: string
  /**
   * Content-aware workspace fingerprint the evidence was observed against. A `met` criterion whose
   * fingerprint no longer matches the workspace is stale: it cannot gate completion.
   */
  readonly verifiedFingerprint?: string
  readonly updatedAt: number
}

export type CheckKind = "command" | "file-exists" | "file-contains" | "diff"

export interface CheckSpec {
  readonly id: string
  readonly kind: CheckKind
  /** Shell command for `command`, path for file checks, pattern for `diff`. */
  readonly target: string
  /** For `file-contains`: the text that must be present. */
  readonly contains?: string
  readonly timeoutMs?: number
  readonly required: boolean
  /** `true` when the check was inferred rather than written by the user. */
  readonly inferred?: boolean
}

export type CheckStatus = "pass" | "fail" | "denied" | "error" | "skipped" | "timeout"

export interface CheckResult {
  readonly id: string
  readonly kind: CheckKind
  readonly status: CheckStatus
  readonly required: boolean
  readonly summary: string
  /** Bounded, redacted output excerpt used as evidence. */
  readonly output?: string
  readonly exitCode?: number
  readonly durationMs: number
  readonly at: number
}

export interface VerificationConfig {
  readonly enabled: boolean
  /** Deterministic checks. `"auto"` infers them from the workspace. */
  readonly checks: "auto" | readonly CheckSpec[]
  /** Run checks at every idle boundary instead of only when work appears finished. */
  readonly runEveryBoundary: boolean
  /** Overall deadline for one verification pass. */
  readonly timeoutMs: number
}

export interface BudgetConfig {
  readonly maxIterations: number
  readonly maxWallTimeMs: number
  readonly maxActiveTimeMs: number
  readonly maxInputTokens: number
  readonly maxOutputTokens: number
  readonly maxTotalTokens: number
  readonly maxCostUsd: number
  readonly maxConsecutiveFailures: number
  readonly maxStalledIterations: number
  readonly maxReviewerRetries: number
  readonly maxConcurrentSubagents: number
  readonly maxSubagentDepth: number
  readonly maxToolDurationMs: number
  readonly maxRetries: number
  readonly retryBaseMs: number
  readonly retryMaxMs: number
  readonly circuitFailureThreshold: number
  readonly circuitCooldownMs: number
  readonly wakeRateLimit: number
  readonly wakeRateWindowMs: number
  readonly maxImprovementIterations: number
  /** Fraction of any limit at which a warning is surfaced. */
  readonly warnAt: number
}

export interface UsageSnapshot {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalTokens: number
  /** `false` when the provider reported no cost; the value is then an estimate or zero. */
  readonly costKnown: boolean
  readonly costUsd: number
  readonly wallTimeMs: number
  readonly activeTimeMs: number
  readonly modelCalls: number
  readonly reviewerCalls: number
  /** Usage rolled up from child sessions (subagents). */
  readonly childTokens: number
  readonly childCostUsd: number
  readonly childCostKnown: boolean
}

export interface BudgetStatus {
  readonly exhausted: boolean
  readonly warning: boolean
  readonly reasons: readonly string[]
  readonly remaining: {
    readonly iterations: number
    readonly wallTimeMs: number
    readonly activeTimeMs: number
    readonly totalTokens: number
    readonly costUsd: number | null
  }
}

/** A durable wait condition evaluated by deterministic host adapters. */
export type WaitCondition =
  | { readonly id: string; readonly kind: "time"; readonly at: number; readonly reason: string }
  | {
      readonly id: string
      readonly kind: "interval"
      readonly everyMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "file"
      readonly path: string
      readonly recursive: boolean
      readonly debounceMs: number
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "background"
      readonly work: "shell" | "subagent" | "codemode" | "image" | "video"
      readonly idRef?: string
      readonly reason: string
    }
  | { readonly id: string; readonly kind: "user"; readonly reason: string }
  | {
      readonly id: string
      readonly kind: "mcp"
      readonly server: string
      readonly event: string
      /** Optional substring or regular expression applied to the event payload. */
      readonly filter?: string
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "external"
      /** Deterministic command whose output change is the wake signal. */
      readonly command: string
      readonly intervalMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly lastFingerprint?: string
      readonly filter?: string
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "git"
      /** Optional path prefix; omitted watches the whole workspace. */
      readonly path?: string
      readonly intervalMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly lastFingerprint?: string
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "github-issue"
      readonly repository: string
      readonly number: number
      /** Overrides the default `gh issue view ... --json ...` poll command. */
      readonly command?: string
      readonly intervalMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly lastFingerprint?: string
      readonly filter?: string
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "github-pr"
      readonly repository: string
      readonly number: number
      readonly command?: string
      readonly intervalMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly lastFingerprint?: string
      readonly filter?: string
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "ci"
      readonly repository?: string
      readonly branch?: string
      /** Overrides the default `gh run list ...` poll command. */
      readonly command?: string
      readonly intervalMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly lastFingerprint?: string
      readonly filter?: string
      readonly reason: string
    }
  | {
      readonly id: string
      readonly kind: "process"
      readonly pid?: number
      /** Process-name match used when no numeric pid is supplied. */
      readonly match?: string
      readonly intervalMs: number
      readonly nextAt: number
      readonly maxPolls: number
      readonly polls: number
      readonly lastFingerprint?: string
      readonly reason: string
    }

export interface PendingApproval {
  readonly requestID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly at: number
}

export type VerdictDecision =
  | "CONTINUE"
  | "COMPLETE"
  | "BLOCKED"
  | "REST"
  | "NEEDS_INPUT"
  | "NEEDS_APPROVAL"
  | "NO_PROGRESS"

export const VERDICT_DECISIONS: readonly VerdictDecision[] = [
  "CONTINUE",
  "COMPLETE",
  "BLOCKED",
  "REST",
  "NEEDS_INPUT",
  "NEEDS_APPROVAL",
  "NO_PROGRESS",
]

export interface ReviewerVerdict {
  readonly decision: VerdictDecision
  readonly reason: string
  readonly evidence: readonly string[]
  readonly unresolved: readonly string[]
  readonly nextActions: readonly string[]
  /** Optional quality improvements proposed during review. */
  readonly improvements?: readonly string[]
  /** Optional quality score (0..1) for tracking diminishing returns. */
  readonly qualityScore?: number
  /** Optional newly discovered assumptions. */
  readonly assumptions?: readonly string[]
  /** Optional plan tasks proposed by the reviewer. */
  readonly tasks?: readonly { readonly title: string; readonly priority?: number; readonly dependsOn?: readonly string[] }[]
  /** Objective revision the verdict was produced against. */
  readonly objectiveRevision: number
  /** Fingerprint of the workspace state the verdict was produced against. */
  readonly workspaceFingerprint: string
  readonly reviewerModel: string
  readonly at: number
}

export interface SteeringNote {
  readonly id: string
  readonly text: string
  readonly at: number
  /** `false` once the note has been delivered to the model. */
  readonly pending: boolean
  /** `priority` is injected before normal queued work. */
  readonly priority?: "normal" | "priority"
  readonly queue?: "steer" | "queue"
  /** Message id of the originating user message, when known. */
  readonly messageID?: string
}

export interface FeedbackNote {
  readonly id: string
  readonly text: string
  readonly at: number
  readonly source: "user" | "reviewer" | "watcher" | "system"
  readonly priority: "normal" | "priority"
  readonly kind: "instruction" | "question" | "status" | "constraint" | "cancellation"
  readonly processed: boolean
  readonly messageID?: string
}

export interface HistoryEntry {
  readonly at: number
  readonly kind:
    | "state"
    | "decision"
    | "admission"
    | "verification"
    | "verdict"
    | "wake"
    | "steer"
    | "budget"
    | "error"
    | "checkpoint"
    | "recovery"
    | "tool"
    | "retry"
    | "goal"
    | "resource"
    | "subagent"
    | "stop"
    | "log"
  readonly state: RunState
  readonly message: string
  readonly data?: Record<string, unknown>
}

export interface Checkpoint {
  readonly seq: number
  readonly at: number
  readonly objectiveRevision: number
  readonly phase: RunState
  readonly objective: string
  readonly constraints: readonly string[]
  readonly completed: readonly string[]
  readonly outstanding: readonly string[]
  readonly decisions: readonly string[]
  readonly modifiedFiles: readonly string[]
  readonly testResults: readonly string[]
  readonly knownFailures: readonly string[]
  readonly blockers: readonly string[]
  readonly nextActions: readonly string[]
  readonly usage: UsageSnapshot
  readonly iteration: number
}

export interface ObjectiveRevision {
  readonly revision: number
  readonly text: string
  readonly at: number
  readonly by: "user" | "system"
  readonly note?: string
}

export type TaskStatus = "pending" | "in_progress" | "completed" | "blocked" | "cancelled" | "superseded"

export interface Task {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly status: TaskStatus
  /** Higher numbers run first among ready tasks. */
  readonly priority: number
  readonly dependencies: readonly string[]
  readonly kind?: "research" | "implementation" | "verification" | "review" | "refinement" | "revalidation" | "delegation"
  readonly requirementIDs?: readonly string[]
  readonly files?: readonly string[]
  readonly assignedRole?: "planner" | "implementation" | "research" | "reviewer" | "verification"
  readonly childSessionID?: string
  readonly worktree?: string
  readonly createdBy: "user" | "system" | "model"
  readonly attempts: number
  readonly evidence?: string
  readonly verifiedFingerprint?: string
  readonly revalidationRequired?: boolean
  readonly createdAt: number
  readonly updatedAt: number
  readonly completedAt?: number
}

export interface PlanVersion {
  readonly revision: number
  readonly at: number
  readonly objectiveRevision: number
  readonly reason: string
  readonly tasks: readonly Task[]
}

export interface PlanState {
  readonly revision: number
  readonly activeTaskID?: string
  readonly versions: readonly PlanVersion[]
  readonly updatedAt: number
}

export interface Assumption {
  readonly id: string
  readonly text: string
  readonly at: number
  readonly source: "user" | "system" | "model"
  readonly verified?: boolean
}

export interface Decision {
  readonly id: string
  readonly text: string
  readonly rationale?: string
  readonly at: number
  readonly source: "user" | "system" | "model"
}

export interface FailedApproach {
  readonly id: string
  readonly approach: string
  readonly reason: string
  readonly signature: string
  readonly at: number
  readonly attempts: number
}

export interface VerificationRecord {
  readonly seq: number
  readonly at: number
  readonly kind: "boundary" | "manual" | "stop-condition"
  readonly objectiveRevision: number
  readonly workspaceFingerprint?: string
  readonly checks: readonly CheckResult[]
  readonly verdict?: ReviewerVerdict
  readonly passed: boolean
  readonly evidence: readonly string[]
}

export type StopCondition =
  | { readonly id: string; readonly kind: "time"; readonly at: number; readonly reason: string }
  | { readonly id: string; readonly kind: "iterations"; readonly max: number; readonly reason: string }
  | { readonly id: string; readonly kind: "file-exists"; readonly path: string; readonly reason: string }
  | { readonly id: string; readonly kind: "command"; readonly command: string; readonly reason: string }
  | { readonly id: string; readonly kind: "event"; readonly event: string; readonly server?: string; readonly reason: string }
  | { readonly id: string; readonly kind: "manual"; readonly reason: string }

export interface PendingEvent {
  readonly id: string
  readonly kind: WaitCondition["kind"] | "rest-expired"
  readonly reason: string
  readonly detail: string
  readonly at: number
  readonly handled: boolean
}

export interface RetryState {
  readonly attempts: number
  readonly consecutiveFailures: number
  readonly totalRetries: number
  readonly nextAt?: number
  readonly lastError?: string
  readonly lastKind?: "transient" | "permanent" | "unknown"
}

export interface CircuitState {
  readonly state: "closed" | "open" | "half-open"
  readonly failures: number
  readonly openedAt?: number
  readonly openUntil?: number
  readonly lastProbeAt?: number
}

export interface ImprovementState {
  readonly iteration: number
  readonly bestScore?: number
  readonly scores: readonly number[]
  readonly lastReviewFingerprint?: string
  readonly diminishingReturns: boolean
  readonly lastImprovements: readonly string[]
}

export interface SubagentRecord {
  readonly id: string
  readonly role: "planner" | "implementation" | "research" | "reviewer" | "verification"
  readonly taskID?: string
  readonly sessionID?: string
  readonly parentSessionID: string
  readonly depth: number
  readonly status: "pending" | "running" | "completed" | "failed" | "cancelled"
  readonly worktree?: string
  readonly files?: readonly string[]
  readonly description?: string
  readonly result?: string
  readonly error?: string
  readonly startedAt: number
  readonly finishedAt?: number
}

export interface AuditEntry {
  readonly at: number
  readonly kind: "tool" | "command" | "permission" | "control" | "subagent" | "config"
  readonly action: string
  readonly ok: boolean
  readonly detail?: string
  readonly sessionID?: string
  readonly tool?: string
  readonly callID?: string
}

export interface GoalVersion {
  readonly version: number
  readonly at: number
  readonly objectiveRevision: number
  readonly objective: string
  readonly constraints: readonly string[]
  readonly criteria: readonly string[]
  readonly reason: string
  readonly by: "user" | "system"
}

export interface NotificationRecord {
  readonly id: string
  readonly kind: "blocker" | "permission" | "completion" | "failure" | "warning" | "info"
  readonly message: string
  readonly at: number
  readonly acknowledged: boolean
}

/**
 * Stable, transport-friendly view matching the Persistent Mode state structure. The durable
 * contract is {@link GoalContract}; this view is exported for clients and reports.
 */
export interface PersistentState {
  version: number
  runId: string
  sessionId: string
  projectId: string
  enabled: boolean
  status: RunState
  objective: string
  constraints: string[]
  completionCriteria: string[]
  plan: Task[]
  completedTasks: Task[]
  pendingTasks: Task[]
  blockedTasks: Task[]
  decisions: Decision[]
  assumptions: string[]
  failedApproaches: string[]
  verificationResults: VerificationRecord[]
  iteration: number
  consecutiveFailures: number
  lastProgressAt: number
  tokensUsed: number
  estimatedCost: number
  startedAt: number
  updatedAt: number
  contextSummary: string
  pendingFeedback: string[]
  pendingEvents: PendingEvent[]
  stoppingConditions: StopCondition[]
}

export interface Lease {
  /** Server process identity that owns the run. */
  readonly owner: string
  readonly epoch: number
  readonly acquiredAt: number
  readonly expiresAt: number
}

/**
 * Fenced admission record. A continuation is only allowed to remain queued while the objective
 * revision, control epoch and lease epoch it was issued under are still current. Pause, cancel,
 * objective edits, resume and recovery bump `controlEpoch`, which invalidates an in-flight
 * admission without having to overwrite it.
 */
export interface AdmissionToken {
  readonly opID: string
  readonly inboxID?: string
  readonly iteration: number
  readonly objectiveRevision: number
  readonly controlEpoch: number
  readonly leaseEpoch: number
  readonly at: number
  readonly status: "queued" | "delivered" | "retracted" | "rejected"
}

/** A durable operation record used for idempotency and crash reconciliation. */
export interface OperationRecord {
  readonly opID: string
  readonly runID: string
  readonly kind: "admit" | "verify" | "wake" | "checkpoint" | "tool" | "subagent"
  readonly state: "intent" | "committed" | "aborted"
  readonly at: number
  readonly detail?: Record<string, unknown>
}

export interface ModelRef {
  readonly providerID: string
  readonly modelID: string
  readonly variant?: string
}

/** Observable progress bookkeeping, bounded so the contract stays small. */
export interface ProgressRecord {
  /** Fingerprint of the last round's evidence. */
  readonly lastFingerprint?: string
  readonly recentFingerprints: readonly string[]
  readonly recentFailureHashes: readonly string[]
  readonly recentRecommendations: readonly string[]
  readonly recentToolSignatures: readonly string[]
  readonly noToolRounds: number
  readonly noChangeRounds: number
}

export const EMPTY_PROGRESS: ProgressRecord = {
  recentFingerprints: [],
  recentFailureHashes: [],
  recentRecommendations: [],
  recentToolSignatures: [],
  noToolRounds: 0,
  noChangeRounds: 0,
}

/**
 * The durable goal contract. Versioned by `schemaVersion`; see `persistence/migrations.ts`.
 */
export interface GoalContract {
  readonly schemaVersion: number
  readonly runID: string
  readonly projectID: string
  readonly directory: string
  readonly workspaceCanonical: string
  readonly sessionID: string

  readonly enabled: boolean
  readonly objective: {
    readonly original: string
    readonly current: string
    readonly revision: number
    readonly revisions: readonly ObjectiveRevision[]
  }
  readonly expectedOutcome?: string
  readonly secondaryObjectives: readonly string[]
  /** User constraints. Authoritative: the model may not weaken them. */
  readonly constraints: readonly string[]
  readonly criteria: readonly Criterion[]
  readonly verification: VerificationConfig
  readonly model?: ModelRef
  readonly reasoningEffort?: string
  readonly agent?: string
  readonly reviewer: {
    readonly model: "inherit" | ModelRef
    readonly retries: number
    readonly readOnly: boolean
  }

  readonly state: RunState
  readonly budgets: BudgetConfig
  readonly usage: UsageSnapshot
  readonly iteration: number
  readonly consecutiveFailures: number
  readonly stalledIterations: number
  readonly strategyAttempts: number

  readonly plan: PlanState
  readonly tasks: readonly Task[]
  readonly assumptions: readonly Assumption[]
  readonly decisions: readonly Decision[]
  readonly failedApproaches: readonly FailedApproach[]
  readonly verificationResults: readonly VerificationRecord[]
  readonly stopConditions: readonly StopCondition[]
  readonly pendingFeedback: readonly FeedbackNote[]
  readonly pendingEvents: readonly PendingEvent[]
  readonly goalHistory: readonly GoalVersion[]
  readonly retry: RetryState
  readonly circuit: CircuitState
  readonly improvement: ImprovementState
  readonly subagents: readonly SubagentRecord[]
  readonly audit: readonly AuditEntry[]
  readonly notifications: readonly NotificationRecord[]
  readonly contextSummary: string
  readonly contextFingerprint?: string
  readonly contextUpdatedAt: number
  readonly lastProgressAt: number

  readonly checkpoint?: Checkpoint
  readonly checkpointCount: number
  readonly progress: ProgressRecord
  readonly waits: readonly WaitCondition[]
  readonly approvals: readonly PendingApproval[]
  readonly verdict?: ReviewerVerdict
  readonly steering: readonly SteeringNote[]
  readonly history: readonly HistoryEntry[]
  readonly stopReason?: StopReason

  readonly lease: Lease
  /** Monotonic fence bumped by every user control action and objective revision. */
  readonly controlEpoch: number
  /** The most recent continuation admission, used to retract a queued prompt after a fence change. */
  readonly admission?: AdmissionToken
  readonly lastOp?: OperationRecord
  readonly deniedCommands: readonly string[]
  readonly autoResumeAfterRestart: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

/** Options accepted by the `/persistent` command and the RPC surface. */
export interface StartOptions {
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
  /** Pause a native `/goal` that is active on the same session before starting. */
  readonly takeover?: boolean
  /** Wait conditions to arm immediately (the run starts in RESTING). */
  readonly restUntil?: readonly WaitCondition[]
  readonly assumptions?: readonly string[]
  readonly stopConditions?: readonly StopCondition[]
  readonly tasks?: readonly { readonly title: string; readonly description?: string; readonly priority?: number; readonly dependencies?: readonly string[]; readonly files?: readonly string[] }[]
}
