import type { GoalContract } from "../core/types.js"
import { formatDuration, formatNumber } from "../budgets/accounting.js"
import { truncate } from "../core/goal-contract.js"
import type { Checkpoint } from "../core/types.js"
import { describeCondition } from "../scheduling/conditions.js"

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
  CREATED: "Created",
  PLANNING: "Planning",
  RUNNING: "Executing",
  VERIFYING: "Verifying",
  RESTING: "Resting",
  WAITING_FOR_INPUT: "Waiting for you",
  WAITING_FOR_APPROVAL: "Waiting for approval",
  RETRYING: "Retrying",
  PAUSED: "Paused",
  RECOVERING: "Recovering",
  COMPLETED: "Goal reached",
  BLOCKED: "Blocked",
  BUDGET_EXHAUSTED: "Budget exhausted",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
}

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state
}

/** Multi-line status block, close to the target TUI presentation. */
export function renderStatus(contract: GoalContract, now: number): string {
  const elapsed = now - contract.createdAt
  const criteria = contract.criteria.filter((criterion) => criterion.required)
  const met = criteria.filter((criterion) => criterion.status === "met").length
  const checkpoint = contract.checkpoint
  const checks = checkpoint?.testResults.length ?? 0
  const passed = checkpoint?.testResults.filter((line) => line.includes(": pass")).length ?? 0
  const budget =
    contract.budgets.maxTotalTokens > 0
      ? `${Math.min(100, Math.round((contract.usage.totalTokens / contract.budgets.maxTotalTokens) * 100))}%`
      : "no token cap"
  const lines: string[] = []
  lines.push("∞ Persistent Mode")
  lines.push("")
  lines.push(`Objective: ${truncate(contract.objective.current, 160)}`)
  lines.push(`State: ${stateLabel(contract.state)}`)
  lines.push(`Elapsed: ${formatDuration(elapsed)}`)
  lines.push(`Iterations: ${contract.iteration}/${contract.budgets.maxIterations}`)
  lines.push(`Tokens: ${formatNumber(contract.usage.totalTokens)}`)
  lines.push(`Budget: ${budget}`)
  if (criteria.length > 0) lines.push(`Criteria: ${met}/${criteria.length} met`)
  if (checks > 0) lines.push(`Checks: ${passed}/${checks} passed`)
  if (contract.waits.length > 0) {
    lines.push("")
    lines.push("Waiting for:")
    for (const wait of contract.waits.slice(0, 4)) lines.push(`- ${truncate(describeCondition(wait), 140)}`)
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
  const parts = [
    `∞ ${stateLabel(contract.state ?? "UNKNOWN")}`,
    `iter ${contract.iteration ?? 0}`,
    `tok ${formatNumber(totalTokens)}`,
    `budget ${budget}`,
  ]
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
