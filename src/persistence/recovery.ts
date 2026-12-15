import type { HostPort } from "../core/ports.js"
import type { GoalContract } from "../core/types.js"
import { ADMISSIBLE_STATES, TERMINAL_STATES } from "../core/types.js"
import { recordHistory, transition, withStop } from "../core/goal-contract.js"
import type { RunStore } from "./store.js"

export interface RecoveryPlan {
  readonly runID: string
  readonly action: "resume" | "pause" | "cancel" | "keep"
  readonly reason: string
  readonly contract: GoalContract
  /** Operations that were in flight when the process died. They are aborted, never replayed. */
  readonly abortedOperations: readonly string[]
}

export interface RecoveryDeps {
  readonly host: HostPort
  readonly store: RunStore
  readonly now: number
  readonly leaseMs: number
  /** Optional project scope; runs from another project are never reconciled by this instance. */
  readonly projectID?: string
  readonly log: (message: string, data?: Record<string, unknown>) => void
}

const ACTIVE_STATES = new Set<string>([
  ...ADMISSIBLE_STATES,
  "INITIALIZING",
  "RESTING",
  "WAITING_FOR_APPROVAL",
  "WAITING_FOR_USER",
  "RECOVERING",
])

/**
 * Reconcile durable state with the real world after a restart.
 *
 * Rules:
 * - A run whose session no longer exists is cancelled.
 * - An operation recorded as an intent but never committed is aborted. Side-effectful work is
 *   never replayed: recovery only ever admits a *fresh* continuation that asks the model to
 *   re-check the current state.
 * - A run that was active in an earlier process is paused unless `autoResumeAfterRestart` is set.
 * - A run whose lease is still held by a live owner is left alone (single-controller guarantee).
 */
export async function planRecovery(deps: RecoveryDeps): Promise<readonly RecoveryPlan[]> {
  const { host, store, now, leaseMs } = deps
  const plans: RecoveryPlan[] = []
  const runs = await store.list()

  for (const contract of runs) {
    if (deps.projectID && contract.projectID !== deps.projectID) continue
    if (TERMINAL_STATES.includes(contract.state)) continue
    const session = await host.sessionInfo(contract.sessionID)
    if (!session) {
      const cancelled = withStop(transition(contract, "CANCELLED", "the session no longer exists", now), {
        code: "cancelled",
        message: "the session no longer exists",
        at: now,
      })
      plans.push({ runID: contract.runID, action: "cancel", reason: "session missing", contract: cancelled, abortedOperations: [] })
      continue
    }

    if (!ACTIVE_STATES.has(contract.state)) {
      // Parked by the user (including budget/circuit pauses), disabled, or failed: nothing to reconcile.
      continue
    }

    if (contract.lease.owner === host.owner) {
      // Same process: the in-memory runtime is still valid.
      continue
    }

    const leaseLive = contract.lease.expiresAt > now
    if (leaseLive) {
      // Another controller may still own this run; never steal a live lease, and never mutate its
      // operation records while it is alive.
      deps.log("skipping recovery: lease is still held", { runID: contract.runID, owner: contract.lease.owner })
      continue
    }

    // Only an expired lease is reconciled. Intent records are aborted in the plan, never replayed.
    const aborted: string[] = []
    for (const op of await store.listOperations(contract.runID)) {
      if (op.state === "intent") aborted.push(op.opID)
    }

    // Cancel any child sessions that were running as subagents so recovery never orphans them.
    for (const subagent of contract.subagents) {
      if ((subagent.status === "running" || subagent.status === "pending") && subagent.sessionID) {
        try {
          await host.cancelSession?.(subagent.sessionID)
        } catch {
          // Best-effort child cleanup; the lost child will not drive the parent run.
        }
      }
    }
    const lostSubagents = contract.subagents.map((subagent) =>
      subagent.status === "running" || subagent.status === "pending"
        ? { ...subagent, status: "failed" as const, error: "interrupted by server restart", finishedAt: now }
        : subagent,
    )

    let taken: GoalContract = {
      ...contract,
      subagents: lostSubagents,
      lease: { owner: host.owner, epoch: contract.lease.epoch + 1, acquiredAt: now, expiresAt: now + leaseMs },
      controlEpoch: contract.controlEpoch + 1,
    }
    try {
      const workspace = await host.workspace()
      taken = recordHistory(taken, {
        kind: "recovery",
        message: `reconciled workspace fingerprint ${workspace.fingerprint} after restart; a fresh continuation will re-check filesystem state`,
        data: { workspaceFingerprint: workspace.fingerprint, changedFiles: workspace.changedFiles.slice(0, 20) },
      }, now)
    } catch {
      // Workspace reconciliation is best effort; the fresh continuation still re-checks state.
    }

    if (aborted.length > 0) {
      const noted = recordHistory(taken, {
        kind: "recovery",
        message: `aborted ${aborted.length} in-flight operation(s) instead of replaying them`,
        data: { operations: aborted },
      }, now)
      const plan = await finish(noted, now, {
        autoResume: taken.autoResumeAfterRestart,
        reason: "the process restarted while an operation was in flight",
      })
      plans.push({ ...plan, abortedOperations: aborted })
      continue
    }

    const plan = await finish(taken, now, { autoResume: taken.autoResumeAfterRestart, reason: "the server restarted while the run was active" })
    plans.push(plan)
  }

  return plans
}

async function finish(
  contract: GoalContract,
  now: number,
  options: { autoResume: boolean; reason: string },
): Promise<RecoveryPlan> {
  if (options.autoResume) {
    const recovering = transition(contract, "RECOVERING", `${options.reason}; reconciling`, now)
    return { runID: contract.runID, action: "resume", reason: options.reason, contract: recovering, abortedOperations: [] }
  }
  const paused = withStop(transition(contract, "PAUSED", options.reason, now), {
    code: "paused",
    message: options.reason,
    at: now,
  })
  return { runID: contract.runID, action: "pause", reason: options.reason, contract: paused, abortedOperations: [] }
}
