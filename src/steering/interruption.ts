import type { GoalContract } from "../core/types.js"
import { bumpControl, clearStop, transition, withStop } from "../core/goal-contract.js"

export interface InterruptionAction {
  readonly contract: GoalContract
  readonly retract: boolean
  readonly interrupt: boolean
  readonly disarm: boolean
}

/** Pause is immediate: bump the fence, retract a queued admission and interrupt in-flight work. */
export function pauseContract(contract: GoalContract, reason: string, now: number, code: "paused" | "native_goal_conflict" = "paused"): InterruptionAction {
  if (["COMPLETED", "CANCELLED", "PAUSED"].includes(contract.state)) {
    return { contract, retract: false, interrupt: false, disarm: contract.state === "PAUSED" }
  }
  const next = withStop(transition(bumpControl(contract, now), "PAUSED", reason, now), { code, message: reason, at: now })
  return { contract: next, retract: true, interrupt: true, disarm: true }
}

/** Cancellation is final for the run: disarm, retract and interrupt immediately. */
export function cancelContract(contract: GoalContract, reason: string, now: number): InterruptionAction {
  if (contract.state === "CANCELLED") return { contract, retract: false, interrupt: false, disarm: true }
  const next = withStop(transition(bumpControl(contract, now), "CANCELLED", reason, now), {
    code: "cancelled",
    message: reason,
    at: now,
  })
  return { contract: next, retract: true, interrupt: true, disarm: true }
}

/** Resume clears a stale stop reason and bumps the control fence. */
export function resumeContract(contract: GoalContract, reason: string, now: number, owner: string, leaseMs: number): GoalContract {
  const resumed = bumpControl(
    {
      ...contract,
      lease: { owner, epoch: contract.lease.epoch + 1, acquiredAt: now, expiresAt: now + leaseMs },
      waits: [],
      approvals: [],
    },
    now,
  )
  return transition(clearStop(resumed), "EXECUTING", reason, now)
}

export function disableContract(contract: GoalContract, now: number): GoalContract {
  if (contract.state === "DISABLED") return contract
  return withStop(transition(bumpControl(contract, now), "DISABLED", "Persistent Mode disabled for this session", now), {
    code: "paused",
    message: "Persistent Mode disabled by the user",
    at: now,
  })
}
