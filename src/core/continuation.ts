import type { BackgroundWork, Clock, CommandRunner, FileSystemPort, HostPort } from "./ports.js"
import type { CheckResult, CheckSpec, GoalContract, ReviewerVerdict, WaitCondition } from "./types.js"
import { ADMISSIBLE_STATES } from "./types.js"
import {
  EMPTY_USAGE,
  markSteeringDelivered,
  pendingSteering,
  requiredCriteriaUnmet,
  setCriterionStatus,
  transition,
  truncate,
  verdictIsStale,
  withStop,
} from "./goal-contract.js"
import { applyDelta, evaluateBudgets, reconcile, type UsageDelta } from "../budgets/accounting.js"
import { buildCheckpoint, renderGoalContext } from "../context/checkpoint.js"
import { continuationPrompt, wakePrompt } from "../context/prompts.js"
import { detectStagnation, type RoundEvidence, type ToolOutcome } from "../progress/stagnation.js"
import { checksPassed, failingChecks, inferChecks, runChecks } from "../verification/checks.js"
import { requestVerdict } from "../verification/reviewer.js"
import type { RunStore } from "../persistence/store.js"
import type { RestScheduler } from "../scheduling/scheduler.js"

/** Per-run in-memory state. Nothing here is authoritative: the contract is. */
export interface RunRuntime {
  readonly runID: string
  tools: ToolOutcome[]
  readonly files: Set<string>
  readonly resolvedErrors: string[]
  readonly findings: string[]
  /** Usage deltas observed since the last boundary. */
  usage: UsageDelta[]
  /** Active execution time observed since the last boundary, in milliseconds. */
  activeMs: number
  /** Inbox ids we admitted, used to detect a duplicate admission after a crash. */
  readonly admittedInbox: Set<string>
  checks?: readonly CheckSpec[]
  lastVerifiedFingerprint?: string
  lastBoundaryAt?: number
  waitingSince?: number
  lock: Promise<unknown>
}

export function newRuntime(runID: string): RunRuntime {
  return {
    runID,
    tools: [],
    files: new Set<string>(),
    resolvedErrors: [],
    findings: [],
    usage: [],
    activeMs: 0,
    admittedInbox: new Set<string>(),
    lock: Promise.resolve(),
  }
}

export interface BoundaryInput {
  readonly sessionID: string
  readonly background: readonly BackgroundWork[]
}

export type BoundaryAction =
  | "none"
  | "admitted"
  | "rest"
  | "paused"
  | "blocked"
  | "completed"
  | "waiting-approval"
  | "waiting-input"
  | "budget"
  | "failed"
  | "cancelled"

export interface BoundaryOutcome {
  readonly action: BoundaryAction
  readonly reason: string
  readonly contract?: GoalContract
  readonly verdict?: ReviewerVerdict
  readonly checks?: readonly CheckResult[]
  /** Number of model calls this boundary made (reviewer calls). Zero while resting. */
  readonly modelCalls: number
}

export interface ContinuationDeps {
  readonly host: HostPort
  readonly store: RunStore
  readonly clock: Clock
  readonly fs: FileSystemPort
  readonly commands: CommandRunner
  readonly scheduler: RestScheduler
  readonly runtime: (runID: string) => RunRuntime
  readonly defaultRestIntervalMs: number
  readonly defaultRestPolls: number
  readonly leaseMs: number
  readonly log: (message: string, data?: Record<string, unknown>) => void
}

/** Key of the durable instruction entry that keeps the goal outside the conversation context. */
export const INSTRUCTION_KEY = "persistent-goal"

/**
 * Process-wide admission lock, keyed by run. Two controller instances in the same process (a
 * plugin reload, or two plugin entries) must never both admit for the same run.
 */
const RUN_LOCKS = new Map<string, Promise<unknown>>()

/** States a wake event may resume from. */
const WAKEABLE = new Set(["RESTING", "WAITING_FOR_APPROVAL", "WAITING_FOR_INPUT"])

/**
 * The deterministic execution lifecycle.
 *
 * At an idle boundary the host reloads the durable goal, reconciles the real session state,
 * accounts usage and budgets, checks pending work, collects evidence, decides whether verification
 * is required, persists the decision, and only then admits at most one continuation.
 */
export class ContinuationEngine {
  constructor(private readonly deps: ContinuationDeps) {}

  async runBoundary(input: BoundaryInput): Promise<BoundaryOutcome> {
    const { store } = this.deps
    const contract = await store.bySession(input.sessionID)
    if (!contract) return { action: "none", reason: "no persistent run for this session", modelCalls: 0 }
    if (!ADMISSIBLE_STATES.includes(contract.state))
      return { action: "none", reason: `run is ${contract.state}`, contract, modelCalls: 0 }
    const owned = await this.ensureOwnership(contract)
    if (!owned) return { action: "none", reason: "the lease is owned by another live process", contract, modelCalls: 0 }

    const runtime = this.deps.runtime(contract.runID)
    // Serialise every boundary for a run: two idle hooks must never both admit.
    return this.serialise(runtime, () => this.boundary(input, owned, runtime))
  }

  private async boundary(input: BoundaryInput, loaded: GoalContract, runtime: RunRuntime): Promise<BoundaryOutcome> {
    const { host, clock, store } = this.deps
    const now = clock.now()
    let current = loaded

    // 1. Reconcile the actual session.
    const info = await host.sessionInfo(input.sessionID)
    if (!info) {
      const cancelled = withStop(transition(current, "CANCELLED", "the session no longer exists", now), {
        code: "cancelled",
        message: "the session was deleted",
        at: now,
      })
      await this.persist(loaded, cancelled)
      this.deps.scheduler.disarm(current.runID)
      return { action: "cancelled", reason: "the session no longer exists", contract: cancelled, modelCalls: 0 }
    }

    // 2. Usage and budgets.
    current = await this.accountUsage(current, runtime, now)
    const budget = evaluateBudgets(current.budgets, current.usage, current.iteration, current.consecutiveFailures)
    if (budget.exhausted) {
      const message = budget.reasons.join("; ")
      const next = withStop(transition(current, "BUDGET_EXHAUSTED", `budget exhausted: ${message}`, now), {
        code: "budget_exhausted",
        message,
        at: now,
      })
      await this.persist(loaded, next)
      this.deps.scheduler.disarm(current.runID)
      return { action: "budget", reason: message, contract: next, modelCalls: 0 }
    }
    if (budget.warning) this.deps.log("budget warning", { runID: current.runID, reasons: budget.reasons })

    // Repeated failed verification is not a spent budget: it means the approach is not working.
    if (current.budgets.maxConsecutiveFailures > 0 && current.consecutiveFailures >= current.budgets.maxConsecutiveFailures) {
      const message = `${current.consecutiveFailures} consecutive rounds failed verification`
      const next = withStop(transition(current, "FAILED", message, now), { code: "failed", message, at: now })
      await this.persist(loaded, next)
      this.deps.scheduler.disarm(current.runID)
      return { action: "failed", reason: message, contract: next, modelCalls: 0 }
    }

    // 3. Native Goal Mode must never share a session with a persistent run.
    const native = await host.nativeGoal(input.sessionID)
    if (native?.status === "active") {
      const next = withStop(transition(current, "PAUSED", "native Goal Mode is active on this session", now), {
        code: "native_goal_conflict",
        message: "native Goal Mode took control of this session",
        at: now,
      })
      await this.persist(loaded, next)
      this.deps.scheduler.disarm(current.runID)
      return { action: "paused", reason: "native Goal Mode is active on this session", contract: next, modelCalls: 0 }
    }

    // 4. Never double-admit: if input is already pending, another writer won.
    const pending = await host.pendingInput(input.sessionID)
    if (pending > 0)
      return { action: "none", reason: "input is already pending for this session", contract: current, modelCalls: 0 }

    // 5. Pending approvals and forms block execution.
    const permissions = await host.pendingPermissions(input.sessionID)
    if (permissions.length > 0) {
      const moved = transition(current, "WAITING_FOR_APPROVAL", `${permissions.length} permission request(s) pending`, now, {
        requests: permissions.map((permission) => permission.requestID),
      })
      const next: GoalContract = {
        ...moved,
        approvals: permissions.map((permission) => ({
          requestID: permission.requestID,
          action: permission.action,
          resources: permission.resources,
          at: now,
        })),
      }
      await this.persist(loaded, next)
      return { action: "waiting-approval", reason: "a permission request is pending", contract: next, modelCalls: 0 }
    }
    const forms = await host.pendingForms(input.sessionID)
    if (forms > 0) {
      const next = transition(current, "WAITING_FOR_INPUT", `${forms} form(s) awaiting an answer`, now)
      await this.persist(loaded, next)
      return { action: "waiting-input", reason: "a form is awaiting an answer", contract: next, modelCalls: 0 }
    }

    // 6. Background work owned by this session: wait for its notice instead of spending tokens.
    const own = input.background.filter((work) => work.sessionID === input.sessionID)
    if (own.length > 0) {
      const waits: WaitCondition[] = own.map((work) => ({
        id: `bg:${work.kind}:${work.id}`,
        kind: "background" as const,
        work: work.kind,
        idRef: work.id,
        reason: `waiting for background ${work.kind}${work.description ? `: ${work.description}` : ""}`,
      }))
      const next: GoalContract = { ...current, waits, updatedAt: now }
      await this.persist(loaded, next)
      runtime.waitingSince ??= now
      this.deps.log("waiting for background work", { runID: current.runID, work: own.map((work) => work.id) })
      return { action: "none", reason: "waiting for background work", contract: next, modelCalls: 0 }
    }
    runtime.waitingSince = undefined

    // 7. Evidence: only agent-attributable files count as progress.
    const workspace = await host.workspace()
    const evidence: RoundEvidence = {
      toolOutcomes: [...runtime.tools],
      checkResults: [],
      changedFiles: [...runtime.files],
      workspaceFingerprint: workspace.fingerprint,
      resolvedErrors: [...runtime.resolvedErrors],
      newFindings: [...runtime.findings],
    }

    // 8. Deterministic verification.
    let modelCalls = 0
    let checks: readonly CheckResult[] = []
    let verdict: ReviewerVerdict | undefined
    const specs = await this.checkSpecs(current, runtime)

    // A pause, cancel or objective edit that landed while we were reconciling must win.
    if (!(await this.stillAdmissible(loaded)))
      return { action: "none", reason: "the run changed while this boundary was being evaluated", contract: current, modelCalls: 0 }

    const noTools = evidence.toolOutcomes.length === 0
    const workspaceChanged = runtime.lastVerifiedFingerprint !== workspace.fingerprint
    const shouldVerify =
      current.verification.enabled &&
      specs.length > 0 &&
      (current.verification.runEveryBoundary || noTools || workspaceChanged)

    if (shouldVerify) {
      const outcome = await runChecks(
        specs,
        { host, fs: this.deps.fs, commands: this.deps.commands, clock, directory: current.directory },
        {
          sessionID: input.sessionID,
          deadline: clock.now() + current.verification.timeoutMs,
          denied: current.deniedCommands,
        },
      )
      checks = outcome.results
      runtime.lastVerifiedFingerprint = workspace.fingerprint
      current = { ...current, deniedCommands: outcome.denied }
    }

    const deterministicFail = checks.length > 0 && !checksPassed(checks)

    // 9. Reviewer, only when the deterministic checks do not already decide the outcome.
    const needsReviewer =
      current.verification.enabled &&
      !deterministicFail &&
      (noTools || current.verification.runEveryBoundary || current.iteration === 0 || verdictIsStale(current.verdict, current, workspace.fingerprint))

    if (needsReviewer) {
      const outcome = await requestVerdict(host, {
        contract: current,
        evidence: { ...evidence, checkResults: checks },
        checks,
        workspaceFingerprint: workspace.fingerprint,
        now,
      })
      modelCalls += outcome.attempts
      current = { ...current, usage: applyDelta(current.usage, { reviewerCalls: outcome.attempts }) }
      if (!outcome.verdict) {
        // A reviewer that cannot answer must never become a silent green light.
        const message = `the reviewer gave no usable verdict: ${outcome.error ?? "unknown"}`
        const next = withStop(transition(current, "PAUSED", message, now), { code: "paused", message, at: now })
        await this.persist(loaded, next)
        return { action: "paused", reason: message, contract: next, modelCalls }
      }
      verdict = outcome.verdict
    }

    // 10. Stagnation.
    const stagnation = detectStagnation(
      current.progress,
      { ...evidence, checkResults: checks, ...(verdict ? { verdict } : {}) },
      current.strategyAttempts,
      { maxStalledIterations: current.budgets.maxStalledIterations, maxStrategyAttempts: 2 },
    )
    current = { ...current, progress: stagnation.next }

    const outstanding = requiredCriteriaUnmet(current).map((criterion) => `${criterion.id}: ${criterion.text}`)
    const blockers = deterministicFail ? failingChecks(checks).map((check) => `${check.id} ${check.status}`) : []
    const decision = this.decideFromVerdict(verdict, checks)
    // 11. Terminal and parked decisions.
    if (decision.kind === "complete") {
      const unmet = requiredCriteriaUnmet(current)
      if (unmet.length === 0 && !deterministicFail) {
        const met = this.markCriteriaMet(current, verdict, checks, now)
        const completed = withStop(
          transition(met, "COMPLETED", verdict?.reason ?? "all required criteria verified", now),
          { code: "completed", message: verdict?.reason ?? "all required criteria verified", at: now },
        )
        const finalContract = await this.finalise(completed, evidence, checks, now, outstanding, blockers, runtime, verdict)
        await this.persist(loaded, finalContract)
        this.deps.scheduler.disarm(current.runID)
        return {
          action: "completed",
          reason: verdict?.reason ?? "verified complete",
          contract: finalContract,
          ...(verdict ? { verdict } : {}),
          checks,
          modelCalls,
        }
      }
      // The reviewer said complete but the host cannot support it: keep working.
      if (verdict)
        verdict = {
          ...verdict,
          decision: "CONTINUE",
          reason: `${verdict.reason} (host: ${unmet.length} required criteria unmet${deterministicFail ? ", required checks failing" : ""})`,
        }
    }

    if (decision.kind === "blocked" || decision.kind === "needs-input" || decision.kind === "needs-approval") {
      const state =
        decision.kind === "blocked" ? "BLOCKED" : decision.kind === "needs-input" ? "WAITING_FOR_INPUT" : "WAITING_FOR_APPROVAL"
      const next = withStop(transition(current, state, decision.reason, now), {
        code: decision.kind === "blocked" ? "blocked" : "paused",
        message: decision.reason,
        at: now,
      })
      const finalContract = await this.finalise(next, evidence, checks, now, outstanding, [...blockers, decision.reason], runtime, verdict)
      await this.persist(loaded, finalContract)
      return {
        action: decision.kind === "blocked" ? "blocked" : decision.kind === "needs-input" ? "waiting-input" : "waiting-approval",
        reason: decision.reason,
        contract: finalContract,
        ...(verdict ? { verdict } : {}),
        checks,
        modelCalls,
      }
    }

    if (decision.kind === "rest") {
      const waits = this.restConditions(current, decision.reason, now)
      const next = withStop(transition({ ...current, waits }, "RESTING", decision.reason, now), {
        code: "paused",
        message: `resting: ${decision.reason}`,
        at: now,
      })
      const finalContract = await this.finalise(next, evidence, checks, now, outstanding, blockers, runtime, verdict)
      await this.persist(loaded, finalContract)
      this.deps.scheduler.arm(current.runID, waits)
      return { action: "rest", reason: decision.reason, contract: finalContract, ...(verdict ? { verdict } : {}), checks, modelCalls }
    }

    if (stagnation.stalled && stagnation.strategy === "pause") {
      const reason = `no meaningful progress: ${stagnation.reasons.join("; ")}`
      const next = withStop(transition(current, "PAUSED", reason, now), { code: "stagnated", message: reason, at: now })
      const finalContract = await this.finalise(next, evidence, checks, now, outstanding, [...blockers, reason], runtime, verdict)
      await this.persist(loaded, finalContract)
      this.deps.scheduler.disarm(current.runID)
      return { action: "paused", reason, contract: finalContract, ...(verdict ? { verdict } : {}), checks, modelCalls }
    }

    // 12. Continue: persist the decision first, then admit exactly one continuation.
    if (!(await this.stillAdmissible(loaded)))
      return { action: "none", reason: "the run changed while this boundary was being evaluated", contract: current, modelCalls }
    const feedback: string[] = []
    if (verdict) {
      feedback.push(`Reviewer: ${verdict.reason}`)
      for (const action of verdict.nextActions.slice(0, 5)) feedback.push(`Next: ${action}`)
      for (const item of verdict.unresolved.slice(0, 5)) feedback.push(`Unresolved: ${item}`)
    }
    for (const check of failingChecks(checks).slice(0, 5)) feedback.push(`Check ${check.id} ${check.status}: ${check.summary}`)
    for (const note of pendingSteering(current)) feedback.push(`User steering: ${note.text}`)

    const stalled = stagnation.stalled
    const strategy =
      stalled && stagnation.strategy !== "none"
        ? { kind: stagnation.strategy as "alternative" | "reassess", reasons: stagnation.reasons }
        : undefined

    const iteration = current.iteration + 1
    const decided: GoalContract = {
      ...current,
      iteration,
      stalledIterations: stalled ? current.stalledIterations + 1 : 0,
      strategyAttempts: stalled ? current.strategyAttempts + 1 : 0,
      consecutiveFailures: deterministicFail ? current.consecutiveFailures + 1 : 0,
      ...(verdict ? { verdict } : {}),
    }
    const running = transition(decided, "RUNNING", `continuation ${iteration} admitted`, now, {
      stalled,
      checks: checks.length,
      reviewed: verdict !== undefined,
    })
    const withSteering = markSteeringDelivered(
      running,
      pendingSteering(current).map((note) => note.id),
      now,
    )
    const checkpointed = await this.finalise(withSteering, evidence, checks, now, outstanding, [], runtime, verdict)

    const opID = `${current.runID}:${iteration}`
    await store.putOperation({ opID, runID: current.runID, kind: "admit", state: "intent", at: now })
    const persisted = await this.persist(loaded, checkpointed)
    if (!persisted) return { action: "none", reason: "another writer changed the run", contract: current, modelCalls }
    const stored = persisted

    const text = continuationPrompt(checkpointed, feedback, evidence, checks, strategy)
    try {
      const admitted = await host.admit({
        sessionID: input.sessionID,
        text,
        description: `Persistent run ${current.runID} · iteration ${iteration}`,
        metadata: { source: "opencode-persistent", runID: current.runID, opID, iteration },
      })
      if (admitted.inboxID) runtime.admittedInbox.add(admitted.inboxID)
      await store.putOperation({ opID, runID: current.runID, kind: "admit", state: "committed", at: clock.now() })
    } catch (error) {
      const reason = `could not admit the continuation: ${error instanceof Error ? error.message : String(error)}`
      await store.putOperation({ opID, runID: current.runID, kind: "admit", state: "aborted", at: clock.now() })
      const failed = withStop(transition(stored, "FAILED", reason, clock.now()), { code: "failed", message: reason, at: clock.now() })
      await this.persist(stored, failed)
      return { action: "failed", reason, contract: failed, modelCalls }
    }

    // Clear the per-round evidence only after the admission succeeded.
    runtime.tools = []
    runtime.files.clear()
    runtime.resolvedErrors.length = 0
    runtime.findings.length = 0
    runtime.lastBoundaryAt = clock.now()

    return {
      action: "admitted",
      reason: `continuation ${iteration} admitted`,
      contract: checkpointed,
      ...(verdict ? { verdict } : {}),
      checks,
      modelCalls,
    }
  }

  /** Wake a resting or waiting run: re-check the durable state and admit a fresh execution. */
  async wake(runID: string, reason: string, detail: string): Promise<BoundaryOutcome> {
    const runtime = this.deps.runtime(runID)
    return this.serialise(runtime, () => this.wakeUnlocked(runID, reason, detail))
  }

  private async wakeUnlocked(runID: string, reason: string, detail: string): Promise<BoundaryOutcome> {
    const { host, store, clock } = this.deps
    let contract = await store.get(runID)
    if (!contract) return { action: "none", reason: "run not found", modelCalls: 0 }
    if (!WAKEABLE.has(contract.state))
      return { action: "none", reason: `run is ${contract.state}, not resting or waiting`, contract, modelCalls: 0 }
    const owned = await this.ensureOwnership(contract)
    if (!owned) return { action: "none", reason: "the lease is owned by another live process", contract, modelCalls: 0 }
    contract = owned

    const pending = await host.pendingInput(contract.sessionID)
    if (pending > 0) return { action: "none", reason: "input is already pending", contract, modelCalls: 0 }

    const runtime = this.deps.runtime(runID)
    const now = clock.now()
    const running = transition({ ...contract, waits: [], approvals: [] }, "RUNNING", `woke: ${reason}`, now, { detail })
    const stored = await this.persist(contract, running)
    if (!stored) return { action: "none", reason: "another writer changed the run", contract, modelCalls: 0 }

    try {
      const admitted = await host.admit({
        sessionID: contract.sessionID,
        text: wakePrompt(running, reason, detail),
        description: `Persistent run ${runID} · wake`,
        metadata: { source: "opencode-persistent", runID, kind: "wake", reason },
      })
      if (admitted.inboxID) runtime.admittedInbox.add(admitted.inboxID)
    } catch (error) {
      const message = `could not wake the run: ${error instanceof Error ? error.message : String(error)}`
      const failed = withStop(transition(stored, "FAILED", message, clock.now()), { code: "failed", message, at: clock.now() })
      await this.persist(stored, failed)
      return { action: "failed", reason: message, contract: failed, modelCalls: 0 }
    }
    return { action: "admitted", reason: `woke: ${reason}`, contract: running, modelCalls: 0 }
  }

  private decideFromVerdict(
    verdict: ReviewerVerdict | undefined,
    checks: readonly CheckResult[],
  ): { kind: "continue" | "complete" | "blocked" | "rest" | "needs-input" | "needs-approval"; reason: string } {
    if (!verdict) {
      if (checks.length > 0 && !checksPassed(checks))
        return { kind: "continue", reason: `${failingChecks(checks).length} required check(s) failed` }
      return { kind: "continue", reason: "no reviewer verdict this round" }
    }
    switch (verdict.decision) {
      case "COMPLETE":
        return { kind: "complete", reason: verdict.reason }
      case "BLOCKED":
        return { kind: "blocked", reason: verdict.reason }
      case "REST":
        return { kind: "rest", reason: verdict.reason }
      case "NEEDS_INPUT":
        return { kind: "needs-input", reason: verdict.reason }
      case "NEEDS_APPROVAL":
        return { kind: "needs-approval", reason: verdict.reason }
      case "NO_PROGRESS":
      case "CONTINUE":
      default:
        return { kind: "continue", reason: verdict.reason }
    }
  }

  private markCriteriaMet(
    contract: GoalContract,
    verdict: ReviewerVerdict | undefined,
    checks: readonly CheckResult[],
    now: number,
  ): GoalContract {
    let next = contract
    const unresolved = (verdict?.unresolved ?? []).map((item) => item.toLowerCase())
    const evidence = [
      ...(verdict?.evidence ?? []),
      ...checks.filter((check) => check.status === "pass").map((check) => `check ${check.id} passed`),
    ]
    for (const criterion of contract.criteria) {
      if (!criterion.required || criterion.status === "met") continue
      const mentioned = unresolved.some(
        (item) => item.includes(criterion.id.toLowerCase()) || item.includes(criterion.text.toLowerCase().slice(0, 40)),
      )
      if (mentioned) continue
      next = setCriterionStatus(next, criterion.id, "met", evidence.slice(0, 4).join("; ") || "reviewer verified", now)
    }
    return next
  }

  private restConditions(contract: GoalContract, reason: string, now: number): readonly WaitCondition[] {
    if (contract.waits.length > 0) return contract.waits
    // No configured wake condition: rest on a bounded, backing-off interval instead of looping.
    return [
      {
        id: `auto-rest:${contract.runID}`,
        kind: "interval",
        everyMs: this.deps.defaultRestIntervalMs,
        nextAt: now + this.deps.defaultRestIntervalMs,
        maxPolls: this.deps.defaultRestPolls,
        polls: 0,
        reason,
      },
    ]
  }

  private async checkSpecs(contract: GoalContract, runtime: RunRuntime): Promise<readonly CheckSpec[]> {
    if (runtime.checks) return runtime.checks
    const specs =
      contract.verification.checks === "auto"
        ? await inferChecks(this.deps.fs, contract.directory)
        : contract.verification.checks
    runtime.checks = specs
    return specs
  }

  private async accountUsage(contract: GoalContract, runtime: RunRuntime, now: number): Promise<GoalContract> {
    let usage = contract.usage
    for (const delta of runtime.usage) usage = applyDelta(usage, delta)
    runtime.usage = []

    // Reconcile against the authoritative message list so a missed event cannot under-count.
    const messages = await this.deps.host.sessionMessages(contract.sessionID)
    let observed = { ...EMPTY_USAGE }
    for (const message of messages) {
      if (!message.tokens && message.costUsd === undefined) continue
      observed = applyDelta(observed, {
        ...(message.tokens
          ? {
              input: message.tokens.input,
              output: message.tokens.output,
              reasoning: message.tokens.reasoning,
              cacheRead: message.tokens.cacheRead,
              cacheWrite: message.tokens.cacheWrite,
            }
          : {}),
        ...(message.costUsd === undefined ? {} : { costUsd: message.costUsd }),
      })
    }
    usage = reconcile(usage, observed)
    usage = {
      ...usage,
      activeTimeMs: usage.activeTimeMs + Math.max(0, runtime.activeMs),
      wallTimeMs: Math.max(usage.wallTimeMs, now - contract.createdAt),
    }
    runtime.activeMs = 0
    // `updatedAt` is deliberately left alone: guarded writes compare against the record we loaded.
    return { ...contract, usage }
  }

  private async finalise(
    contract: GoalContract,
    evidence: RoundEvidence,
    checks: readonly CheckResult[],
    now: number,
    outstanding: readonly string[],
    blockers: readonly string[],
    runtime: RunRuntime,
    verdict?: ReviewerVerdict,
  ): Promise<GoalContract> {
    const checkpoint = buildCheckpoint({
      contract,
      evidence: { ...evidence, checkResults: checks },
      now,
      usage: contract.usage,
      outstanding,
      nextActions: verdict?.nextActions ?? [],
      blockers,
      decisions: verdict ? [`reviewer ${verdict.decision}: ${truncate(verdict.reason, 200)}`] : [],
    })
    await this.deps.store.putCheckpoint(contract.runID, checkpoint)
    await this.deps.store.pruneCheckpoints(contract.runID, 20)
    await this.deps.store.pruneOperations(contract.runID, 50)
    const next: GoalContract = { ...contract, checkpoint, checkpointCount: contract.checkpointCount + 1, updatedAt: now }
    runtime.lastBoundaryAt = now
    // Keep the small durable goal representation current for the next step and across compaction.
    try {
      await this.deps.host.putInstructionEntry(contract.sessionID, INSTRUCTION_KEY, renderGoalContext(next))
    } catch (error) {
      this.deps.log("could not update the instruction entry", { runID: contract.runID, error: String(error) })
    }
    return next
  }

  /**
   * Take ownership when the recorded lease has expired. A live lease is never stolen, which is what
   * keeps a second process from driving the same run. An expired lease is a dead owner: after a
   * restart, or after a plugin reload inside the same server, the next boundary adopts the run.
   */
  private async ensureOwnership(contract: GoalContract): Promise<GoalContract | undefined> {
    if (contract.lease.owner === this.deps.host.owner) return contract
    const now = this.deps.clock.now()
    if (contract.lease.expiresAt > now) return undefined
    const next: GoalContract = {
      ...contract,
      lease: {
        owner: this.deps.host.owner,
        epoch: contract.lease.epoch + 1,
        acquiredAt: now,
        expiresAt: now + this.deps.leaseMs,
      },
      updatedAt: now,
    }
    const stored = await this.deps.store.replace(contract, next)
    if (stored) this.deps.log("adopted a run after its lease expired", { runID: contract.runID, epoch: stored.lease.epoch })
    return stored
  }

  private async persist(expected: GoalContract, next: GoalContract): Promise<GoalContract | undefined> {
    const now = this.deps.clock.now()
    // Every write renews the lease, so a live controller keeps ownership without a separate
    // heartbeat that could race with a guarded write.
    const renewed: GoalContract = {
      ...next,
      lease: { ...next.lease, owner: this.deps.host.owner, expiresAt: now + this.deps.leaseMs },
    }
    const stored = await this.deps.store.replace(expected, renewed)
    if (!stored) this.deps.log("guarded write rejected", { runID: expected.runID, state: next.state })
    return stored
  }

  /** Re-read the durable contract and confirm nobody changed it since we loaded it. */
  private async stillAdmissible(contract: GoalContract): Promise<boolean> {
    const latest = await this.deps.store.get(contract.runID)
    if (!latest) return false
    return latest.updatedAt === contract.updatedAt && latest.state === contract.state && ADMISSIBLE_STATES.includes(latest.state)
  }

  private async serialise<T>(runtime: RunRuntime, fn: () => Promise<T>): Promise<T> {
    const previous = RUN_LOCKS.get(runtime.runID) ?? Promise.resolve()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    RUN_LOCKS.set(runtime.runID, gate)
    runtime.lock = gate
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release?.()
      if (RUN_LOCKS.get(runtime.runID) === gate) RUN_LOCKS.delete(runtime.runID)
    }
  }
}
