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
  readonly source?: "step" | "title" | "compaction" | "generate"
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
 *
 * Child deltas are included in the top-level counters *and* recorded in the child subtotal. The
 * top-level counters are therefore the total spend of the run (parent + children), while
 * `childTokens`/`childCostUsd` answer "how much of it came from subagents".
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
    costKnown: delta.costUsd === undefined ? false : usage.costKnown,
    costUsd: usage.costUsd + (delta.costUsd ?? 0),
  }
  if (!delta.child) return { ...base, totalTokens: totalOf(base) }
  const child: UsageSnapshot = {
    ...base,
    childTokens:
      usage.childTokens +
      (delta.input ?? 0) +
      (delta.output ?? 0) +
      (delta.reasoning ?? 0) +
      (delta.cacheRead ?? 0) +
      (delta.cacheWrite ?? 0),
    childCostKnown: delta.costUsd === undefined ? false : usage.childCostKnown,
    childCostUsd: usage.childCostUsd + (delta.costUsd ?? 0),
  }
  return { ...child, totalTokens: totalOf(child) }
}

/** Convert a host token report into a snapshot. */
export function usageOf(tokens: {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
}, costUsd?: number): UsageSnapshot {
  const base = emptyUsage()
  const withTokens = applyDelta(base, {
    ...(tokens.input === undefined ? {} : { input: tokens.input }),
    ...(tokens.output === undefined ? {} : { output: tokens.output }),
    ...(tokens.reasoning === undefined ? {} : { reasoning: tokens.reasoning }),
    ...(tokens.cacheRead === undefined ? {} : { cacheRead: tokens.cacheRead }),
    ...(tokens.cacheWrite === undefined ? {} : { cacheWrite: tokens.cacheWrite }),
  })
  return costUsd === undefined ? { ...withTokens, costKnown: false } : applyDelta(withTokens, { costUsd })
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

/**
 * Reconcile a child session's cumulative usage.
 *
 * A child may be visible twice (event deltas plus its cumulative session totals), so this only
 * raises the child subtotal and never adds it on top of the parent counters a second time. The
 * total-cost/token lower bound also includes child usage for hosts that report child spend only in
 * the child session.
 */
export function reconcileChild(usage: UsageSnapshot, observed: UsageSnapshot, parentObserved?: UsageSnapshot): UsageSnapshot {
  const childTokens = Math.max(usage.childTokens, observed.totalTokens)
  const childCostUsd = Math.max(usage.childCostUsd, observed.costUsd)
  const parentTokens = parentObserved?.totalTokens ?? Math.max(0, usage.totalTokens - usage.childTokens)
  const parentCost = parentObserved?.costUsd ?? Math.max(0, usage.costUsd - usage.childCostUsd)
  const merged: UsageSnapshot = {
    ...usage,
    childTokens,
    childCostUsd,
    // Keep the component sum and the child lower bound; never double count.
    totalTokens: Math.max(usage.totalTokens, totalOf(usage), parentTokens + childTokens),
    costUsd: Math.max(usage.costUsd, parentCost + childCostUsd),
    childCostKnown: usage.childCostKnown && observed.costKnown,
  }
  return merged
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
  // Cost can only be enforced when the provider reports it, for the parent and every child. A known
  // partial total that already exceeds the cap is still decisive even if another call is unknown.
  if (budgets.maxCostUsd > 0) {
    if (!usage.costKnown || !usage.childCostKnown) {
      if (usage.costUsd >= budgets.maxCostUsd)
        reasons.push(`estimated cost exhausted (${formatNumber(usage.costUsd)} / ${formatNumber(budgets.maxCostUsd)}; some calls did not report cost)`)
      else warnings.push("cost limit cannot be enforced in full: provider did not report cost for every call")
    } else check(usage.costUsd, budgets.maxCostUsd, "estimated cost", true)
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
    costUsd: budgets.maxCostUsd > 0 && usage.costKnown && usage.childCostKnown ? Math.max(0, budgets.maxCostUsd - usage.costUsd) : null,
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
    if (key === "maxIterations" && value <= 0) throw new Error("maxIterations must be greater than zero.")
    if (key === "warnAt" && (value <= 0 || value >= 1)) throw new Error("warnAt must be between 0 and 1 (exclusive).")
    next[key] = value
  }
  return next as unknown as BudgetConfig
}
