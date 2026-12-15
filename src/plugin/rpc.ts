import type { GoalContract } from "../core/types.js"
import { formatDuration, formatNumber } from "../budgets/accounting.js"
import { truncate } from "../core/goal-contract.js"
import type { Checkpoint } from "../core/types.js"
import { describeCondition, nextDueAt } from "../scheduling/conditions.js"
import { planProgress } from "../goals/planner.js"

/**
 * Transport contract for the plugin RPC.
 *
 * Plain JSON Schema is used deliberately: the package then needs no runtime dependency on
 * `@opencode/schema`, and the same definition can be imported by the TUI part and by external
 * clients without loading the server implementation.
 */
export const PersistentRpc = {
  id: "opencode.persistent",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { run: { type: ["object", "null"] } },
        required: ["run"],
        additionalProperties: false,
      },
    },
    list: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { runs: { type: "array", items: { type: "object" } } },
        required: ["runs"],
        additionalProperties: false,
      },
    },
    command: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          text: { type: "string" },
        },
        required: ["sessionID", "text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, message: { type: "string" } },
        required: ["ok", "message"],
        additionalProperties: false,
      },
    },
    history: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, limit: { type: "number" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { checkpoints: { type: "array", items: { type: "object" } } },
        required: ["checkpoints"],
        additionalProperties: false,
      },
    },
    wake: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, reason: { type: "string" } },
        required: ["sessionID", "reason"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, message: { type: "string" } },
        required: ["ok", "message"],
        additionalProperties: false,
      },
    },
    report: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { report: { type: "string" } },
        required: ["report"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, run: { type: ["object", "null"] } },
        required: ["sessionID", "run"],
        additionalProperties: false,
      },
    },
  },
} as const

const STATE_LABEL: Record<string, string> = {
  DISABLED: "Disabled",
  INITIALIZING: "Initializing",
  PLANNING: "Planning",
  EXECUTING: "Executing",
  VERIFYING: "Verifying",
  REVIEWING: "Reviewing",
  REFINING: "Refining",
  RESTING: "Resting",
  RETRYING: "Retrying",
  WAITING_FOR_USER: "Waiting for you",
  WAITING_FOR_APPROVAL: "Waiting for approval",
  BLOCKED: "Blocked",
  PAUSED: "Paused",
  RECOVERING: "Recovering",
  COMPLETED: "Goal reached",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
}

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state
}

export function phaseLabel(state: string): string {
  switch (state) {
    case "INITIALIZING":
      return "Setup"
    case "PLANNING":
      return "Planning"
    case "EXECUTING":
      return "Implementation"
    case "VERIFYING":
      return "Verification"
    case "REVIEWING":
      return "Review"
    case "REFINING":
      return "Refinement"
    case "RESTING":
      return "Waiting for event"
    case "RETRYING":
      return "Retry backoff"
    case "WAITING_FOR_USER":
    case "WAITING_FOR_APPROVAL":
      return "Waiting for input"
    default:
      return stateLabel(state)
  }
}

/** Multi-line status block, close to the target TUI presentation. */
export function renderStatus(contract: GoalContract, now: number): string {
  const elapsed = now - contract.createdAt
  const criteria = contract.criteria.filter((criterion) => criterion.required)
  const met = criteria.filter((criterion) => criterion.status === "met").length
  const checkpoint = contract.checkpoint
  const latestVerification = contract.verificationResults?.at(-1)
  const checks = latestVerification?.checks.length ?? checkpoint?.testResults.length ?? 0
  const passed =
    latestVerification?.checks.filter((check) => check.status === "pass").length ??
    checkpoint?.testResults.filter((line) => line.includes(": pass")).length ??
    0
  const budget =
    contract.budgets.maxTotalTokens > 0
      ? `${Math.min(100, Math.round((contract.usage.totalTokens / contract.budgets.maxTotalTokens) * 100))}%`
      : "no token cap"
  const progress = planProgress(contract.tasks ?? [])
  const activeTask = contract.plan?.activeTaskID
    ? contract.tasks.find((task) => task.id === contract.plan.activeTaskID)
    : undefined
  const subagents = (contract.subagents ?? []).filter((item) => item.status === "running" || item.status === "pending").length
  const nextWake = contract.waits
    ?.map((wait) => nextDueAt(wait))
    .filter((at): at is number => at !== undefined)
    .sort((a, b) => a - b)[0]
  const lines: string[] = []
  lines.push("∞ Persistent Mode")
  lines.push("")
  lines.push(`Objective: ${truncate(contract.objective.current || "(no objective)", 160)}`)
  lines.push(`State: ${stateLabel(contract.state)}`)
  lines.push(`Phase: ${phaseLabel(contract.state)}`)
  lines.push(`Elapsed: ${formatDuration(elapsed)}`)
  lines.push(`Iterations: ${contract.iteration}/${contract.budgets.maxIterations}`)
  lines.push(`Tasks: ${progress.completed}/${progress.total} completed · ${progress.remaining} remaining${progress.blocked > 0 ? ` · ${progress.blocked} blocked` : ""}`)
  if (activeTask) lines.push(`Current: ${truncate(activeTask.title, 160)}`)
  if (contract.plan?.activeTaskID) lines.push(`Subtask: ${contract.plan.activeTaskID}`)
  lines.push(`Agents: ${subagents} active`)
  lines.push(`Tokens: ${formatNumber(contract.usage.totalTokens)} (in ${formatNumber(contract.usage.inputTokens)}, out ${formatNumber(contract.usage.outputTokens)}, reasoning ${formatNumber(contract.usage.reasoningTokens)}, cached ${formatNumber(contract.usage.cacheReadTokens + contract.usage.cacheWriteTokens)})`)
  lines.push(`Cost: ${contract.usage.costKnown ? `$${contract.usage.costUsd.toFixed(2)}` : "unknown"}`)
  lines.push(`Budget: ${budget}${contract.usage.activeTimeMs > 0 ? ` · active ${formatDuration(contract.usage.activeTimeMs)}` : ""}`)
  if (criteria.length > 0) lines.push(`Criteria: ${met}/${criteria.length} met`)
  if (checks > 0) lines.push(`Verification: ${passed}/${checks} checks passed`)
  if (contract.reasoningEffort) lines.push(`Reasoning effort: ${contract.reasoningEffort} (fixed while active)`)
  if (contract.improvement?.iteration) lines.push(`Improvement round: ${contract.improvement.iteration}`)
  if (nextWake !== undefined) lines.push(`Next wake: ${new Date(nextWake).toISOString()}`)
  if (contract.waits.length > 0) {
    lines.push("")
    lines.push("Waiting for:")
    for (const wait of contract.waits.slice(0, 4)) lines.push(`- ${truncate(describeCondition(wait), 140)}`)
  }
  if (contract.plan) {
    const pending = contract.tasks.filter((task) => task.status === "pending" || task.status === "in_progress")
    if (pending.length > 0) {
      lines.push("")
      lines.push("Pending tasks:")
      for (const task of pending.slice(0, 6)) lines.push(`- ${task.id} [${task.status}] ${truncate(task.title, 140)}`)
    }
    const blocked = contract.tasks.filter((task) => task.status === "blocked")
    if (blocked.length > 0) {
      lines.push("Blockers:")
      for (const task of blocked.slice(0, 5)) lines.push(`- ${task.id} ${truncate(task.title, 140)}`)
    }
  }
  if (contract.approvals.length > 0) {
    lines.push("")
    lines.push("Permissions pending:")
    for (const approval of contract.approvals.slice(0, 4)) lines.push(`- ${approval.action}: ${approval.resources.join(", ")}`)
  }
  const notifications = (contract.notifications ?? []).filter((item) => !item.acknowledged)
  if (notifications.length > 0) {
    lines.push("")
    lines.push("Notifications:")
    for (const notification of notifications.slice(-4)) lines.push(`- ${notification.kind}: ${truncate(notification.message, 160)}`)
  }
  if (checkpoint?.nextActions.length) {
    lines.push("")
    lines.push("Current activity:")
    lines.push(truncate(checkpoint.nextActions[0] ?? "", 160))
  }
  if (contract.stopReason) {
    lines.push("")
    lines.push(`Stop: ${contract.stopReason.code} — ${truncate(contract.stopReason.message, 200)}`)
  }
  lines.push("")
  lines.push(`Run: ${contract.runID} · revision ${contract.objective.revision}`)
  return lines.join("\n")
}

export function renderCompact(contract: GoalContract): string {
  // Defensive about partial shapes: the TUI may hold a summary (for example a
  // server-published change before a full refresh), and rendering must never throw.
  const criteria = (contract.criteria ?? []).filter((criterion) => criterion.required)
  const met = criteria.filter((criterion) => criterion.status === "met").length
  const maxTotalTokens = contract.budgets?.maxTotalTokens ?? 0
  const totalTokens = contract.usage?.totalTokens ?? 0
  const budget = maxTotalTokens > 0 ? `${Math.round((totalTokens / maxTotalTokens) * 100)}%` : "—"
  const tasks = contract.tasks ?? []
  const completed = tasks.filter((task) => task.status === "completed").length
  const parts = [
    `∞ ${stateLabel(contract.state ?? "UNKNOWN")}`,
    `iter ${contract.iteration ?? 0}`,
    `tok ${formatNumber(totalTokens)}`,
    `budget ${budget}`,
  ]
  if (contract.usage?.costKnown) parts.push(`$${(contract.usage.costUsd ?? 0).toFixed(2)}`)
  if (tasks.length > 0) parts.push(`tasks ${completed}/${tasks.length}`)
  if (criteria.length > 0) parts.push(`${met}/${criteria.length} criteria`)
  return parts.join(" · ")
}

export function renderHistory(checkpoints: readonly Checkpoint[]): string {
  if (checkpoints.length === 0) return "No checkpoints yet."
  const lines: string[] = ["Checkpoints (newest first):", ""]
  for (const checkpoint of checkpoints) {
    lines.push(`#${checkpoint.seq} ${new Date(checkpoint.at).toISOString()} · ${stateLabel(checkpoint.phase)} · iteration ${checkpoint.iteration}`)
    if (checkpoint.outstanding.length > 0) lines.push(`  outstanding: ${truncate(checkpoint.outstanding.join("; "), 240)}`)
    if (checkpoint.knownFailures.length > 0) lines.push(`  failures: ${truncate(checkpoint.knownFailures.join("; "), 240)}`)
    if (checkpoint.modifiedFiles.length > 0) lines.push(`  files: ${truncate(checkpoint.modifiedFiles.join(", "), 200)}`)
    lines.push("")
  }
  return lines.join("\n").trimEnd()
}

export function renderHelpFooter(): string {
  return "[P] Pause  [S] Status  [C] Cancel"
}
