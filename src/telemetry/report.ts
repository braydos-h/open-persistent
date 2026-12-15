import type { GoalContract } from "../core/types.js"
import { formatDuration, formatNumber } from "../budgets/accounting.js"
import { redact, truncate } from "../core/goal-contract.js"
import { planProgress, renderPlan } from "../goals/planner.js"
import { describeCondition } from "../scheduling/conditions.js"
import type { LogRecord } from "./logger.js"

/** Exportable, human-readable execution report with no credentials or private reasoning. */
export function renderExecutionReport(contract: GoalContract, logs: readonly LogRecord[] = [], now = Date.now()): string {
  const lines: string[] = []
  lines.push(`# Persistent Mode execution report — ${contract.runID}`)
  lines.push("")
  lines.push(`- Session: ${contract.sessionID}`)
  lines.push(`- Project: ${contract.projectID}`)
  lines.push(`- State: ${contract.state}`)
  lines.push(`- Objective revision: ${contract.objective.revision}`)
  lines.push(`- Iteration: ${contract.iteration}/${contract.budgets.maxIterations}`)
  lines.push(`- Elapsed: ${formatDuration(now - contract.createdAt)}`)
  lines.push(`- Tokens: ${formatNumber(contract.usage.totalTokens)}`)
  lines.push(`- Cost: ${contract.usage.costKnown ? `$${contract.usage.costUsd.toFixed(4)}` : "unknown (provider did not report cost)"}`)
  lines.push(`- Created: ${new Date(contract.createdAt).toISOString()}`)
  lines.push(`- Updated: ${new Date(contract.updatedAt).toISOString()}`)
  lines.push("")
  lines.push("## Objective")
  lines.push("")
  lines.push(contract.objective.current)
  if (contract.expectedOutcome) {
    lines.push("")
    lines.push(`Expected outcome: ${contract.expectedOutcome}`)
  }
  if (contract.secondaryObjectives.length > 0) {
    lines.push("")
    lines.push("Secondary objectives:")
    for (const item of contract.secondaryObjectives) lines.push(`- ${item}`)
  }
  lines.push("")
  lines.push("## Constraints")
  lines.push("")
  if (contract.constraints.length === 0) lines.push("None recorded.")
  else for (const constraint of contract.constraints) lines.push(`- ${constraint}`)
  lines.push("")
  lines.push("## Completion criteria")
  lines.push("")
  if (contract.criteria.length === 0) lines.push("No explicit criteria; verification checks and the reviewer decide completion.")
  else
    for (const criterion of contract.criteria)
      lines.push(`- [${criterion.status}] ${criterion.id}${criterion.required ? " (required)" : " (optional)"}: ${criterion.text}`)
  lines.push("")
  lines.push("## Plan")
  lines.push("")
  lines.push(renderPlan(contract.tasks, contract.plan))
  const progress = planProgress(contract.tasks)
  lines.push("")
  lines.push(
    `Task summary: ${progress.completed} completed, ${progress.remaining} remaining, ${progress.inProgress} active, ${progress.blocked} blocked, ${progress.revalidation} need revalidation.`,
  )
  if (contract.assumptions.length > 0) {
    lines.push("")
    lines.push("## Assumptions")
    lines.push("")
    for (const item of contract.assumptions) lines.push(`- ${item.text} (${item.source})`)
  }
  if (contract.decisions.length > 0) {
    lines.push("")
    lines.push("## Decisions")
    lines.push("")
    for (const item of contract.decisions) lines.push(`- ${item.text}${item.rationale ? ` — ${item.rationale}` : ""}`)
  }
  if (contract.failedApproaches.length > 0) {
    lines.push("")
    lines.push("## Failed approaches")
    lines.push("")
    for (const item of contract.failedApproaches) lines.push(`- ${item.approach}: ${item.reason} (attempts: ${item.attempts})`)
  }
  lines.push("")
  lines.push("## Verification evidence")
  lines.push("")
  if (contract.verificationResults.length === 0) lines.push("No verification evidence recorded yet.")
  else {
    for (const record of contract.verificationResults.slice(-10)) {
      lines.push(`### #${record.seq} ${new Date(record.at).toISOString()} (${record.kind}) — ${record.passed ? "passed" : "not passed"}`)
      for (const check of record.checks)
        lines.push(`- check ${check.id}: ${check.status} — ${truncate(redact(check.summary), 200)}`)
      if (record.verdict) lines.push(`- reviewer: ${record.verdict.decision} — ${truncate(redact(record.verdict.reason), 300)}`)
      for (const evidence of record.evidence.slice(0, 6)) lines.push(`- evidence: ${truncate(redact(evidence), 240)}`)
    }
  }
  if (contract.waits.length > 0) {
    lines.push("")
    lines.push("## Pending waits")
    lines.push("")
    for (const wait of contract.waits) lines.push(`- ${describeCondition(wait)}`)
  }
  if (contract.stopConditions.length > 0) {
    lines.push("")
    lines.push("## Stopping conditions")
    lines.push("")
    for (const condition of contract.stopConditions) lines.push(`- ${condition.kind}: ${condition.reason}`)
  }
  if (contract.approvals.length > 0) {
    lines.push("")
    lines.push("## Pending approvals")
    lines.push("")
    for (const approval of contract.approvals) lines.push(`- ${approval.action}: ${approval.resources.join(", ")}`)
  }
  if (contract.stopReason) {
    lines.push("")
    lines.push(`## Stop reason`)
    lines.push("")
    lines.push(`${contract.stopReason.code}: ${contract.stopReason.message}`)
  }
  lines.push("")
  lines.push("## Recent execution history")
  lines.push("")
  for (const entry of contract.history.slice(-30))
    lines.push(`- ${new Date(entry.at).toISOString()} [${entry.kind}/${entry.state}] ${truncate(redact(entry.message), 240)}`)
  if (logs.length > 0) {
    lines.push("")
    lines.push("## Structured logs")
    lines.push("")
    for (const record of logs.slice(-50))
      lines.push(`- ${new Date(record.ts).toISOString()} [${record.level}] ${record.event}: ${record.message}`)
  }
  return `${lines.join("\n").trimEnd()}\n`
}

export function renderNotification(contract: GoalContract): string | undefined {
  const pending = contract.notifications.filter((item) => !item.acknowledged)
  if (pending.length === 0) return undefined
  return pending
    .slice(-3)
    .map((item) => `${item.kind}: ${item.message}`)
    .join("\n")
}
