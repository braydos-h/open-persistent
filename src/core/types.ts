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
export const CURRENT_SCHEMA_VERSION = 3

/** Lifecycle states of a persistent run. */
export const RUN_STATES = [
  "CREATED",
  "PLANNING",
  "RUNNING",
  "VERIFYING",
  "RESTING",
  "WAITING_FOR_INPUT",
  "WAITING_FOR_APPROVAL",
  "RETRYING",
  "PAUSED",
  "RECOVERING",
  "COMPLETED",
  "BLOCKED",
  "BUDGET_EXHAUSTED",
  "FAILED",
  "CANCELLED",
] as const

export type RunState = (typeof RUN_STATES)[number]

/** States from which no further work is admitted without explicit user action. */
export const TERMINAL_STATES: readonly RunState[] = ["COMPLETED", "CANCELLED"]

/** States in which the controller may admit new model work at an idle boundary. */
export const ADMISSIBLE_STATES: readonly RunState[] = ["PLANNING", "RUNNING", "VERIFYING", "RETRYING"]

/** States in which the run is parked and only external events or the user can move it. */
export const PARKED_STATES: readonly RunState[] = [
  "RESTING",
  "WAITING_FOR_INPUT",
  "WAITING_FOR_APPROVAL",
  "PAUSED",
  "BLOCKED",
  "BUDGET_EXHAUSTED",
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
  /** Message id of the originating user message, when known. */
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
  readonly kind: "admit" | "verify" | "wake" | "checkpoint"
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

  readonly objective: {
    readonly original: string
    readonly current: string
    readonly revision: number
    readonly revisions: readonly ObjectiveRevision[]
  }
  /** User constraints. Authoritative: the model may not weaken them. */
  readonly constraints: readonly string[]
  readonly criteria: readonly Criterion[]
  readonly verification: VerificationConfig
  readonly model?: ModelRef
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
  readonly constraints?: readonly string[]
  readonly criteria?: readonly string[]
  readonly checks?: "auto" | readonly CheckSpec[]
  readonly budgets?: Partial<BudgetConfig>
  readonly reviewerModel?: "inherit" | ModelRef
  readonly model?: ModelRef
  readonly agent?: string
  readonly autoResumeAfterRestart?: boolean
  /** Pause a native `/goal` that is active on the same session before starting. */
  readonly takeover?: boolean
  /** Wait conditions to arm immediately (the run starts in RESTING). */
  readonly restUntil?: readonly WaitCondition[]
}
