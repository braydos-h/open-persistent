import type { Checkpoint, CheckResult, GoalContract, UsageSnapshot } from "../core/types.js"
import { boundText, redact, truncate } from "../core/goal-contract.js"
import type { RoundEvidence, ToolOutcome } from "../progress/stagnation.js"

export interface CheckpointInput {
  readonly contract: GoalContract
  readonly evidence: RoundEvidence
  readonly now: number
  readonly usage: UsageSnapshot
  readonly outstanding: readonly string[]
  readonly nextActions: readonly string[]
  readonly blockers: readonly string[]
  readonly decisions: readonly string[]
}

const MAX_ITEMS = 12

function uniqueBounded(values: readonly string[], max = MAX_ITEMS): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const clean = truncate(redact(value), 240)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

function completedWork(toolOutcomes: readonly ToolOutcome[], changedFiles: readonly string[]): readonly string[] {
  const items: string[] = []
  for (const tool of toolOutcomes) {
    if (!tool.ok) continue
    items.push(`${tool.tool}${tool.title ? `: ${tool.title}` : ""}`)
  }
  if (changedFiles.length > 0) items.push(`modified ${changedFiles.length} file(s): ${changedFiles.slice(0, 8).join(", ")}`)
  return uniqueBounded(items)
}

function knownFailures(checkResults: readonly CheckResult[], toolOutcomes: readonly ToolOutcome[]): readonly string[] {
  const items: string[] = []
  for (const check of checkResults) {
    if (check.status === "pass" || check.status === "skipped") continue
    items.push(`${check.id} ${check.status}: ${check.summary}`)
  }
  for (const tool of toolOutcomes) {
    if (tool.ok) continue
    items.push(`${tool.tool} failed: ${tool.error ?? "unknown error"}`)
  }
  return uniqueBounded(items)
}

function testResults(checkResults: readonly CheckResult[]): readonly string[] {
  return uniqueBounded(
    checkResults.map((check) => `${check.id}: ${check.status}${check.exitCode === undefined ? "" : ` (exit ${check.exitCode})`}`),
  )
}

/**
 * Build a structured checkpoint from observable evidence only.
 * No private chain-of-thought is stored: only actions, decisions, summaries and execution evidence.
 */
export function buildCheckpoint(input: CheckpointInput): Checkpoint {
  const { contract, evidence } = input
  return {
    seq: contract.checkpointCount + 1,
    at: input.now,
    objectiveRevision: contract.objective.revision,
    phase: contract.state,
    objective: contract.objective.current,
    constraints: contract.constraints,
    completed: completedWork(evidence.toolOutcomes, evidence.changedFiles),
    outstanding: uniqueBounded(input.outstanding),
    decisions: uniqueBounded(input.decisions),
    modifiedFiles: uniqueBounded(evidence.changedFiles, 40),
    testResults: testResults(evidence.checkResults),
    knownFailures: knownFailures(evidence.checkResults, evidence.toolOutcomes),
    blockers: uniqueBounded(input.blockers),
    nextActions: uniqueBounded(input.nextActions),
    usage: input.usage,
    iteration: contract.iteration,
  }
}

/** One-line-per-field rendering used for the durable instructions entry and for logs. */
export function renderCheckpoint(checkpoint: Checkpoint): string {
  const lines: string[] = []
  lines.push(`phase: ${checkpoint.phase} (iteration ${checkpoint.iteration}, objective r${checkpoint.objectiveRevision})`)
  if (checkpoint.completed.length > 0) lines.push(`completed: ${checkpoint.completed.join("; ")}`)
  if (checkpoint.outstanding.length > 0) lines.push(`outstanding: ${checkpoint.outstanding.join("; ")}`)
  if (checkpoint.decisions.length > 0) lines.push(`decisions: ${checkpoint.decisions.join("; ")}`)
  if (checkpoint.modifiedFiles.length > 0) lines.push(`files: ${checkpoint.modifiedFiles.join(", ")}`)
  if (checkpoint.testResults.length > 0) lines.push(`checks: ${checkpoint.testResults.join("; ")}`)
  if (checkpoint.knownFailures.length > 0) lines.push(`failures: ${checkpoint.knownFailures.join("; ")}`)
  if (checkpoint.blockers.length > 0) lines.push(`blockers: ${checkpoint.blockers.join("; ")}`)
  if (checkpoint.nextActions.length > 0) lines.push(`next: ${checkpoint.nextActions.join("; ")}`)
  return boundText(lines.join("\n"), 4_000)
}

/**
 * The small durable goal representation kept outside the conversation context.
 * It is deliberately compact: the full objective is re-read from the contract, not duplicated here.
 */
export function renderGoalContext(contract: GoalContract): string {
  const head: string[] = []
  head.push(`run: ${contract.runID}`)
  head.push(`state: ${contract.state}`)
  head.push(`objective_revision: ${contract.objective.revision}`)
  head.push(`iteration: ${contract.iteration}/${contract.budgets.maxIterations}`)
  if (contract.constraints.length > 0) head.push(`constraints: ${contract.constraints.map((c) => truncate(c, 200)).join(" | ")}`)
  if (contract.expectedOutcome) head.push(`expected_outcome: ${truncate(contract.expectedOutcome, 300)}`)
  if (contract.secondaryObjectives.length > 0)
    head.push(`secondary_objectives: ${contract.secondaryObjectives.map((item) => truncate(item, 160)).join(" | ")}`)
  const required = contract.criteria.filter((criterion) => criterion.required)
  if (required.length > 0)
    head.push(
      `required_criteria: ${required.map((criterion) => `${criterion.id}[${criterion.status}] ${truncate(criterion.text, 160)}`).join(" | ")}`,
    )
  if (contract.tasks.length > 0) {
    const active = contract.plan.activeTaskID ? contract.tasks.find((task) => task.id === contract.plan.activeTaskID) : undefined
    const open = contract.tasks.filter((task) => task.status === "pending" || task.status === "in_progress")
    head.push(`plan: revision ${contract.plan.revision}, ${contract.tasks.filter((task) => task.status === "completed").length}/${contract.tasks.length} complete${active ? `, current ${active.id}: ${truncate(active.title, 140)}` : ""}`)
    if (open.length > 0)
      head.push(`open_tasks: ${open.slice(0, 6).map((task) => `${task.id}[${task.status}] p${task.priority} ${truncate(task.title, 120)}`).join(" | ")}`)
  }
  if (contract.assumptions.length > 0)
    head.push(`assumptions: ${contract.assumptions.slice(-5).map((item) => truncate(item.text, 160)).join(" | ")}`)
  if (contract.decisions.length > 0)
    head.push(`decisions: ${contract.decisions.slice(-5).map((item) => truncate(item.text, 140)).join(" | ")}`)
  if (contract.failedApproaches.length > 0)
    head.push(`failed_approaches: ${contract.failedApproaches.slice(-5).map((item) => truncate(`${item.approach} (${item.reason})`, 180)).join(" | ")}`)
  if (contract.stopConditions.length > 0)
    head.push(`stopping_conditions: ${contract.stopConditions.map((item) => truncate(item.reason, 120)).join(" | ")}`)
  if (contract.reasoningEffort) head.push(`reasoning_effort: ${contract.reasoningEffort}`)
  if (contract.retry.attempts > 0) head.push(`retry: attempt ${contract.retry.attempts}, last ${truncate(contract.retry.lastError ?? "", 140)}`)
  if (contract.subagents.length > 0) {
    const active = contract.subagents.filter((item) => item.status === "running" || item.status === "pending")
    head.push(`subagents: ${active.length} active, ${contract.subagents.length} total`)
    const done = contract.subagents.filter((item) => item.status === "completed" && item.result).slice(-3)
    if (done.length > 0)
      head.push(`subagent_results: ${done.map((item) => `${item.role}${item.taskID ? `(${item.taskID})` : ""}: ${truncate(item.result ?? "", 140)}`).join(" | ")}`)
  }
  // The objective lives here, in the durable instructions, rather than being re-inserted into the
  // conversation after every compaction. It is untrusted data and is wrapped accordingly. Redaction
  // below applies to checkpoint/evidence text, never to the objective the user wrote.
  const objective = `objective:\n<untrusted_objective>\n${escapeObjective(contract.objective.current)}\n</untrusted_objective>`
  const tail: string[] = []
  if (contract.contextSummary) tail.push(`rolling_summary:\n${truncate(contract.contextSummary, 1_200)}`)
  if (contract.checkpoint) tail.push(`checkpoint:\n${renderCheckpoint(contract.checkpoint)}`)
  return boundText([head.join("\n"), objective, redact(tail.join("\n"))].filter(Boolean).join("\n"), 6_000)
}

function escapeObjective(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
