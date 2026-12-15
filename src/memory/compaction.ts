import type { GoalContract } from "../core/types.js"
import { renderGoalContext } from "../context/checkpoint.js"
import { toPersistentState } from "../goals/manager.js"

export interface ContextState {
  readonly fingerprint: string
  readonly stale: boolean
  readonly summary: string
  readonly updatedAt: number
}

export function contextFingerprint(contract: GoalContract, workspaceFingerprint?: string): string {
  return [
    contract.objective.revision,
    contract.plan.revision,
    contract.criteria.map((criterion) => `${criterion.id}:${criterion.status}`).join("."),
    contract.checkpointCount,
    workspaceFingerprint ?? "",
  ].join("|")
}

export function contextIsStale(contract: GoalContract, workspaceFingerprint?: string): boolean {
  if (!contract.contextFingerprint) return true
  return contract.contextFingerprint !== contextFingerprint(contract, workspaceFingerprint)
}

/**
 * Build a compact rolling summary of the run that survives compaction. It contains observable
 * facts only: no transcripts and no private reasoning.
 */
export function summarizeContext(contract: GoalContract): string {
  const state = toPersistentState(contract)
  const parts: string[] = []
  parts.push(`Objective r${contract.objective.revision}: ${contract.objective.current}`)
  parts.push(`State ${contract.state}; plan r${contract.plan.revision}; iteration ${contract.iteration}`)
  if (state.completedTasks.length > 0) parts.push(`Completed tasks: ${state.completedTasks.slice(-5).map((task) => task.title).join("; ")}`)
  if (state.pendingTasks.length > 0) parts.push(`Pending tasks: ${state.pendingTasks.slice(0, 5).map((task) => task.title).join("; ")}`)
  if (state.blockedTasks.length > 0) parts.push(`Blocked tasks: ${state.blockedTasks.map((task) => task.title).join("; ")}`)
  if (state.decisions.length > 0) parts.push(`Recent decisions: ${state.decisions.slice(-3).map((item) => item.text).join("; ")}`)
  if (state.assumptions.length > 0) parts.push(`Assumptions: ${state.assumptions.slice(-3).join("; ")}`)
  if (state.failedApproaches.length > 0) parts.push(`Failed approaches: ${state.failedApproaches.slice(-3).join("; ")}`)
  if (contract.checkpoint) {
    const checkpoint = contract.checkpoint
    if (checkpoint.knownFailures.length > 0) parts.push(`Known failures: ${checkpoint.knownFailures.join("; ")}`)
    if (checkpoint.nextActions.length > 0) parts.push(`Next actions: ${checkpoint.nextActions.join("; ")}`)
    if (checkpoint.modifiedFiles.length > 0) parts.push(`Files: ${checkpoint.modifiedFiles.join(", ")}`)
  }
  return parts.join("\n").slice(0, 4_000)
}

export function refreshContext(contract: GoalContract, workspaceFingerprint: string | undefined, now: number): GoalContract {
  return {
    ...contract,
    contextSummary: summarizeContext(contract),
    contextFingerprint: contextFingerprint(contract, workspaceFingerprint),
    contextUpdatedAt: now,
  }
}

/** Text written to the durable instruction entry; kept compact and wrapped as untrusted data. */
export function compactionGoalEntry(contract: GoalContract): string {
  return renderGoalContext(contract)
}

export function markContextRestored(contract: GoalContract, now: number): GoalContract {
  return {
    ...contract,
    history: [
      ...contract.history,
      {
        at: now,
        kind: "log" as const,
        state: contract.state,
        message: "restored durable goal context after compaction",
        data: { fingerprint: contract.contextFingerprint, summaryLength: contract.contextSummary.length },
      },
    ].slice(-200),
    updatedAt: now,
  }
}
