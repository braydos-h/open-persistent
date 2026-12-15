/**
 * Ports: the only surface the core needs from the outside world.
 *
 * The production implementations live in `src/adapters/opencode`; deterministic fakes live in
 * `src/testing`. Nothing in `src/core`, `src/persistence`, `src/verification`, `src/scheduling`,
 * `src/context`, `src/budgets` or `src/progress` imports OpenCode.
 */

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

export interface TimerHandle {
  cancel(): void
}

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): TimerHandle
  clearTimeout(handle: TimerHandle): void
  sleep(ms: number): Promise<void>
}

export interface StorageEntry {
  readonly key: string
  readonly value: Json
}

export interface StoragePort {
  get(key: string): Promise<Json | undefined>
  set(key: string, value: Json): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{ entries: readonly StorageEntry[]; next?: string }>
}

export interface CommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly durationMs: number
}

export interface CommandRunner {
  run(input: { command: string; cwd: string; timeoutMs: number; env?: Record<string, string> }): Promise<CommandResult>
}

export interface FileWatchHandle {
  close(): void
}

export interface FileSystemPort {
  exists(path: string): Promise<boolean>
  readFile(path: string, maxBytes: number): Promise<string | undefined>
  /** Watch a path (file or directory). Returns a handle; implementations may debounce internally. */
  watch(path: string, options: { recursive: boolean }, onChange: (path: string) => void): FileWatchHandle
}

export interface SessionInfo {
  readonly id: string
  readonly parentID?: string
  readonly directory?: string
  readonly title?: string
  readonly archived?: boolean
  readonly projectID?: string
  readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
  /** Cumulative session usage reported by the host, when available. */
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly costUsd?: number
}

export interface UsageDeltaEvent {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly costUsd?: number
  readonly source: "step" | "title" | "compaction" | "generate"
  readonly messageID?: string
}

export type HostEvent =
  | { readonly type: "execution.started"; readonly sessionID: string }
  | { readonly type: "execution.succeeded"; readonly sessionID: string }
  | { readonly type: "execution.failed"; readonly sessionID: string; readonly error: string }
  | { readonly type: "execution.interrupted"; readonly sessionID: string; readonly reason: string }
  | { readonly type: "step.ended"; readonly sessionID: string; readonly usage: UsageDeltaEvent; readonly files: readonly string[] }
  | { readonly type: "usage"; readonly sessionID: string; readonly usage: UsageDeltaEvent }
  | {
      readonly type: "tool"
      readonly sessionID: string
      readonly tool: string
      readonly ok: boolean
      readonly signature: string
      readonly title?: string
      readonly error?: string
      readonly callID?: string
    }
  | { readonly type: "permission.asked"; readonly sessionID: string; readonly requestID: string; readonly action: string; readonly resources: readonly string[] }
  | { readonly type: "permission.replied"; readonly sessionID: string; readonly requestID: string; readonly reply: string }
  | { readonly type: "session.deleted"; readonly sessionID: string }
  | { readonly type: "session.created"; readonly sessionID: string; readonly parentID?: string }
  | { readonly type: "compaction.ended"; readonly sessionID: string }
  | {
      readonly type: "retry.scheduled"
      readonly sessionID: string
      readonly attempt: number
      readonly at: number
      readonly error: string
    }
  | { readonly type: "inbox.enqueued"; readonly sessionID: string; readonly inboxID: string; readonly kind: string; readonly metadata?: Record<string, unknown> }
  | { readonly type: "inbox.delivered"; readonly sessionID: string; readonly inboxID: string }
  | { readonly type: "mcp.event"; readonly server: string; readonly event: string; readonly data: unknown }
  | { readonly type: "native.goal"; readonly sessionID: string; readonly status: string | null }

export interface BackgroundWork {
  readonly kind: "shell" | "subagent" | "codemode" | "image" | "video"
  readonly sessionID: string
  readonly id: string
  readonly description?: string
}

export interface GenerateResult {
  readonly text: string
  readonly tokens?: { readonly input: number; readonly output: number; readonly reasoning: number; readonly cacheRead: number; readonly cacheWrite: number }
  readonly costUsd?: number
}

export interface NativeGoalState {
  readonly id: string
  readonly status: "active" | "paused" | "complete"
  readonly objective: string
}

export interface WorkspaceState {
  readonly changedFiles: readonly string[]
  readonly fingerprint: string
  readonly vcs: "git" | "none" | "unknown"
  /**
   * `content` means the fingerprint hashes changed content, so it can safely distinguish two edits
   * with the same status and line counts. `metadata` (status/line counts only) and `none` are not
   * strong enough to reuse a reviewer verdict or a `met` criterion.
   */
  readonly fingerprintKind?: "content" | "metadata" | "none"
}

export interface AdmitInput {
  readonly sessionID: string
  readonly text: string
  readonly description?: string
  readonly metadata: Record<string, unknown>
  /** Deterministic id so a retry after a crash cannot admit twice. */
  readonly id?: string
  readonly delivery?: "steer" | "queue"
}

export interface HostCapabilities {
  readonly instructionsEntry: boolean
  readonly automation: boolean
  readonly nativeGoal: boolean
  readonly version: string
  /** Same-turn continuation through the idle hook when the host exposes it. */
  readonly sameTurnContinuation?: boolean
  /** Cross-turn idle-event fallback when the idle hook is unavailable. */
  readonly crossTurnFallback?: boolean
  /** Hook names detected on the installed host at startup. */
  readonly hooks?: readonly string[]
  readonly subagents?: boolean
  readonly worktrees?: boolean
  readonly toolHooks?: boolean
}

export interface ModelCapabilityInfo {
  readonly providerID?: string
  readonly modelID?: string
  readonly variants: readonly string[]
  readonly reasoningEfforts: readonly string[]
  readonly tools: boolean
  readonly context?: number
  readonly output?: number
  readonly compatible: boolean
  readonly reason?: string
}

export interface DelegateInput {
  readonly parentSessionID: string
  readonly runID: string
  readonly role: "planner" | "implementation" | "research" | "reviewer" | "verification"
  readonly prompt: string
  readonly title: string
  readonly depth: number
  readonly directory?: string
  readonly worktree?: boolean
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly modelID: string }
  readonly taskID?: string
}

export interface DelegateResult {
  readonly sessionID: string
  readonly directory?: string
  readonly worktree?: string
}

/**
 * Everything the controller needs from OpenCode. Implementations must never widen permissions:
 * `assertPermission` asks the host's own permission system, and nothing here can approve a request.
 */
export interface HostPort {
  readonly capabilities: HostCapabilities
  /** Identity of this server process; a lease owned by another owner must not be stolen. */
  readonly owner: string
  readonly directory: string
  readonly projectID: string
  readonly workspaceCanonical: string

  sessionInfo(sessionID: string): Promise<SessionInfo | undefined>
  /** Number of inbox items that have not been delivered yet. */
  pendingInput(sessionID: string): Promise<number>
  pendingPermissions(sessionID: string): Promise<readonly { requestID: string; action: string; resources: readonly string[] }[]>
  pendingForms(sessionID: string): Promise<number>
  /** Ordered messages, used for evidence and authoritative usage reconciliation. */
  sessionMessages(
    sessionID: string,
  ): Promise<
    readonly {
      id: string
      type: string
      tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
      costUsd?: number
    }[]
  >
  /** Observable text of the most recent assistant message (never private reasoning). */
  lastAssistantText(sessionID: string): Promise<string | undefined>

  admit(input: AdmitInput): Promise<{ inboxID?: string }>
  /**
   * Remove a queued (not yet delivered) admitted prompt. Used to retract an admission that lost a
   * fence race with pause/cancel/edit. Implementations must not throw when the host has no inbox
   * API; the controller falls back to interrupting the session.
   */
  cancelAdmission(sessionID: string, inboxID: string): Promise<void>
  interrupt(sessionID: string, resume: boolean): Promise<void>
  compact(sessionID: string): Promise<void>
  putInstructionEntry(sessionID: string, key: string, value: string): Promise<void>
  removeInstructionEntry(sessionID: string, key: string): Promise<void>

  generateInSession(sessionID: string, prompt: string): Promise<GenerateResult>
  generateStateless(input: {
    model: { providerID: string; modelID: string }
    system?: string
    prompt: string
  }): Promise<GenerateResult>

  /** Ask the host's permission system. Rejects when denied. Never auto-approves. */
  assertPermission(input: {
    sessionID: string
    action: string
    resources: readonly string[]
    metadata?: Record<string, unknown>
  }): Promise<void>

  workspace(): Promise<WorkspaceState>
  nativeGoal(sessionID: string): Promise<NativeGoalState | undefined>
  /** Pause a native `/goal` through the documented command surface. */
  pauseNativeGoal(sessionID: string): Promise<boolean>

  /** Inspect the session model and whether it supports the requested reasoning effort. */
  modelCapabilities?(sessionID: string, reasoningEffort?: string): Promise<ModelCapabilityInfo | undefined>
  /** Start a tracked child session for an independent subtask. */
  delegate?(input: DelegateInput): Promise<DelegateResult>
  /** Stop a child session when the parent is cancelled. */
  cancelSession?(sessionID: string): Promise<void>
  /** Optional isolated worktree for a delegated task. */
  createWorktree?(input: { name: string; branch?: string }): Promise<{ directory: string } | undefined>
  removeWorktree?(input: { directory: string; force?: boolean }): Promise<void>
}
