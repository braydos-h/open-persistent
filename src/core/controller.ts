import type { BackgroundWork, Clock, CommandRunner, FileSystemPort, HostEvent, HostPort, TimerHandle } from "./ports.js"
import type { BudgetConfig, Checkpoint, GoalContract, StartOptions, StopCondition } from "./types.js"
import { ADMISSIBLE_STATES, EMPTY_PROGRESS, TERMINAL_STATES } from "./types.js"
import {
  EMPTY_USAGE,
  bumpControl,
  clearStop,
  createContract,
  recordHistory,
  redact,
  reviseObjective,
  transition,
  truncate,
  withStop,
} from "./goal-contract.js"
import { extendBudgets, evaluateBudgets } from "../budgets/accounting.js"
import { renderGoalContext } from "../context/checkpoint.js"
import { kickoffPrompt } from "../context/prompts.js"
import { ContinuationEngine, INSTRUCTION_KEY, newRuntime, type BoundaryOutcome, type RunRuntime } from "./continuation.js"
import { RunStore, createCheckpoint } from "../persistence/store.js"
import { planRecovery } from "../persistence/recovery.js"
import { RestScheduler, type WakeEvent } from "../scheduling/scheduler.js"
import { interpret } from "../scheduling/events.js"
import { KeyedMutex, PROCESS_MUTEX, sessionKey, stateKey } from "./lock.js"
import { canTransition as canTransitionTo } from "./state-machine.js"
import { errorMessage } from "./errors.js"
import { DEFAULT_CONFIG, type PersistentConfig } from "../config.js"
import { StructuredLogger, type LogRecord } from "../telemetry/logger.js"
import { renderExecutionReport } from "../telemetry/report.js"
import {
  addAudit,
  acknowledgeNotifications,
  addStopCondition,
  conflictsFor,
  emptyCircuit,
  emptyImprovement,
  emptyRetry,
  recordAssumption,
  recordDecision,
  recordFailedApproach,
  recordNotification,
  stopConditionMatchedByEvent,
  toPersistentState,
  upsertSubagent,
} from "../goals/index.js"
import { applyUserSteering, extractConstraintInstruction, extractPriorityInstruction, isExplicitCancellation } from "../steering/feedback.js"
import { addTasks, nextPlanRevision } from "../goals/task-graph.js"
import {
  canDelegate,
  cancelSubagents,
  finishSubagent,
  newSubagentRecord,
  subagentPrompt,
  type AgentRole,
} from "../agents/coordinator.js"
import { worktreeName } from "../agents/worktrees.js"
import { classifyFailure, circuitAfterSuccess, nextRetryDecision, refreshCircuit, retrySuccess } from "../resources/retries.js"
import { checkToolBoundary } from "../security/boundaries.js"

export interface ControllerOptions {
  readonly host: HostPort
  readonly store: RunStore
  readonly clock: Clock
  readonly fs: FileSystemPort
  readonly commands: CommandRunner
  readonly leaseMs?: number
  readonly defaultRestIntervalMs?: number
  readonly defaultRestPolls?: number
  readonly dedupWindowMs?: number
  readonly maxRestMs?: number
  readonly log?: (message: string, data?: Record<string, unknown>) => void
  readonly onChange?: (contract: GoalContract) => void
  /** Shared with the engine and other controller instances in this process. */
  readonly mutex?: KeyedMutex
  /** Merged project/global/plugin configuration. */
  readonly config?: PersistentConfig
  /** Structured logger; created from config when omitted. */
  readonly telemetry?: StructuredLogger
}

export interface CommandResult {
  readonly ok: boolean
  readonly message: string
  readonly contract?: GoalContract
}

const DEFAULT_LEASE_MS = 30_000
const WRITE_ATTEMPTS = 3

/**
 * The host-side controller.
 *
 * It owns admission, leases, commands, event fan-in and recovery. It never makes a model call
 * itself: model work happens only inside {@link ContinuationEngine} at a boundary or a wake.
 */
export class PersistentController {
  readonly scheduler: RestScheduler
  readonly engine: ContinuationEngine
  readonly config: PersistentConfig
  readonly telemetry: StructuredLogger
  private readonly runtimes = new Map<string, RunRuntime>()
  private readonly sessionRun = new Map<string, string>()
  private readonly executionStarted = new Map<string, number>()
  private readonly retryTimers = new Map<string, TimerHandle>()
  private readonly pendingControls = new Set<string>()
  private readonly controlWaiters = new Map<string, Set<() => void>>()
  private readonly logSeq = new Map<string, number>()
  private readonly leaseMs: number
  private readonly log: (message: string, data?: Record<string, unknown>) => void
  private readonly mutex: KeyedMutex
  private heartbeat: TimerHandle | undefined
  private disposed = false

  constructor(private readonly options: ControllerOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
    this.config = options.config ?? DEFAULT_CONFIG
    this.telemetry =
      options.telemetry ??
      new StructuredLogger({
        level: this.config.logging.level,
        debug: this.config.logging.debug,
        file: this.config.logging.file,
        maxFileBytes: this.config.logging.maxBytes,
        backups: this.config.logging.backups,
      })
    const givenLog = options.log
    this.log = (message, data) => {
      this.telemetry.info("controller", data, message)
      if (givenLog) givenLog(message, data)
      if (data && typeof data["runID"] === "string") this.persistLog(data["runID"], { level: "info", event: "controller", message, data })
    }
    this.mutex = options.mutex ?? PROCESS_MUTEX
    const rest = this.config.rest
    this.scheduler = new RestScheduler({
      clock: options.clock,
      fs: options.fs,
      commands: options.commands,
      directory: options.host.directory,
      workspace: () => options.host.workspace(),
      dedupWindowMs: options.dedupWindowMs ?? rest.dedupWindowMs,
      defaultDebounceMs: rest.defaultDebounceMs,
      maxBackoffMs: rest.maxBackoffMs,
      maxRestMs: options.maxRestMs ?? rest.maxRestMs,
      externalTimeoutMs: rest.externalTimeoutMs,
      wakeRateLimit: rest.wakeRateLimit,
      wakeRateWindowMs: rest.wakeRateWindowMs,
      authorize: async (runID, command) => {
        const contract = await options.store.get(runID)
        if (!contract) throw new Error("the run no longer exists")
        await options.host.assertPermission({
          sessionID: contract.sessionID,
          action: "shell",
          resources: [command],
          metadata: { source: "opencode-persistent", wait: "external" },
        })
      },
      onWake: (event) => this.onWake(event),
      onError: (error, context) => this.log("scheduler error", { ...context, error: errorMessage(error) }),
    })
    this.engine = new ContinuationEngine({
      host: options.host,
      store: options.store,
      clock: options.clock,
      fs: options.fs,
      commands: options.commands,
      scheduler: this.scheduler,
      runtime: (runID) => this.runtime(runID),
      defaultRestIntervalMs: options.defaultRestIntervalMs ?? rest.defaultIntervalMs,
      defaultRestPolls: options.defaultRestPolls ?? rest.defaultPolls,
      leaseMs: this.leaseMs,
      mutex: this.mutex,
      log: this.log,
      controlPending: (runID) => this.pendingControls.has(runID),
      settleControl: (runID) => this.settleControl(runID),
    })
  }

  private async settleControl(runID: string): Promise<void> {
    while (this.pendingControls.has(runID)) {
      await new Promise<void>((resolve) => {
        const waiters = this.controlWaiters.get(runID) ?? new Set<() => void>()
        waiters.add(resolve)
        this.controlWaiters.set(runID, waiters)
      })
    }
  }

  private clearPendingControl(runID: string): void {
    this.pendingControls.delete(runID)
    const waiters = this.controlWaiters.get(runID)
    if (!waiters) return
    this.controlWaiters.delete(runID)
    for (const resolve of waiters) resolve()
  }

  private persistLog(runID: string, input: { level: string; event: string; message: string; data?: Record<string, unknown> }): void {
    const seq = (this.logSeq.get(runID) ?? 0) + 1
    this.logSeq.set(runID, seq)
    const record: LogRecord = {
      ts: this.options.clock.now(),
      level: input.level as LogRecord["level"],
      event: input.event,
      message: input.message,
      runID,
      ...(input.data ? { data: input.data } : {}),
    }
    void this.options.store
      .putLog(runID, seq, record)
      .then(() => this.options.store.pruneLogs(runID, 500))
      .catch(() => undefined)
  }

  // ---------------------------------------------------------------- lifecycle

  /** Reconcile durable state at startup. Safe to call more than once. */
  async recover(): Promise<readonly { runID: string; action: string; reason: string }[]> {
    const plans = await planRecovery({
      host: this.options.host,
      store: this.options.store,
      now: this.options.clock.now(),
      leaseMs: this.leaseMs,
      projectID: this.options.host.projectID,
      log: this.log,
    })
    const applied: { runID: string; action: string; reason: string }[] = []
    for (const plan of plans) {
      const done = await this.mutex.run(stateKey(plan.runID), async () => {
        const current = await this.options.store.get(plan.runID)
        if (!current) return false
        const stored = await this.options.store.replace(current, plan.contract)
        if (!stored) return false
        this.emit(stored)
        return true
      })
      if (!done) continue
      for (const opID of plan.abortedOperations) {
        const op = await this.options.store.getOperation(plan.runID, opID)
        if (op && op.state === "intent")
          await this.options.store.putOperation({
            ...op,
            state: "aborted",
            at: this.options.clock.now(),
            detail: { reason: "process restarted before the operation committed" },
          })
      }
      applied.push({ runID: plan.runID, action: plan.action, reason: plan.reason })
      if (plan.action === "resume") {
        // Resume by admitting a fresh continuation: never replay an interrupted operation. The
        // engine's shared gate re-checks budget, native Goal Mode and permissions.
        await this.engine.admitContinuation(plan.runID, "resuming after a restart; re-check the current state before continuing")
      } else {
        await this.retractAdmission(plan.contract, plan.contract)
        this.scheduler.disarm(plan.runID)
      }
    }
    return applied
  }

  /** Keep leases fresh for every run this process owns, including long model calls. */
  startHeartbeat(): void {
    if (this.heartbeat) return
    const interval = Math.max(1_000, Math.floor(this.leaseMs / 3))
    const tick = () => {
      void this.renewLeases()
      if (!this.disposed) this.heartbeat = this.options.clock.setTimeout(tick, interval)
    }
    this.heartbeat = this.options.clock.setTimeout(tick, interval)
  }

  private async renewLeases(): Promise<void> {
    const now = this.options.clock.now()
    for (const contract of await this.options.store.list()) {
      if (contract.lease.owner !== this.options.host.owner) continue
      if (contract.lease.expiresAt - now > this.leaseMs / 2) continue
      if (contract.projectID !== this.options.host.projectID) continue
      const stored = await this.mutex.run(stateKey(contract.runID), () =>
        this.options.store.touchLease(contract.runID, contract.lease.owner, contract.lease.epoch, now + this.leaseMs),
      )
      if (stored) this.emit(stored)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.heartbeat) this.options.clock.clearTimeout(this.heartbeat)
    this.heartbeat = undefined
    for (const timer of this.retryTimers.values()) this.options.clock.clearTimeout(timer)
    this.retryTimers.clear()
    this.scheduler.disarmAll()
    // Never leave child agents running without their parent controller after unload.
    try {
      for (const contract of await this.options.store.list()) {
        if (contract.projectID !== this.options.host.projectID) continue
        for (const item of contract.subagents) {
          if ((item.status === "running" || item.status === "pending") && item.sessionID) {
            await this.options.host.cancelSession?.(item.sessionID)
          }
        }
      }
    } catch {
      // Cleanup is best effort and must never throw during plugin unload.
    }
  }

  // ---------------------------------------------------------------- commands

  async start(sessionID: string, options: StartOptions): Promise<CommandResult> {
    const { host, store, clock } = this.options
    return this.mutex.run(sessionKey(sessionID), async () => {
      if ((await store.mode(sessionID)) === "off") {
        return { ok: false, message: "Persistent Mode is explicitly disabled for this session. Run /persistent on first." }
      }
      const existing = await store.bySession(sessionID)
      if (existing && !TERMINAL_STATES.includes(existing.state) && existing.state !== "FAILED")
        return {
          ok: false,
          message: `This session already has a persistent run (${existing.runID}, ${existing.state}). Use /persistent status, pause or cancel first.`,
          contract: existing,
        }
      if (existing) await this.retractAdmission(existing, existing)

      const native = await host.nativeGoal(sessionID)
      if (native?.status === "active") {
        if (!options.takeover)
          return {
            ok: false,
            message:
              "A native /goal is active on this session. Persistent Mode and native Goal Mode must never drive the same session. Run `/goal pause` first, or start with --takeover to pause it for you.",
          }
        const paused = await host.pauseNativeGoal(sessionID)
        if (!paused) return { ok: false, message: "Could not pause the native goal; refusing to start a second controller." }
        const after = await host.nativeGoal(sessionID)
        if (after?.status === "active") return { ok: false, message: "The native goal is still active after pausing; refusing to start." }
      }

      const defaults = this.config.defaults
      const reasoningEffort = options.reasoningEffort ?? defaults.reasoningEffort
      const model = options.model ?? defaults.model
      if (reasoningEffort && host.modelCapabilities) {
        const capability = await host.modelCapabilities(sessionID, reasoningEffort)
        if (capability && !capability.compatible) {
          return {
            ok: false,
            message: `Incompatible model${capability.modelID ? ` ${capability.providerID ?? ""}/${capability.modelID}` : ""}: ${capability.reason ?? `reasoning effort ${reasoningEffort} is not supported`}`,
          }
        }
      } else if (host.modelCapabilities) {
        const capability = await host.modelCapabilities(sessionID)
        if (capability && !capability.compatible) {
          return { ok: false, message: `Incompatible model: ${capability.reason ?? "the model cannot run Persistent Mode"}` }
        }
      }

      const now = clock.now()
      let contract: GoalContract
      try {
        contract = createContract({
          runID: `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          sessionID,
          projectID: host.projectID,
          directory: host.directory,
          workspaceCanonical: host.workspaceCanonical,
          objective: options.objective,
          ...(options.expectedOutcome ? { expectedOutcome: options.expectedOutcome } : {}),
          ...(options.secondaryObjectives ? { secondaryObjectives: options.secondaryObjectives } : {}),
          ...(options.constraints ? { constraints: options.constraints } : {}),
          ...(options.criteria ? { criteria: options.criteria } : {}),
          ...(options.assumptions ? { assumptions: options.assumptions } : {}),
          ...(options.stopConditions ? { stopConditions: options.stopConditions } : {}),
          ...(options.tasks ? { tasks: options.tasks } : {}),
          checks: options.checks ?? defaults.verification.checks,
          budgets: { ...defaults.budgets, ...(options.budgets ?? {}) },
          reviewerModel: options.reviewerModel ?? defaults.reviewerModel,
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          agent: options.agent ?? defaults.agent,
          autoResumeAfterRestart: options.autoResumeAfterRestart ?? defaults.autoResumeAfterRestart,
          ...(options.restUntil ? { waits: options.restUntil } : {}),
          owner: host.owner,
          now,
          leaseMs: this.leaseMs,
        })
        contract = {
          ...contract,
          verification: { ...contract.verification, ...defaults.verification, checks: options.checks ?? defaults.verification.checks },
        }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
      const conflicts = conflictsFor(contract)
      if (conflicts.length > 0) return { ok: false, message: `Conflicting requirements: ${conflicts.join("; ")}` }

      const startsResting = (options.restUntil?.length ?? 0) > 0
      // Persist each lifecycle step so a crash at any point leaves a valid, resumable record.
      await store.put(contract)
      let started = { ...transition(contract, "INITIALIZING", "initializing execution environment", now), enabled: true }
      await store.put(started)
      started = transition(started, "PLANNING", "establishing execution strategy", now)
      if (contract.tasks.length > 0) started = recordDecision(started, `initial plan with ${contract.tasks.length} task(s)`, "system", now)
      await store.put(started)
      started = startsResting
        ? transition(started, "RESTING", "resting until a wake condition fires", now)
        : transition(started, "EXECUTING", "plan ready; starting work", now)
      await store.put(started)
      await store.linkSession(sessionID, started.runID)
      this.emit(started)
      this.log("run started", { runID: started.runID, sessionID, tasks: started.tasks.length, reasoningEffort })

      try {
        await host.putInstructionEntry(sessionID, INSTRUCTION_KEY, renderGoalContext(started))
      } catch (error) {
        this.log("could not set the instruction entry", { runID: started.runID, error: errorMessage(error) })
      }

      if (startsResting) {
        this.scheduler.arm(started.runID, started.waits)
        return {
          ok: true,
          message: `Persistent run ${started.runID} created and resting. It makes no model calls until a wake condition fires.`,
          contract: started,
        }
      }

      // Initial admission shares the same budget/native/permission/input gate as every other path.
      const admitted = await this.engine.admitInitial(started.runID, kickoffPrompt(started))
      if (admitted.action === "admitted") {
        if (admitted.contract) this.emit(admitted.contract)
        return {
          ok: true,
          message: `Persistent run ${started.runID} started.`,
          contract: admitted.contract ?? started,
        }
      }
      if (admitted.action === "none" || admitted.action === "waiting-approval" || admitted.action === "waiting-input") {
        // A pending user message or permission request parked the run without losing the objective.
        if (admitted.contract) this.emit(admitted.contract)
        return {
          ok: true,
          message: `Persistent run ${started.runID} started (${admitted.reason}).`,
          contract: admitted.contract ?? started,
        }
      }
      return {
        ok: false,
        message: admitted.reason,
        ...(admitted.contract ? { contract: admitted.contract } : {}),
      }
    })
  }

  private disarmRetry(runID: string): void {
    const timer = this.retryTimers.get(runID)
    if (timer) this.options.clock.clearTimeout(timer)
    this.retryTimers.delete(runID)
  }

  async pause(
    sessionID: string,
    reason = "Paused by the user",
    code: "paused" | "native_goal_conflict" = "paused",
  ): Promise<CommandResult> {
    let previous: GoalContract | undefined
    let childSessionIDs: readonly string[] = []
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "PAUSED") return contract
      if (TERMINAL_STATES.includes(contract.state)) return undefined
      const cancelled = cancelSubagents(
        withStop(transition(bumpControl(contract, now), "PAUSED", reason, now), { code, message: reason, at: now }),
        now,
      )
      childSessionIDs = cancelled.sessionIDs
      return addAudit(recordNotification(cancelled.contract, "info", reason, now), {
        at: now,
        kind: "control",
        action: "pause",
        ok: true,
        detail: reason,
        sessionID,
      })
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    for (const childID of childSessionIDs) {
      try {
        await this.options.host.cancelSession?.(childID)
      } catch {
        // Best effort child cleanup.
      }
    }
    // Stop in-flight model work so a pause takes effect immediately.
    try {
      await this.options.host.interrupt(sessionID, false)
    } catch (error) {
      this.log("interrupt after pause failed", { runID: result.contract.runID, error: errorMessage(error) })
    }
    this.log("run paused", { runID: result.contract.runID, sessionID, reason })
    return { ok: true, message: `Paused: ${truncate(result.contract.objective.current, 120)}`, contract: result.contract }
  }

  async resume(sessionID: string): Promise<CommandResult> {
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return { ok: false, message: "No persistent run for this session." }
    if (
      !["PAUSED", "BLOCKED", "RESTING", "WAITING_FOR_APPROVAL", "WAITING_FOR_USER", "FAILED", "DISABLED"].includes(contract.state)
    )
      return { ok: false, message: `The run is ${contract.state} and does not need resuming.`, contract }
    if (contract.stopReason?.code === "budget_exhausted") {
      const budget = evaluateBudgets(contract.budgets, contract.usage, contract.iteration, contract.consecutiveFailures)
      if (budget.exhausted)
        return {
          ok: false,
          message: `The budget is exhausted (${budget.reasons.join("; ")}). Extend it first with /persistent budget.`,
          contract,
        }
    }
    const circuit = refreshCircuit(contract.circuit, this.options.clock.now())
    if (circuit.state === "open" && circuit.openUntil !== undefined && this.options.clock.now() < circuit.openUntil) {
      return {
        ok: false,
        message: `The circuit breaker is open until ${new Date(circuit.openUntil).toISOString()}.`,
        contract,
      }
    }

    const native = await this.options.host.nativeGoal(sessionID)
    if (native?.status === "active")
      return { ok: false, message: "A native /goal is active on this session; resume is refused to keep a single controller." }

    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (current, now) => {
      previous = current
      return transition(
        clearStop(bumpControl({
          ...current,
          enabled: true,
          lease: { owner: this.options.host.owner, epoch: current.lease.epoch + 1, acquiredAt: now, expiresAt: now + this.leaseMs },
          waits: [],
          approvals: [],
          circuit,
        }, now)),
        "EXECUTING",
        "resumed by the user",
        now,
      )
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    const outcome = await this.engine.admitContinuation(result.contract.runID, "the user resumed the run")
    if (outcome.action === "admitted" || outcome.action === "none") {
      this.log("run resumed", { runID: result.contract.runID, sessionID })
      return {
        ok: true,
        message: outcome.action === "none" ? `Resumed; ${outcome.reason}.` : "Resumed.",
        contract: outcome.contract ?? result.contract,
      }
    }
    return {
      ok: false,
      message: outcome.reason,
      contract: outcome.contract ?? result.contract,
    }
  }

  async cancel(sessionID: string, reason = "Cancelled by the user"): Promise<CommandResult> {
    let previous: GoalContract | undefined
    let childSessionIDs: readonly string[] = []
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "CANCELLED") return contract
      const cancelled = cancelSubagents(
        withStop(transition(bumpControl(contract, now), "CANCELLED", reason, now), {
          code: "cancelled",
          message: reason,
          at: now,
        }),
        now,
      )
      childSessionIDs = cancelled.sessionIDs
      return addAudit(recordNotification(cancelled.contract, "info", reason, now), {
        at: now,
        kind: "control",
        action: "cancel",
        ok: true,
        detail: reason,
        sessionID,
      })
    })
    if (!result.ok || !result.contract) return result
    // Cancellation must prevent any further admission, including a scheduled wake or one that is
    // already queued in the host inbox.
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    for (const childID of childSessionIDs) {
      try {
        await this.options.host.cancelSession?.(childID)
      } catch (error) {
        this.log("could not cancel a child session", { runID: result.contract.runID, childID, error: errorMessage(error) })
      }
    }
    try {
      await this.options.host.interrupt(sessionID, false)
    } catch (error) {
      this.log("interrupt after cancel failed", { runID: result.contract.runID, error: errorMessage(error) })
    }
    this.log("run cancelled", { runID: result.contract.runID, sessionID, reason })
    return { ok: true, message: "Cancelled. No further continuation will be admitted.", contract: result.contract }
  }

  async edit(sessionID: string, text: string): Promise<CommandResult> {
    let previous: GoalContract | undefined
    let failure: string | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "CANCELLED") return undefined
      const revised = reviseObjective(contract, text, now, "user")
      const conflicts = conflictsFor(revised)
      if (conflicts.length > 0) {
        failure = `Conflicting requirements: ${conflicts.join("; ")}`
        return undefined
      }
      const base = ADMISSIBLE_STATES.includes(revised.state)
        ? revised
        : transition(
            clearStop({ ...revised, waits: [], approvals: [], enabled: true, retry: { ...revised.retry, attempts: 0, nextAt: undefined }, circuit: { state: "closed", failures: 0 } }),
            "EXECUTING",
            "objective revised",
            now,
          )
      return addAudit(
        { ...base, history: [...base.history, { at: now, kind: "goal" as const, state: base.state, message: `objective revised to revision ${revised.objective.revision}`, data: { revision: revised.objective.revision } }].slice(-200) },
        { at: now, kind: "control", action: "edit-objective", ok: true, sessionID },
      )
    })
    if (failure) return { ok: false, message: failure }
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    try {
      await this.options.host.putInstructionEntry(sessionID, INSTRUCTION_KEY, renderGoalContext(result.contract))
    } catch {
      // The next boundary re-asserts the entry.
    }
    const outcome = await this.engine.admitContinuation(result.contract.runID, "the user revised the objective")
    if (outcome.action !== "admitted" && outcome.action !== "none")
      return { ok: false, message: outcome.reason, contract: outcome.contract ?? result.contract }
    this.log("objective revised", { runID: result.contract.runID, revision: result.contract.objective.revision })
    return {
      ok: true,
      message: `Objective revised to revision ${result.contract.objective.revision}. Plan updated; affected completed work requires revalidation.`,
      contract: outcome.contract ?? result.contract,
    }
  }

  async budget(sessionID: string, extension: Partial<BudgetConfig>): Promise<CommandResult> {
    const before = await this.options.store.bySession(sessionID)
    let previous: GoalContract | undefined
    let failure: string | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "CANCELLED") return undefined
      let budgets: BudgetConfig
      try {
        // The command surface is the user, so this is explicit authorisation.
        budgets = extendBudgets(contract.budgets, extension, true)
      } catch (error) {
        failure = errorMessage(error)
        return undefined
      }
      const reviewed =
        budgets.maxReviewerRetries === contract.budgets.maxReviewerRetries
          ? contract
          : { ...contract, reviewer: { ...contract.reviewer, retries: budgets.maxReviewerRetries } }
      const noted = addAudit(
        recordHistory(
          { ...reviewed, budgets },
          { kind: "budget", message: "budgets updated by the user", data: { ...extension } },
          now,
        ),
        { at: now, kind: "control", action: "budget", ok: true, detail: JSON.stringify(extension), sessionID },
      )
      if (noted.stopReason?.code === "budget_exhausted") {
        const status = evaluateBudgets(budgets, noted.usage, noted.iteration, noted.consecutiveFailures)
        if (!status.exhausted) {
          return transition(clearStop({ ...noted, waits: [], approvals: [], circuit: { state: "closed", failures: 0 } }), "EXECUTING", "budget extended", now)
        }
      }
      return noted
    })
    if (failure) return { ok: false, message: failure }
    if (!result.ok || !result.contract) return result
    let contract = result.contract
    if (before?.stopReason?.code === "budget_exhausted" && contract.state === "EXECUTING") {
      this.scheduler.disarm(contract.runID)
      await this.retractAdmission(previous, contract)
      const outcome = await this.engine.admitContinuation(contract.runID, "the user extended the budget")
      if (outcome.action !== "admitted" && outcome.action !== "none")
        return { ok: false, message: outcome.reason, contract: outcome.contract ?? contract }
      contract = outcome.contract ?? contract
    }
    return { ok: true, message: "Budgets updated.", contract }
  }

  async checkpoint(sessionID: string): Promise<CommandResult & { checkpoint?: Checkpoint }> {
    let written: Checkpoint | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      const checkpoint = createCheckpoint(contract, now)
      written = checkpoint
      return { ...contract, checkpoint, checkpointCount: checkpoint.seq, updatedAt: now }
    })
    if (!result.ok || !result.contract) return result
    if (!written) return result
    await this.options.store.putCheckpoint(result.contract.runID, written)
    await this.options.store.pruneCheckpoints(result.contract.runID, 20)
    return { ...result, checkpoint: written, message: `Checkpoint ${written.seq} written.` }
  }

  async status(sessionID: string): Promise<GoalContract | undefined> {
    const contract = await this.options.store.bySession(sessionID)
    if (!contract || contract.projectID !== this.options.host.projectID) return undefined
    return contract
  }

  async list(): Promise<readonly GoalContract[]> {
    return (await this.options.store.list()).filter((contract) => contract.projectID === this.options.host.projectID)
  }

  async history(sessionID: string, limit = 20): Promise<readonly Checkpoint[]> {
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return []
    return this.options.store.listCheckpoints(contract.runID, limit)
  }

  /** Record a user instruction delivered while the run is active. */
  async steer(
    sessionID: string,
    text: string,
    messageID?: string,
    options: { readonly priority?: "normal" | "priority"; readonly queue?: "steer" | "queue" } = {},
  ): Promise<CommandResult> {
    if (isExplicitCancellation(text)) return this.cancel(sessionID, text.trim())
    const constraint = extractConstraintInstruction(text)
    const prefixed = extractPriorityInstruction(constraint ?? text)
    const priority = options.priority ?? (prefixed.priority ? "priority" : "normal")
    const instruction = prefixed.text
    const result = await this.mutate(sessionID, (contract, now) => {
      if (TERMINAL_STATES.includes(contract.state)) return undefined
      let next = applyUserSteering(
        contract,
        { text: instruction, ...(messageID ? { messageID } : {}), ...options, priority },
        now,
      )
      if (constraint) {
        const clean = truncate(constraint, 500)
        if (!next.constraints.includes(clean) && next.constraints.length < 50) {
          next = { ...next, constraints: [...next.constraints, clean] }
          next = recordHistory(next, { kind: "goal", message: `user constraint added: ${truncate(clean, 160)}`, data: { constraint: clean } }, now)
        }
      }
      if (constraint || priority === "priority") {
        const planned = addTasks(
          next.tasks,
          [{
            title: constraint ? `Apply user constraint: ${truncate(constraint, 120)}` : `Handle priority instruction: ${truncate(instruction, 120)}`,
            kind: "refinement",
            priority: constraint ? 9 : 20,
            dependencies: [],
            createdBy: "user",
          }],
          now,
          "user",
        )
        if (planned.added.length > 0) {
          next = {
            ...next,
            tasks: planned.tasks,
            plan: nextPlanRevision(next.plan, planned.tasks, now, `user ${constraint ? "constraint" : "priority instruction"} added`, next.objective.revision, planned.added[0]?.id ?? next.plan.activeTaskID),
          }
        }
      }
      const audited = addAudit(next, { at: now, kind: "control", action: constraint ? "constraint" : "steer", ok: true, detail: truncate(instruction, 120), sessionID })
      return recordHistory(audited, { kind: "steer", message: `user instruction: ${truncate(instruction, 160)}`, data: { priority, constraint: Boolean(constraint) } }, now)
    })
    if (!result.ok) return result
    return {
      ok: true,
      message:
        constraint
          ? "Constraint recorded; it is authoritative and delivered with the next continuation."
          : "Steering recorded; it is delivered with the next continuation.",
      contract: result.contract,
    }
  }

  // ---------------------------------------------------------------- extended controls

  async setMode(sessionID: string, enabled: boolean): Promise<CommandResult> {
    return enabled ? this.enable(sessionID) : this.disable(sessionID)
  }

  /** `/persistent off`: disable mode for this session and stop all automatic work. */
  async disable(sessionID: string, reason = "Persistent Mode disabled by the user"): Promise<CommandResult> {
    await this.options.store.setMode(sessionID, "off")
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return { ok: true, message: "Persistent Mode is off for this session." }
    if (contract.state === "DISABLED" || contract.state === "CANCELLED")
      return { ok: true, message: "Persistent Mode is off for this session.", contract }
    let previous: GoalContract | undefined
    let childSessionIDs: readonly string[] = []
    const result = await this.mutate(sessionID, (current, now) => {
      previous = current
      const cancelled = cancelSubagents(
        withStop(transition(bumpControl({ ...current, enabled: false }, now), "DISABLED", reason, now), {
          code: "paused",
          message: reason,
          at: now,
        }),
        now,
      )
      childSessionIDs = cancelled.sessionIDs
      return addAudit(cancelled.contract, { at: now, kind: "control", action: "off", ok: true, sessionID })
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    for (const childID of childSessionIDs) {
      try {
        await this.options.host.cancelSession?.(childID)
      } catch {
        // Best effort.
      }
    }
    try {
      await this.options.host.interrupt(sessionID, false)
    } catch (error) {
      this.log("interrupt after disable failed", { runID: result.contract.runID, error: errorMessage(error) })
    }
    return { ok: true, message: "Persistent Mode disabled for this session. Use /persistent on to re-enable.", contract: result.contract }
  }

  /** `/persistent on`: enable mode and re-open a disabled run without a restart. */
  async enable(sessionID: string): Promise<CommandResult> {
    await this.options.store.setMode(sessionID, "on")
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return { ok: true, message: "Persistent Mode is enabled for this session. Start a run with /persistent <objective>." }
    if (contract.state !== "DISABLED") {
      return { ok: true, message: `Persistent Mode is enabled (run state: ${contract.state}).`, contract }
    }
    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (current, now) => {
      previous = current
      return addAudit(
        transition(
          clearStop(bumpControl({
            ...current,
            enabled: true,
            waits: [],
            approvals: [],
            lease: { owner: this.options.host.owner, epoch: current.lease.epoch + 1, acquiredAt: now, expiresAt: now + this.leaseMs },
            retry: { ...current.retry, attempts: 0, nextAt: undefined },
            circuit: { state: "closed", failures: 0 },
          }, now)),
          "EXECUTING",
          "enabled by the user",
          now,
        ),
        { at: now, kind: "control", action: "on", ok: true, sessionID },
      )
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    const outcome = await this.engine.admitContinuation(result.contract.runID, "Persistent Mode was enabled by the user")
    if (outcome.action !== "admitted" && outcome.action !== "none")
      return { ok: false, message: outcome.reason, contract: outcome.contract ?? result.contract }
    return { ok: true, message: "Persistent Mode enabled; execution resumed.", contract: outcome.contract ?? result.contract }
  }

  /** `/persistent restart`: restart execution of the same objective from the beginning. */
  async restart(sessionID: string): Promise<CommandResult> {
    const existing = await this.options.store.bySession(sessionID)
    if (!existing) return { ok: false, message: "No persistent run for this session." }
    if (existing.state === "CANCELLED") return { ok: false, message: "This run is cancelled. Start a new run with /persistent <objective>." }
    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      if (!canTransitionTo(contract.state, "EXECUTING")) return undefined
      previous = contract
      const resetTasks = contract.tasks.map((task) => ({
        ...task,
        status: "pending" as const,
        attempts: 0,
        revalidationRequired: false,
        evidence: undefined,
        verifiedFingerprint: undefined,
        completedAt: undefined,
        updatedAt: now,
      }))
      const active = resetTasks[0]?.id
      const base: GoalContract = {
        ...contract,
        enabled: true,
        iteration: 0,
        consecutiveFailures: 0,
        stalledIterations: 0,
        strategyAttempts: 0,
        usage: EMPTY_USAGE,
        progress: EMPTY_PROGRESS,
        retry: emptyRetry(),
        circuit: emptyCircuit(),
        improvement: emptyImprovement(),
        tasks: resetTasks,
        plan: { ...contract.plan, activeTaskID: active, updatedAt: now },
        criteria: contract.criteria.map((criterion) => ({
          ...criterion,
          status: "unknown" as const,
          evidence: undefined,
          verifiedFingerprint: undefined,
          updatedAt: now,
        })),
        checkpoint: undefined,
        waits: [],
        approvals: [],
        steering: [],
        pendingFeedback: [],
        pendingEvents: [],
        subagents: [],
      }
      const { verdict: _verdict, stopReason: _stop, admission: _admission, ...rest } = base
      const bumped = bumpControl(rest, now)
      const next = transition(clearStop(bumped), "EXECUTING", "execution restarted by the user", now)
      return addAudit(recordDecision(next, "execution restarted by the user", "user", now), {
        at: now,
        kind: "control",
        action: "restart",
        ok: true,
        sessionID,
      })
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    this.disarmRetry(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    const outcome = await this.engine.admitContinuation(result.contract.runID, "the user restarted execution")
    if (outcome.action !== "admitted" && outcome.action !== "none")
      return { ok: false, message: outcome.reason, contract: outcome.contract ?? result.contract }
    return { ok: true, message: "Execution restarted.", contract: outcome.contract ?? result.contract }
  }

  /** `/persistent clear`: clear the active objective and terminate the run. */
  async clear(sessionID: string): Promise<CommandResult> {
    const existing = await this.options.store.bySession(sessionID)
    if (!existing) return { ok: true, message: "No persistent run to clear for this session." }
    const cancelled = await this.cancel(sessionID, "objective cleared by the user")
    if (!cancelled.ok || !cancelled.contract) return cancelled
    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      const { checkpoint: _checkpoint, verdict: _verdict, admission: _admission, ...rest } = contract
      const cleared: GoalContract = {
        ...rest,
        enabled: false,
        objective: { ...contract.objective, current: "", revision: contract.objective.revision + 1, revisions: [...contract.objective.revisions, { revision: contract.objective.revision + 1, text: "", at: now, by: "user" as const, note: "cleared" }].slice(-20) },
        plan: { revision: contract.plan.revision + 1, versions: contract.plan.versions.slice(-20), updatedAt: now },
        tasks: contract.tasks.map((task) => ({ ...task, status: "cancelled" as const, updatedAt: now })),
        criteria: contract.criteria.map((criterion) => ({ ...criterion, status: "unknown" as const, updatedAt: now })),
        waits: [],
        approvals: [],
        pendingFeedback: [],
        pendingEvents: [],
      }
      return addAudit(recordHistory(cleared, { kind: "goal", message: "objective cleared by the user" }, now), {
        at: now,
        kind: "control",
        action: "clear-objective",
        ok: true,
        sessionID,
      })
    })
    this.scheduler.disarm(existing.runID)
    this.disarmRetry(existing.runID)
    await this.retractAdmission(previous, result.contract ?? existing)
    return { ok: result.ok, message: result.ok ? "Objective cleared." : result.message, contract: result.contract }
  }

  /** `/persistent reset`: clear saved execution state for this session. */
  async reset(sessionID: string): Promise<CommandResult> {
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return { ok: true, message: "No saved execution state for this session." }
    this.scheduler.disarm(contract.runID)
    this.disarmRetry(contract.runID)
    await this.retractAdmission(contract, contract)
    for (const item of contract.subagents) {
      if ((item.status === "running" || item.status === "pending") && item.sessionID) {
        try {
          await this.options.host.cancelSession?.(item.sessionID)
        } catch {
          // Best effort.
        }
      }
    }
    try {
      await this.options.host.interrupt(sessionID, false)
    } catch {
      // Best effort.
    }
    await this.options.store.delete(contract.runID)
    this.sessionRun.delete(sessionID)
    this.runtimes.delete(contract.runID)
    this.log("execution state reset", { runID: contract.runID, sessionID })
    return { ok: true, message: `Saved execution state cleared for run ${contract.runID}.` }
  }

  /** `/persistent verify`: run deterministic verification immediately. */
  async verify(sessionID: string): Promise<CommandResult> {
    const contract = await this.status(sessionID)
    if (!contract) return { ok: false, message: "No persistent run for this session." }
    if (contract.state === "CANCELLED") return { ok: false, message: "This run is cancelled." }
    const pending = await this.options.host.pendingInput(sessionID)
    if (ADMISSIBLE_STATES.includes(contract.state) && pending === 0) {
      const outcome = await this.engine.runBoundary({ sessionID, background: [], forceVerification: true })
      if (outcome.contract) this.emit(outcome.contract)
      const checks = outcome.checks ?? outcome.contract?.verificationResults.at(-1)?.checks ?? []
      const failed = checks.filter((check) => check.required && check.status !== "pass")
      return {
        ok: true,
        message:
          checks.length === 0
            ? `Verification requested; no deterministic checks are configured (${outcome.action}: ${outcome.reason}).`
            : failed.length === 0
              ? `Verification passed (${checks.length} check(s)).`
              : `Verification failed: ${failed.map((check) => `${check.id}=${check.status}`).join(", ")}. Remediation ${outcome.action === "admitted" ? "started" : outcome.reason}.`,
        contract: outcome.contract ?? contract,
      }
    }
    const outcome = await this.engine.runManualVerification(contract.runID)
    if (outcome.contract) this.emit(outcome.contract)
    return { ok: true, message: outcome.reason, contract: outcome.contract ?? contract }
  }

  /** Request a user-defined stop condition check (for administrative/tool use). */
  async addStopCondition(sessionID: string, condition: StopCondition): Promise<CommandResult> {
    const result = await this.mutate(sessionID, (contract, now) => {
      if (TERMINAL_STATES.includes(contract.state)) return undefined
      const next = addStopCondition(contract, condition)
      return recordHistory(next, { kind: "goal", message: `stopping condition added: ${condition.reason}`, data: { kind: condition.kind } }, now)
    })
    return { ok: result.ok, message: result.ok ? "Stopping condition added." : result.message, contract: result.contract }
  }

  /** Inspect current/last wait state and pending events without a model call. */
  async pendingEvents(sessionID: string): Promise<{ readonly waits: GoalContract["waits"]; readonly events: GoalContract["pendingEvents"] }> {
    const contract = await this.status(sessionID)
    return { waits: contract?.waits ?? [], events: contract?.pendingEvents ?? [] }
  }

  async executionHistory(sessionID: string, limit = 50): Promise<GoalContract["history"]> {
    const contract = await this.status(sessionID)
    if (!contract) return []
    return contract.history.slice(-Math.max(1, limit))
  }

  async plan(sessionID: string): Promise<{ readonly plan?: GoalContract["plan"]; readonly tasks?: GoalContract["tasks"] }> {
    const contract = await this.status(sessionID)
    return contract ? { plan: contract.plan, tasks: contract.tasks } : {}
  }

  /** Exportable execution report (Markdown) with logs and no credentials. */
  async exportReport(sessionID: string): Promise<string> {
    const contract = await this.status(sessionID)
    if (!contract) return "No persistent run for this session."
    const storedLogs = await this.options.store.listLogs(contract.runID, 200)
    const telemetryLogs = this.telemetry.history({ runID: contract.runID, limit: 200 })
    const logs = [...telemetryLogs, ...((storedLogs as LogRecord[]) ?? [])]
    return renderExecutionReport(contract, logs, this.options.clock.now())
  }

  async logs(sessionID: string, limit = 50): Promise<readonly LogRecord[]> {
    const contract = await this.status(sessionID)
    if (!contract) return []
    const stored = (await this.options.store.listLogs(contract.runID, limit)) as LogRecord[]
    const memory = this.telemetry.history({ runID: contract.runID, limit })
    return [...memory, ...stored].slice(-limit)
  }

  async acknowledge(sessionID: string): Promise<CommandResult> {
    const result = await this.mutate(sessionID, (contract, now) => acknowledgeNotifications(contract, now))
    return { ok: result.ok, message: "Notifications acknowledged.", contract: result.contract }
  }

  stateView(contract: GoalContract) {
    return toPersistentState(contract)
  }

  // ---------------------------------------------------------------- boundary

  async handleIdle(sessionID: string, background: readonly BackgroundWork[]): Promise<BoundaryOutcome> {
    if (this.disposed) return { action: "none", reason: "controller disposed", modelCalls: 0 }
    const outcome = await this.engine.runBoundary({ sessionID, background })
    if (outcome.contract) this.emit(outcome.contract)
    return outcome
  }

  // ---------------------------------------------------------------- events

  async handleEvent(event: HostEvent): Promise<void> {
    if (this.disposed) return
    const effects = interpret(event)
    const sessionID = "sessionID" in event ? event.sessionID : undefined
    const runID = sessionID ? await this.resolveRun(sessionID) : undefined
    if (!runID) return
    const contract = await this.options.store.get(runID)
    if (!contract) return
    const runtime = this.runtime(runID)
    const isChild = sessionID !== contract.sessionID
    const now = this.options.clock.now()

    if (effects.nativeGoal) {
      // Native Goal Mode on a child session is not the parent's controller conflict.
      if (sessionID !== contract.sessionID) return
      // Native Goal Mode must never share a session with a persistent run.
      if (effects.nativeGoal.status === "active" && !TERMINAL_STATES.includes(contract.state))
        await this.pause(contract.sessionID, "native Goal Mode became active on this session", "native_goal_conflict")
      return
    }

    // Reviewer usage is recorded directly from the generate result. The host also emits a
    // `usage.recorded` event for `generate`; folding both would double count the review.
    if (effects.usage && effects.usage.source !== "generate")
      runtime.usage.push({ ...effects.usage, ...(isChild ? { child: true } : {}) })
    if (effects.tool) {
      runtime.tools.push(effects.tool)
      if (!isChild)
        await this.recordToolEvent(contract.sessionID, {
          tool: effects.tool.tool,
          ok: effects.tool.ok,
          ...(effects.tool.title ?? effects.tool.error ? { detail: effects.tool.title ?? effects.tool.error } : {}),
          ...(event.type === "tool" && event.callID ? { callID: event.callID } : {}),
        })
    }
    if (effects.files) for (const file of effects.files) runtime.files.add(file)
    if (isChild && sessionID) runtime.childSessions.add(sessionID)

    if (effects.retryScheduled && sessionID === contract.sessionID) {
      await this.mutate(contract.sessionID, (current, now) =>
        recordHistory(current, {
          kind: "retry",
          message: `host scheduled provider retry ${effects.retryScheduled!.attempt}: ${truncate(effects.retryScheduled!.error, 160)}`,
          data: { attempt: effects.retryScheduled!.attempt, at: effects.retryScheduled!.at },
        }, now),
      )
      return
    }
    if (effects.retryScheduled) return

    const owner = sessionID ?? contract.sessionID
    switch (effects.lifecycle) {
      case "started":
        this.executionStarted.set(owner, now)
        return
      case "succeeded": {
        const started = this.executionStarted.get(owner)
        if (started !== undefined) {
          runtime.activeMs += Math.max(0, now - started)
          this.executionStarted.delete(owner)
        }
        if (isChild && sessionID) {
          const record = contract.subagents.find((item) => item.sessionID === sessionID && (item.status === "running" || item.status === "pending"))
          if (record) {
            const result = (await this.options.host.lastAssistantText(sessionID)) ?? "completed"
            const updated = await this.mutate(contract.sessionID, (current, now) =>
              recordHistory(finishSubagent(current, record.id, { status: "completed", result, now }), {
                kind: "subagent",
                message: `subagent ${record.role} completed${record.taskID ? ` task ${record.taskID}` : ""}`,
                data: { subagentID: record.id, childSessionID: sessionID, status: "completed" },
              }, now),
            )
            if (updated.contract) await this.engine.wake(runID, `subagent ${record.role} completed`, result)
          }
        } else if (contract.retry.attempts > 0 || contract.circuit.failures > 0) {
          await this.mutate(contract.sessionID, (current) => ({ ...current, retry: retrySuccess(current.retry), circuit: circuitAfterSuccess(current.circuit) }))
        }
        // Parent execution success is also a wake signal for background waits.
        await this.scheduler.notify(runID, { kind: "background", detail: "session execution finished", work: "subagent" })
        return
      }
      case "failed": {
        const started = this.executionStarted.get(owner)
        if (started !== undefined) {
          runtime.activeMs += Math.max(0, now - started)
          this.executionStarted.delete(owner)
        }
        if (isChild && sessionID) {
          const record = contract.subagents.find((item) => item.sessionID === sessionID && (item.status === "running" || item.status === "pending"))
          if (record) {
            const error = effects.failure ?? "subagent failed"
            await this.mutate(contract.sessionID, (current, now) =>
              recordHistory(finishSubagent(current, record.id, { status: "failed", error, now }), {
                kind: "subagent",
                message: `subagent ${record.role} failed: ${truncate(error, 140)}`,
                data: { subagentID: record.id, childSessionID: sessionID, status: "failed" },
              }, now),
            )
            await this.scheduler.notify(runID, { kind: "background", detail: `subagent ${record.role} failed: ${error}`, work: "subagent" })
          }
          return
        }
        break
      }
      case "interrupted": {
        const started = this.executionStarted.get(owner)
        if (started !== undefined) {
          runtime.activeMs += Math.max(0, now - started)
          this.executionStarted.delete(owner)
        }
        break
      }
      case "deleted": {
        // Deleting a subagent session does not delete the run's own session.
        if (sessionID !== contract.sessionID) return
        await this.mutate(contract.sessionID, (current, now) =>
          withStop(transition(current, "CANCELLED", "the session was deleted", now), {
            code: "cancelled",
            message: "the session was deleted",
            at: now,
          }),
        )
        this.scheduler.disarm(runID)
        this.disarmRetry(runID)
        return
      }
      case "compacted": {
        // Re-assert the durable goal representation after compaction.
        try {
          await this.options.host.putInstructionEntry(contract.sessionID, INSTRUCTION_KEY, renderGoalContext(contract))
          await this.mutate(contract.sessionID, (current, now) =>
            recordHistory(current, { kind: "log", message: "restored persistent goal context after compaction" }, now),
          )
        } catch (error) {
          this.log("could not refresh the instruction entry after compaction", { runID, error: errorMessage(error) })
        }
        return
      }
      default:
        break
    }

    if (effects.lifecycle === "failed" && effects.failure) {
      let retry: { delayMs: number } | undefined
      await this.mutate(contract.sessionID, (current, now) => {
        if (!ADMISSIBLE_STATES.includes(current.state) && current.state !== "RETRYING") return current
        const classification = classifyFailure(effects.failure)
        const failures = current.consecutiveFailures + 1
        const decision = nextRetryDecision({
          retry: current.retry,
          circuit: current.circuit,
          budgets: current.budgets,
          failure: classification,
          now,
          consecutiveFailures: failures,
        })
        const base: GoalContract = {
          ...current,
          consecutiveFailures: failures,
          retry: decision.state,
          circuit: decision.circuit,
          updatedAt: now,
        }
        if (decision.retry && decision.delayMs !== undefined) {
          retry = { delayMs: decision.delayMs }
          const retrying = transition(base, "RETRYING", decision.reason, now, { delayMs: decision.delayMs })
          return recordHistory(
            recordNotification(retrying, "warning", decision.reason, now),
            { kind: "retry", message: decision.reason, data: { delayMs: decision.delayMs, kind: classification.kind } },
            now,
          )
        }
        if (decision.circuit.state === "open" && classification.kind === "transient") {
          const reason = decision.reason
          const paused = withStop(recordNotification(transition(base, "PAUSED", reason, now), "blocker", reason, now), {
            code: "circuit_open",
            message: reason,
            at: now,
          })
          return recordHistory(paused, { kind: "retry", message: reason, data: { circuit: decision.circuit } }, now)
        }
        const reason = decision.reason
        const failed = withStop(recordNotification(transition(base, "FAILED", reason, now), "failure", reason, now), {
          code: "failed",
          message: reason,
          at: now,
        })
        return recordHistory(failed, { kind: "error", message: reason, data: { kind: classification.kind } }, now)
      })
      const after = await this.options.store.get(runID)
      if (retry) {
        if (after?.state === "RETRYING") this.scheduleRetry(runID, retry.delayMs)
      } else {
        this.disarmRetry(runID)
        if (after?.state === "FAILED" || after?.state === "PAUSED") this.scheduler.disarm(runID)
      }
      return
    }

    if (effects.lifecycle === "interrupted" && effects.failure?.includes("user")) {
      if (ADMISSIBLE_STATES.includes(contract.state) || contract.state === "RETRYING") await this.pause(contract.sessionID, "stopped by the user")
      return
    }

    if (effects.permissionAsked && sessionID === contract.sessionID) {
      if (TERMINAL_STATES.includes(contract.state) || contract.state === "PAUSED" || contract.state === "DISABLED") return
      await this.mutate(contract.sessionID, (current, now) => {
        if (current.approvals.some((approval) => approval.requestID === effects.permissionAsked!.requestID)) return current
        const permission = effects.permissionAsked!
        const approvals = [...current.approvals, { requestID: permission.requestID, action: permission.action, resources: permission.resources, at: now }]
        const parked = canTransitionTo(current.state, "WAITING_FOR_APPROVAL")
          ? transition({ ...current, approvals }, "WAITING_FOR_APPROVAL", "permission requested", now, { requestID: permission.requestID, action: permission.action })
          : { ...current, approvals, updatedAt: now }
        return addAudit(recordNotification(parked, "permission", `Approval requested: ${permission.action}`, now), {
          at: now,
          kind: "permission",
          action: permission.action,
          ok: false,
          detail: permission.resources.join(", "),
          sessionID,
        })
      })
      return
    }

    if (effects.permissionReplied) {
      if (!contract.approvals.some((approval) => approval.requestID === effects.permissionReplied!.requestID)) return
      await this.mutate(contract.sessionID, (current, now) => {
        const next: GoalContract = {
          ...current,
          approvals: current.approvals.filter((approval) => approval.requestID !== effects.permissionReplied!.requestID),
          updatedAt: now,
        }
        const detail = effects.permissionReplied!.reply
        return addAudit(recordHistory(next, { kind: "decision", message: `permission ${detail}`, data: { requestID: effects.permissionReplied!.requestID } }, now), {
          at: now,
          kind: "permission",
          action: "reply",
          ok: !/deny|reject/i.test(detail),
          detail,
          sessionID,
        })
      })
      const after = await this.options.store.get(runID)
      if (after?.state === "WAITING_FOR_APPROVAL") await this.engine.wake(runID, `permission ${effects.permissionReplied.reply}`, "")
      return
    }

    if (effects.inbox && effects.inbox.kind === "delivered") {
      // Track delivery so recovery does not mistake an already-consumed admission for a queued one.
      // Preserve updatedAt: this advisory flag must not invalidate an in-flight boundary write.
      const stored = await this.options.store.markAdmissionDelivered(runID, effects.inbox.inboxID)
      if (stored) this.emit(stored)
    }

    if (effects.wake?.kind === "user" && ["RESTING", "WAITING_FOR_USER", "WAITING_FOR_APPROVAL"].includes(contract.state)) {
      // A new user message is a wake signal regardless of the configured conditions. It is already
      // a model turn, so move the run to EXECUTING without queueing a second synthetic prompt.
      const outcome = await this.engine.wake(runID, "the user sent a message", "", { userInput: true })
      if (outcome.contract) this.emit(outcome.contract)
      return
    }

    if (effects.wake?.kind === "mcp") {
      const stop = stopConditionMatchedByEvent(contract, effects.wake.server, effects.wake.event ?? "")
      if (stop) {
        await this.pause(contract.sessionID, `stopping condition reached: ${stop.reason}`)
        await this.mutate(contract.sessionID, (current, now) => {
          const stopped = { ...current, stopReason: { code: "stop_condition" as const, message: stop.reason, at: now } }
          return stopped
        })
        this.scheduler.disarm(runID)
        return
      }
    }

    if (effects.wake) {
      if (effects.wake.kind === "background" && isChild)
        await this.scheduler.notify(runID, { kind: "background", detail: `subagent ${sessionID} finished`, work: "subagent" })
      else await this.scheduler.notify(runID, effects.wake)
    }
  }

  private scheduleRetry(runID: string, delayMs: number): void {
    this.disarmRetry(runID)
    const timer = this.options.clock.setTimeout(() => {
      this.retryTimers.delete(runID)
      void this.retryRun(runID)
    }, Math.max(0, delayMs))
    this.retryTimers.set(runID, timer)
  }

  private async retryRun(runID: string): Promise<void> {
    if (this.disposed) return
    const contract = await this.options.store.get(runID)
    if (!contract || contract.state !== "RETRYING") return
    const outcome = await this.engine.admitContinuation(runID, "retrying after a transient failure")
    if (outcome.contract) this.emit(outcome.contract)
    this.log("retry attempted", { runID, action: outcome.action, reason: outcome.reason })
  }

  /** Security check called by the host tool hook before a tool executes. */
  async checkToolAllowed(sessionID: string, tool: string, input: unknown): Promise<{ readonly allowed: boolean; readonly reason?: string }> {
    const contract = await this.status(sessionID)
    if (!contract || TERMINAL_STATES.includes(contract.state) || contract.state === "DISABLED") return { allowed: true }
    return checkToolBoundary(contract.directory, tool, input, this.config.security.protectedPaths)
  }

  /** Record the start of a tool call as an intent operation for crash detection. */
  async beginToolOperation(
    sessionID: string,
    input: { readonly tool: string; readonly callID: string },
  ): Promise<void> {
    const contract = await this.status(sessionID)
    if (!contract) return
    await this.options.store.putOperation({
      opID: `tool:${input.callID}`,
      runID: contract.runID,
      kind: "tool",
      state: "intent",
      at: this.options.clock.now(),
      detail: { tool: input.tool, callID: input.callID },
    })
  }

  /** Record autonomous tool execution for audit and evidence collection. */
  async recordToolEvent(
    sessionID: string,
    input: { readonly tool: string; readonly ok: boolean; readonly detail?: string; readonly callID?: string },
  ): Promise<void> {
    const contract = await this.status(sessionID)
    if (!contract) return
    const now = this.options.clock.now()
    const result = await this.mutate(sessionID, (current, at) => {
      const detail = input.detail ? truncate(redact(input.detail), 300) : undefined
      const entry = {
        at,
        kind: "tool" as const,
        action: input.tool,
        ok: input.ok,
        ...(detail ? { detail } : {}),
        sessionID,
        tool: input.tool,
        ...(input.callID ? { callID: input.callID } : {}),
      }
      const audited = this.config.security.auditTools ? addAudit(current, entry) : current
      return recordHistory(audited, {
        kind: "tool",
        message: `${input.tool} ${input.ok ? "ok" : "failed"}${detail ? `: ${truncate(detail, 140)}` : ""}`,
      }, at)
    })
    if (input.callID && result.ok) {
      await this.options.store.putOperation({
        opID: `tool:${input.callID}`,
        runID: contract.runID,
        kind: "tool",
        state: input.ok ? "committed" : "aborted",
        at: now,
        detail: { tool: input.tool, callID: input.callID },
      })
    }
  }

  /**
   * Delegate an independent subtask to a tracked child session, respecting concurrency, depth,
   * dependency, worktree-isolation and shared-budget limits.
   */
  async delegate(
    sessionID: string,
    input: {
      readonly role: AgentRole
      readonly taskID?: string
      readonly title?: string
      readonly prompt?: string
      readonly files?: readonly string[]
      readonly isolate?: boolean
    },
  ): Promise<CommandResult & { readonly sessionID?: string; readonly subagentID?: string }> {
    let contract = await this.status(sessionID)
    if (!contract) {
      const runID = await this.resolveRun(sessionID)
      contract = runID ? await this.options.store.get(runID) : undefined
    }
    if (!contract) return { ok: false, message: "No persistent run for this session." }
    const rootSessionID = contract.sessionID
    if (!this.config.subagents.enabled) return { ok: false, message: "Subagent delegation is disabled in configuration." }
    if (TERMINAL_STATES.includes(contract.state) || contract.state === "PAUSED" || contract.state === "DISABLED")
      return { ok: false, message: `The run is ${contract.state}; delegation is not allowed.` }
    if (!this.options.host.delegate) return { ok: false, message: "This host does not support child session delegation." }
    const parentSubagent = contract.subagents.find((item) => item.sessionID === sessionID)
    const depth = (parentSubagent?.depth ?? 0) + 1
    const check = canDelegate(contract, { ...(input.taskID ? { taskID: input.taskID } : {}), role: input.role, depth, ...(input.files ? { files: input.files } : {}) })
    if (!check.allowed) return { ok: false, message: check.reason ?? "delegation is not allowed" }
    const task = input.taskID ? contract.tasks.find((item) => item.id === input.taskID) : undefined
    if (input.role === "implementation" && task?.status === "completed") return { ok: false, message: "Task is already completed." }

    let worktree: string | undefined
    const needsWorktree = check.worktreeRecommended || input.isolate === true
    if (needsWorktree) {
      if (!this.config.subagents.worktrees) {
        return { ok: false, message: check.reason ?? "overlapping file scope requires an isolated worktree" }
      }
      if (!this.options.host.createWorktree) return { ok: false, message: "This host cannot create isolated worktrees." }
      try {
        const created = await this.options.host.createWorktree({
          name: worktreeName(contract.runID, input.taskID, input.role),
        })
        worktree = created?.directory
      } catch (error) {
        this.log("could not create worktree", { runID: contract.runID, error: errorMessage(error) })
      }
      if (!worktree) return { ok: false, message: "Could not create an isolated worktree for conflicting file scope." }
    }

    const now = this.options.clock.now()
    const record = newSubagentRecord({
      role: input.role,
      parentSessionID: sessionID,
      depth,
      ...(input.taskID ? { taskID: input.taskID } : {}),
      ...(worktree ? { worktree } : {}),
      ...(input.files ?? task?.files ? { files: input.files ?? task?.files ?? [] } : {}),
      ...(input.title ? { description: input.title } : {}),
      now,
    })
    const prompt =
      input.prompt ??
      subagentPrompt(input.role, {
        objective: contract.objective.current,
        ...(task ? { task } : {}),
        constraints: contract.constraints,
        criteria: contract.criteria.map((criterion) => criterion.text),
      })
    let result
    try {
      result = await this.options.host.delegate({
        parentSessionID: sessionID,
        runID: contract.runID,
        role: input.role,
        prompt,
        title: input.title ?? `${input.role}${input.taskID ? `: ${input.taskID}` : ""}`,
        depth,
        ...(worktree ? { directory: worktree, worktree: true } : {}),
        ...(input.taskID ? { taskID: input.taskID } : {}),
      })
    } catch (error) {
      if (worktree) await this.options.host.removeWorktree?.({ directory: worktree, force: true }).catch(() => undefined)
      return { ok: false, message: `Could not delegate: ${errorMessage(error)}` }
    }
    const tracked = { ...record, sessionID: result.sessionID, status: "running" as const }
    const updated = await this.mutate(rootSessionID, (current, now) => {
      let next = upsertSubagent(current, tracked)
      if (input.taskID) {
        next = {
          ...next,
          tasks: next.tasks.map((item) =>
            item.id === input.taskID ? { ...item, status: "in_progress" as const, childSessionID: result.sessionID, ...(worktree ? { worktree } : {}), updatedAt: now } : item,
          ),
        }
      }
      const audited = addAudit(next, { at: now, kind: "subagent", action: `delegate:${input.role}`, ok: true, detail: result.sessionID, sessionID, tool: "delegate" })
      return recordHistory(audited, {
        kind: "subagent",
        message: `delegated ${input.role}${input.taskID ? ` (${input.taskID})` : ""} to child session ${result.sessionID}${worktree ? ` in ${worktree}` : ""}`,
        data: { role: input.role, taskID: input.taskID ?? null, childSessionID: result.sessionID, depth },
      }, now)
    })
    if (!updated.ok) {
      try {
        await this.options.host.cancelSession?.(result.sessionID)
      } catch {
        // Best effort cleanup.
      }
      return { ok: false, message: updated.message }
    }
    this.log("subtask delegated", { runID: contract.runID, role: input.role, sessionID: result.sessionID, worktree })
    return { ok: true, message: `Delegated ${input.role} subtask to child session ${result.sessionID}.`, contract: updated.contract, sessionID: result.sessionID, subagentID: record.id }
  }

  /** Inspect active and completed subagents. */
  async subagents(sessionID: string): Promise<GoalContract["subagents"]> {
    return (await this.status(sessionID))?.subagents ?? []
  }

  /** Record a model-visible note (assumption/decision/failed approach/blocker) without touching criteria or budgets. */
  async recordNote(
    sessionID: string,
    kind: "assumption" | "decision" | "failed-approach" | "blocker",
    text: string,
  ): Promise<CommandResult> {
    const result = await this.mutate(sessionID, (contract, now) => {
      if (TERMINAL_STATES.includes(contract.state)) return undefined
      if (kind === "assumption") return recordAssumption(contract, text, "model", now)
      if (kind === "decision") return recordDecision(contract, text, "model", now)
      if (kind === "failed-approach")
        return addAudit(recordFailedApproach(contract, text, "reported by the agent", `agent:${truncate(text, 80)}`, now), {
          at: now,
          kind: "tool",
          action: "record:failed-approach",
          ok: true,
          detail: truncate(text, 160),
          sessionID,
        })
      return recordNotification(contract, "blocker", text, now)
    })
    return { ok: result.ok, message: result.ok ? `Recorded ${kind}.` : result.message, contract: result.contract }
  }
  // ---------------------------------------------------------------- internals

  /**
   * Serialised read-modify-write. The state lock is held only across the durable mutation, never
   * across a model call, so user control stays responsive while the engine is thinking.
   */
  private async mutate(
    sessionID: string,
    apply: (contract: GoalContract, now: number) => GoalContract | undefined,
  ): Promise<CommandResult> {
    const known = this.sessionRun.get(sessionID)
    if (known) this.pendingControls.add(known)
    let runID = known
    try {
      const initial = await this.options.store.bySession(sessionID)
      if (!initial) return { ok: false, message: "No persistent run for this session." }
      runID = initial.runID
      this.pendingControls.add(runID)
      return await this.mutex.run(stateKey(initial.runID), async () => {
        for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
          const contract = await this.options.store.bySession(sessionID)
          if (!contract) return { ok: false, message: "No persistent run for this session." }
          const next = apply(contract, this.options.clock.now())
          if (!next) return { ok: false, message: `The run is ${contract.state}.`, contract }
          if (next === contract) return { ok: true, message: "ok", contract }
          const stored = await this.options.store.replace(contract, next)
          if (stored) {
            this.emit(stored)
            return { ok: true, message: "ok", contract: stored }
          }
        }
        return { ok: false, message: "The run changed concurrently; try again." }
      })
    } finally {
      if (runID) this.clearPendingControl(runID)
      if (known && known !== runID) this.clearPendingControl(known)
    }
  }

  private async onWake(event: WakeEvent): Promise<void> {
    const contract = await this.options.store.get(event.runID)
    if (!contract) return
    // Cancellation and pause must win over a wake that was already scheduled.
    if (!["RESTING", "WAITING_FOR_APPROVAL", "WAITING_FOR_USER"].includes(contract.state)) return
    if (event.kind === "rest-expired") {
      // The maximum rest duration passed. Park the run instead of spending tokens on a guess.
      await this.mutate(contract.sessionID, (current, now) =>
        addAudit(
          withStop(recordNotification(transition(current, "BLOCKED", event.reason, now), "blocker", event.reason, now), {
            code: "blocked",
            message: event.reason,
            at: now,
          }),
          { at: now, kind: "control", action: "rest-expired", ok: true, detail: event.reason, sessionID: current.sessionID },
        ),
      )
      this.scheduler.disarm(event.runID)
      return
    }
    this.log("resting wake", { runID: event.runID, kind: event.kind, reason: event.reason })
    const outcome = await this.engine.wake(event.runID, event.reason, event.detail)
    if (outcome.contract) this.emit(outcome.contract)
  }

  /**
   * Retract a prompt that was queued under an older control epoch. `previous` is the contract
   * before the control action; `current` is the durable post-action state. The host inbox is the
   * only way to stop a prompt that has not started yet.
   */
  private async retractAdmission(previous: GoalContract | undefined, current: GoalContract): Promise<void> {
    const admission = previous?.admission
    // Only a not-yet-delivered prompt can be safely removed. A delivered turn is stopped by the
    // explicit interrupt in pause/cancel, not by an objective edit or resume.
    if (!admission?.inboxID || admission.status !== "queued") return
    try {
      await this.options.host.cancelAdmission(current.sessionID, admission.inboxID)
    } catch (error) {
      this.log("could not retract the queued admission", {
        runID: current.runID,
        inboxID: admission.inboxID,
        error: errorMessage(error),
      })
    }
  }

  private runtime(runID: string): RunRuntime {
    let runtime = this.runtimes.get(runID)
    if (!runtime) {
      runtime = newRuntime(runID)
      this.runtimes.set(runID, runtime)
    }
    return runtime
  }

  /** Map a session (or a descendant of one) to the run that owns it. */
  private async resolveRun(sessionID: string): Promise<string | undefined> {
    const cached = this.sessionRun.get(sessionID)
    if (cached) return cached
    let current: string | undefined = sessionID
    const seen = new Set<string>()
    while (current && !seen.has(current)) {
      seen.add(current)
      const runID = this.sessionRun.get(current) ?? (await this.options.store.bySession(current))?.runID
      if (runID) {
        this.sessionRun.set(sessionID, runID)
        return runID
      }
      const info = await this.options.host.sessionInfo(current)
      current = info?.parentID
    }
    return undefined
  }

  private emit(contract: GoalContract): void {
    this.sessionRun.set(contract.sessionID, contract.runID)
    // RPC/storage boundaries require strict JSON; drop undefined optional properties.
    const safe = JSON.parse(JSON.stringify(contract)) as GoalContract
    this.options.onChange?.(safe)
  }
}
