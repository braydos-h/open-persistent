import type { BackgroundWork, Clock, CommandRunner, FileSystemPort, HostEvent, HostPort, TimerHandle } from "./ports.js"
import type { BudgetConfig, Checkpoint, GoalContract, StartOptions } from "./types.js"
import { ADMISSIBLE_STATES, TERMINAL_STATES } from "./types.js"
import {
  addSteering,
  bumpControl,
  clearStop,
  createContract,
  recordHistory,
  reviseObjective,
  transition,
  truncate,
  withStop,
} from "./goal-contract.js"
import { extendBudgets } from "../budgets/accounting.js"
import { renderGoalContext } from "../context/checkpoint.js"
import { kickoffPrompt } from "../context/prompts.js"
import { ContinuationEngine, INSTRUCTION_KEY, newRuntime, type BoundaryOutcome, type RunRuntime } from "./continuation.js"
import { RunStore } from "../persistence/store.js"
import { planRecovery } from "../persistence/recovery.js"
import { RestScheduler, type WakeEvent } from "../scheduling/scheduler.js"
import { interpret } from "../scheduling/events.js"
import { KeyedMutex, PROCESS_MUTEX, sessionKey, stateKey } from "./lock.js"
import { errorMessage } from "./errors.js"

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
  private readonly runtimes = new Map<string, RunRuntime>()
  private readonly sessionRun = new Map<string, string>()
  private readonly executionStarted = new Map<string, number>()
  private readonly leaseMs: number
  private readonly log: (message: string, data?: Record<string, unknown>) => void
  private readonly mutex: KeyedMutex
  private heartbeat: TimerHandle | undefined
  private disposed = false

  constructor(private readonly options: ControllerOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
    this.log = options.log ?? (() => {})
    this.mutex = options.mutex ?? PROCESS_MUTEX
    this.scheduler = new RestScheduler({
      clock: options.clock,
      fs: options.fs,
      commands: options.commands,
      directory: options.host.directory,
      dedupWindowMs: options.dedupWindowMs ?? 1_000,
      defaultDebounceMs: 500,
      maxBackoffMs: 300_000,
      maxRestMs: options.maxRestMs ?? 3_600_000,
      externalTimeoutMs: 60_000,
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
      defaultRestIntervalMs: options.defaultRestIntervalMs ?? 60_000,
      defaultRestPolls: options.defaultRestPolls ?? 30,
      leaseMs: this.leaseMs,
      mutex: this.mutex,
      log: this.log,
    })
  }

  // ---------------------------------------------------------------- lifecycle

  /** Reconcile durable state at startup. Safe to call more than once. */
  async recover(): Promise<readonly { runID: string; action: string; reason: string }[]> {
    const plans = await planRecovery({
      host: this.options.host,
      store: this.options.store,
      now: this.options.clock.now(),
      leaseMs: this.leaseMs,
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
    this.scheduler.disarmAll()
  }

  // ---------------------------------------------------------------- commands

  async start(sessionID: string, options: StartOptions): Promise<CommandResult> {
    const { host, store, clock } = this.options
    return this.mutex.run(sessionKey(sessionID), async () => {
      const existing = await store.bySession(sessionID)
      if (existing && !TERMINAL_STATES.includes(existing.state))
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
          ...(options.constraints ? { constraints: options.constraints } : {}),
          ...(options.criteria ? { criteria: options.criteria } : {}),
          ...(options.checks ? { checks: options.checks } : {}),
          ...(options.budgets ? { budgets: options.budgets } : {}),
          ...(options.reviewerModel ? { reviewerModel: options.reviewerModel } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.agent ? { agent: options.agent } : {}),
          ...(options.autoResumeAfterRestart === undefined ? {} : { autoResumeAfterRestart: options.autoResumeAfterRestart }),
          ...(options.restUntil ? { waits: options.restUntil } : {}),
          owner: host.owner,
          now,
          leaseMs: this.leaseMs,
        })
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }

      const startsResting = (options.restUntil?.length ?? 0) > 0
      const state = startsResting ? "RESTING" : "RUNNING"
      const started = transition(
        contract,
        state,
        startsResting ? "created; resting until a wake condition fires" : "created; starting work",
        now,
      )
      await store.put(started)
      await store.linkSession(sessionID, started.runID)
      this.emit(started)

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

  async pause(
    sessionID: string,
    reason = "Paused by the user",
    code: "paused" | "native_goal_conflict" = "paused",
  ): Promise<CommandResult> {
    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "PAUSED") return contract
      if (TERMINAL_STATES.includes(contract.state)) return undefined
      return withStop(transition(bumpControl(contract, now), "PAUSED", reason, now), { code, message: reason, at: now })
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    // Stop in-flight model work so a pause takes effect immediately.
    try {
      await this.options.host.interrupt(sessionID, false)
    } catch (error) {
      this.log("interrupt after pause failed", { runID: result.contract.runID, error: errorMessage(error) })
    }
    return { ok: true, message: `Paused: ${truncate(result.contract.objective.current, 120)}`, contract: result.contract }
  }

  async resume(sessionID: string): Promise<CommandResult> {
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return { ok: false, message: "No persistent run for this session." }
    if (!["PAUSED", "BLOCKED", "BUDGET_EXHAUSTED", "RESTING", "WAITING_FOR_APPROVAL", "WAITING_FOR_INPUT"].includes(contract.state))
      return { ok: false, message: `The run is ${contract.state} and does not need resuming.`, contract }

    const native = await this.options.host.nativeGoal(sessionID)
    if (native?.status === "active")
      return { ok: false, message: "A native /goal is active on this session; resume is refused to keep a single controller." }

    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (current, now) => {
      previous = current
      return transition(
        clearStop(bumpControl({
          ...current,
          lease: { owner: this.options.host.owner, epoch: current.lease.epoch + 1, acquiredAt: now, expiresAt: now + this.leaseMs },
          waits: [],
          approvals: [],
        }, now)),
        "RUNNING",
        "resumed by the user",
        now,
      )
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    const outcome = await this.engine.admitContinuation(result.contract.runID, "the user resumed the run")
    if (outcome.action === "admitted" || outcome.action === "none") {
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
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "CANCELLED") return contract
      return withStop(transition(bumpControl(contract, now), "CANCELLED", reason, now), { code: "cancelled", message: reason, at: now })
    })
    if (!result.ok || !result.contract) return result
    // Cancellation must prevent any further admission, including a scheduled wake or one that is
    // already queued in the host inbox.
    this.scheduler.disarm(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    try {
      await this.options.host.interrupt(sessionID, false)
    } catch (error) {
      this.log("interrupt after cancel failed", { runID: result.contract.runID, error: errorMessage(error) })
    }
    return { ok: true, message: "Cancelled. No further continuation will be admitted.", contract: result.contract }
  }

  async edit(sessionID: string, text: string): Promise<CommandResult> {
    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      if (contract.state === "CANCELLED") return undefined
      const revised = reviseObjective(contract, text, now, "user")
      // Editing the objective invalidates any verdict and re-opens a finished or parked run. A
      // resting run must stop resting before a new continuation is admitted.
      if (!ADMISSIBLE_STATES.includes(revised.state)) {
        if (["COMPLETED", "PAUSED", "BLOCKED", "BUDGET_EXHAUSTED", "RESTING", "WAITING_FOR_INPUT", "WAITING_FOR_APPROVAL", "FAILED"].includes(revised.state))
          return transition(clearStop({ ...revised, waits: [], approvals: [] }), "RUNNING", "objective revised", now)
      }
      return revised
    })
    if (!result.ok || !result.contract) return result
    this.scheduler.disarm(result.contract.runID)
    await this.retractAdmission(previous, result.contract)
    try {
      await this.options.host.putInstructionEntry(sessionID, INSTRUCTION_KEY, renderGoalContext(result.contract))
    } catch {
      // The next boundary re-asserts the entry.
    }
    const outcome = await this.engine.admitContinuation(result.contract.runID, "the user revised the objective")
    if (outcome.action !== "admitted" && outcome.action !== "none")
      return { ok: false, message: outcome.reason, contract: outcome.contract ?? result.contract }
    return {
      ok: true,
      message: `Objective revised to revision ${result.contract.objective.revision}.`,
      contract: outcome.contract ?? result.contract,
    }
  }

  async budget(sessionID: string, extension: Partial<BudgetConfig>): Promise<CommandResult> {
    const before = await this.options.store.bySession(sessionID)
    let previous: GoalContract | undefined
    const result = await this.mutate(sessionID, (contract, now) => {
      previous = contract
      // The command surface is the user, so this is explicit authorisation.
      const budgets = extendBudgets(contract.budgets, extension, true)
      const reviewed =
        budgets.maxReviewerRetries === contract.budgets.maxReviewerRetries
          ? contract
          : { ...contract, reviewer: { ...contract.reviewer, retries: budgets.maxReviewerRetries } }
      const noted = recordHistory(
        { ...reviewed, budgets },
        { kind: "budget", message: "budgets updated by the user", data: { ...extension } },
        now,
      )
      if (noted.state === "BUDGET_EXHAUSTED")
        return transition(clearStop({ ...noted, waits: [], approvals: [] }), "RUNNING", "budget extended", now)
      return noted
    })
    if (!result.ok || !result.contract) return result
    let contract = result.contract
    if (before?.state === "BUDGET_EXHAUSTED") {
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
      const checkpoint: Checkpoint = {
        seq: contract.checkpointCount + 1,
        at: now,
        objectiveRevision: contract.objective.revision,
        phase: contract.state,
        objective: contract.objective.current,
        constraints: contract.constraints,
        completed: contract.checkpoint?.completed ?? [],
        outstanding: contract.criteria.filter((criterion) => criterion.required && criterion.status !== "met").map((criterion) => `${criterion.id}: ${criterion.text}`),
        decisions: contract.checkpoint?.decisions ?? [],
        modifiedFiles: contract.checkpoint?.modifiedFiles ?? [],
        testResults: contract.checkpoint?.testResults ?? [],
        knownFailures: contract.checkpoint?.knownFailures ?? [],
        blockers: contract.checkpoint?.blockers ?? [],
        nextActions: contract.checkpoint?.nextActions ?? [],
        usage: contract.usage,
        iteration: contract.iteration,
      }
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
    return this.options.store.bySession(sessionID)
  }

  async list(): Promise<readonly GoalContract[]> {
    return this.options.store.list()
  }

  async history(sessionID: string, limit = 20): Promise<readonly Checkpoint[]> {
    const contract = await this.options.store.bySession(sessionID)
    if (!contract) return []
    return this.options.store.listCheckpoints(contract.runID, limit)
  }

  /** Record a user instruction delivered while the run is active. */
  async steer(sessionID: string, text: string, messageID?: string): Promise<CommandResult> {
    const result = await this.mutate(sessionID, (contract, now) => {
      if (TERMINAL_STATES.includes(contract.state)) return undefined
      return addSteering(contract, text, now, messageID)
    })
    if (!result.ok) return result
    return { ok: true, message: "Steering recorded; it is delivered with the next continuation.", contract: result.contract }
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
    if (effects.tool) runtime.tools.push(effects.tool)
    if (effects.files) for (const file of effects.files) runtime.files.add(file)
    if (isChild && sessionID) runtime.childSessions.add(sessionID)

    const owner = sessionID ?? contract.sessionID
    switch (effects.lifecycle) {
      case "started":
        this.executionStarted.set(owner, this.options.clock.now())
        return
      case "succeeded":
      case "failed":
      case "interrupted": {
        const started = this.executionStarted.get(owner)
        if (started !== undefined) {
          runtime.activeMs += Math.max(0, this.options.clock.now() - started)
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
        return
      }
      case "compacted": {
        // Re-assert the durable goal representation after compaction.
        try {
          await this.options.host.putInstructionEntry(contract.sessionID, INSTRUCTION_KEY, renderGoalContext(contract))
        } catch (error) {
          this.log("could not refresh the instruction entry after compaction", { runID, error: errorMessage(error) })
        }
        return
      }
      default:
        break
    }

    if (effects.lifecycle === "failed" && effects.failure) {
      await this.mutate(contract.sessionID, (current, now) => {
        if (!ADMISSIBLE_STATES.includes(current.state)) return current
        const failures = current.consecutiveFailures + 1
        const next: GoalContract = { ...current, consecutiveFailures: failures, updatedAt: now }
        if (failures < current.budgets.maxConsecutiveFailures) return next
        const reason = `${failures} consecutive failures; last: ${truncate(effects.failure ?? "unknown", 200)}`
        return withStop(transition(next, "FAILED", reason, now), { code: "failed", message: reason, at: now })
      })
      const after = await this.options.store.get(runID)
      if (after?.state === "FAILED") this.scheduler.disarm(runID)
      return
    }

    if (effects.lifecycle === "interrupted" && effects.failure?.includes("user")) {
      if (ADMISSIBLE_STATES.includes(contract.state)) await this.pause(contract.sessionID, "stopped by the user")
      return
    }

    if (effects.permissionReplied) {
      if (!contract.approvals.some((approval) => approval.requestID === effects.permissionReplied!.requestID)) return
      await this.mutate(contract.sessionID, (current, now) => ({
        ...current,
        approvals: current.approvals.filter((approval) => approval.requestID !== effects.permissionReplied!.requestID),
        updatedAt: now,
      }))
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

    if (effects.wake?.kind === "user" && ["RESTING", "WAITING_FOR_INPUT", "WAITING_FOR_APPROVAL"].includes(contract.state)) {
      // A new user message is a wake signal regardless of the configured conditions. It is already
      // a model turn, so move the run to RUNNING without queueing a second synthetic prompt.
      const outcome = await this.engine.wake(runID, "the user sent a message", "", { userInput: true })
      if (outcome.contract) this.emit(outcome.contract)
      return
    }

    if (effects.wake) {
      if (effects.wake.kind === "background" && isChild)
        await this.scheduler.notify(runID, { kind: "background", detail: `subagent ${sessionID} finished`, work: "subagent" })
      else await this.scheduler.notify(runID, effects.wake)
    }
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
    const initial = await this.options.store.bySession(sessionID)
    if (!initial) return { ok: false, message: "No persistent run for this session." }
    return this.mutex.run(stateKey(initial.runID), async () => {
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
  }

  private async onWake(event: WakeEvent): Promise<void> {
    const contract = await this.options.store.get(event.runID)
    if (!contract) return
    // Cancellation and pause must win over a wake that was already scheduled.
    if (!["RESTING", "WAITING_FOR_APPROVAL", "WAITING_FOR_INPUT"].includes(contract.state)) return
    if (event.kind === "rest-expired") {
      // The maximum rest duration passed. Park the run instead of spending tokens on a guess.
      await this.mutate(contract.sessionID, (current, now) =>
        withStop(transition(current, "BLOCKED", event.reason, now), { code: "blocked", message: event.reason, at: now }),
      )
      this.scheduler.disarm(event.runID)
      return
    }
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
    this.options.onChange?.(contract)
  }
}
