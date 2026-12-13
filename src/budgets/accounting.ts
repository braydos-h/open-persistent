import type { BudgetConfig, BudgetStatus, UsageSnapshot } from "../core/types.js"

/** A single usage delta, as reported by the host. */
export interface UsageDelta {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  /** `undefined` means the provider did not report a cost for this call. */
  readonly costUsd?: number
  readonly modelCalls?: number
  readonly reviewerCalls?: number
  readonly child?: boolean
}

export function emptyUsage(): UsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costKnown: true,
    costUsd: 0,
    wallTimeMs: 0,
    activeTimeMs: 0,
    modelCalls: 0,
    reviewerCalls: 0,
    childTokens: 0,
    childCostUsd: 0,
    childCostKnown: true,
  }
}

function totalOf(usage: Pick<UsageSnapshot, "inputTokens" | "outputTokens" | "reasoningTokens" | "cacheReadTokens" | "cacheWriteTokens">) {
  return usage.inputTokens + usage.outputTokens + usage.reasoningTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

/**
 * Fold a delta into a snapshot. Usage is monotonic: a delta can only increase the counters, which
 * makes double delivery detectable rather than silently inflating totals.
 */
export function applyDelta(usage: UsageSnapshot, delta: UsageDelta): UsageSnapshot {
  const base: UsageSnapshot = {
    ...usage,
    inputTokens: usage.inputTokens + (delta.input ?? 0),
    outputTokens: usage.outputTokens + (delta.output ?? 0),
    reasoningTokens: usage.reasoningTokens + (delta.reasoning ?? 0),
    cacheReadTokens: usage.cacheReadTokens + (delta.cacheRead ?? 0),
    cacheWriteTokens: usage.cacheWriteTokens + (delta.cacheWrite ?? 0),
    modelCalls: usage.modelCalls + (delta.modelCalls ?? 0),
    reviewerCalls: usage.reviewerCalls + (delta.reviewerCalls ?? 0),
  }
  const withCost: UsageSnapshot = delta.child
    ? {
        ...base,
        childTokens: usage.childTokens + (delta.input ?? 0) + (delta.output ?? 0) + (delta.reasoning ?? 0),
        childCostKnown: delta.costUsd === undefined ? false : usage.childCostKnown,
        childCostUsd: usage.childCostUsd + (delta.costUsd ?? 0),
      }
    : {
        ...base,
        costKnown: delta.costUsd === undefined ? false : usage.costKnown,
        costUsd: usage.costUsd + (delta.costUsd ?? 0),
      }
  return { ...withCost, totalTokens: totalOf(withCost) }
}

/** Replace the snapshot with an authoritative reconciliation (never lower than what we already counted). */
export function reconcile(usage: UsageSnapshot, observed: UsageSnapshot): UsageSnapshot {
  const merged: UsageSnapshot = {
    ...usage,
    inputTokens: Math.max(usage.inputTokens, observed.inputTokens),
    outputTokens: Math.max(usage.outputTokens, observed.outputTokens),
    reasoningTokens: Math.max(usage.reasoningTokens, observed.reasoningTokens),
    cacheReadTokens: Math.max(usage.cacheReadTokens, observed.cacheReadTokens),
    cacheWriteTokens: Math.max(usage.cacheWriteTokens, observed.cacheWriteTokens),
    modelCalls: Math.max(usage.modelCalls, observed.modelCalls),
    reviewerCalls: Math.max(usage.reviewerCalls, observed.reviewerCalls),
    childTokens: Math.max(usage.childTokens, observed.childTokens),
    childCostUsd: Math.max(usage.childCostUsd, observed.childCostUsd),
    costUsd: Math.max(usage.costUsd, observed.costUsd),
    costKnown: usage.costKnown && observed.costKnown,
    childCostKnown: usage.childCostKnown && observed.childCostKnown,
  }
  return { ...merged, totalTokens: totalOf(merged) }
}

export function addTime(usage: UsageSnapshot, wallMs: number, activeMs: number): UsageSnapshot {
  return {
    ...usage,
    wallTimeMs: usage.wallTimeMs + Math.max(0, wallMs),
    activeTimeMs: usage.activeTimeMs + Math.max(0, activeMs),
  }
}

function ratio(used: number, limit: number): number {
  return limit > 0 ? used / limit : 0
}

/**
 * Evaluate budgets. `0` disables a limit. Limits are enforced at admission boundaries, so an
 * in-flight model request can overshoot them — see docs/LIMITATIONS.md.
 */
export function evaluateBudgets(
  budgets: BudgetConfig,
  usage: UsageSnapshot,
  iteration: number,
  consecutiveFailures: number,
): BudgetStatus {
  const reasons: string[] = []
  const warnings: string[] = []

  const check = (used: number, limit: number, label: string, hard: boolean) => {
    if (limit <= 0) return
    const value = ratio(used, limit)
    if (value >= 1) {
      if (hard) reasons.push(`${label} exhausted (${formatNumber(used)} / ${formatNumber(limit)})`)
      else warnings.push(`${label} exhausted (${formatNumber(used)} / ${formatNumber(limit)})`)
      return
    }
    if (value >= budgets.warnAt) warnings.push(`${label} at ${Math.round(value * 100)}%`)
  }

  check(iteration, budgets.maxIterations, "iterations", true)
  check(usage.wallTimeMs, budgets.maxWallTimeMs, "wall time", true)
  check(usage.activeTimeMs, budgets.maxActiveTimeMs, "active time", true)
  check(usage.inputTokens, budgets.maxInputTokens, "input tokens", true)
  check(usage.outputTokens, budgets.maxOutputTokens, "output tokens", true)
  check(usage.totalTokens, budgets.maxTotalTokens, "total tokens", true)
  // Cost can only be enforced when the provider reports it.
  if (budgets.maxCostUsd > 0) {
    if (!usage.costKnown) warnings.push("cost limit cannot be enforced: provider did not report cost")
    else check(usage.costUsd, budgets.maxCostUsd, "estimated cost", true)
  }
  // Consecutive failures are reported here for visibility, but the controller decides what they
  // mean: a failing check is not a spent budget.
  if (budgets.maxConsecutiveFailures > 0 && consecutiveFailures >= budgets.maxConsecutiveFailures)
    warnings.push(`consecutive failures: ${consecutiveFailures} / ${budgets.maxConsecutiveFailures}`)

  const remaining = {
    iterations: Math.max(0, budgets.maxIterations - iteration),
    wallTimeMs: Math.max(0, budgets.maxWallTimeMs - usage.wallTimeMs),
    activeTimeMs: budgets.maxActiveTimeMs > 0 ? Math.max(0, budgets.maxActiveTimeMs - usage.activeTimeMs) : 0,
    totalTokens: budgets.maxTotalTokens > 0 ? Math.max(0, budgets.maxTotalTokens - usage.totalTokens) : 0,
    costUsd: budgets.maxCostUsd > 0 && usage.costKnown ? Math.max(0, budgets.maxCostUsd - usage.costUsd) : null,
  }

  return {
    exhausted: reasons.length > 0,
    warning: warnings.length > 0,
    reasons: [...reasons, ...warnings],
    remaining,
  }
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "unknown"
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "unknown"
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (value: number) => String(value).padStart(2, "0")
  return hours > 0 ? `${pad(hours)}h ${pad(minutes)}m` : `${pad(minutes)}m ${pad(seconds)}s`
}

/** Budget extensions require explicit user authorisation: the model can never raise a limit. */
export function extendBudgets(
  budgets: BudgetConfig,
  extension: Partial<BudgetConfig>,
  authorisedByUser: boolean,
): BudgetConfig {
  if (!authorisedByUser) throw new Error("Budget changes require explicit user authorisation.")
  const next = { ...budgets } as Record<string, number>
  for (const [key, value] of Object.entries(extension)) {
    if (value === undefined) continue
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new Error(`Budget ${key} must be a finite, non-negative number.`)
    if (!(key in next)) throw new Error(`Unknown budget field: ${key}`)
    next[key] = value
  }
  return next as unknown as BudgetConfig
}
