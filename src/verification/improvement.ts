import type { ImprovementState, ReviewerVerdict } from "../core/types.js"

export interface ImprovementInput {
  readonly verdict: ReviewerVerdict
  readonly maxIterations: number
  readonly currentFingerprint?: string
}

export interface ImprovementDecision {
  readonly refine: boolean
  readonly reason: string
  readonly state: ImprovementState
  /** An improvement loop that scored worse than the best prior round should revert to that state. */
  readonly revertRecommended: boolean
  readonly improvements: readonly string[]
}

/**
 * Decide whether a completed, verified result should undergo another refinement iteration.
 * Diminishing returns (no score gain, repeated review fingerprint, or no proposed improvements)
 * stops the loop instead of spending tokens indefinitely.
 */
export function evaluateImprovement(previous: ImprovementState, input: ImprovementInput): ImprovementDecision {
  const improvements = [...(input.verdict.improvements ?? [])].map((item) => item.trim()).filter(Boolean).slice(0, 8)
  const score = input.verdict.qualityScore
  const scores = [...previous.scores]
  if (score !== undefined) scores.push(score)
  const boundedScores = scores.slice(-10)
  const bestScore = score === undefined ? previous.bestScore : Math.max(previous.bestScore ?? score, score)
  const revertRecommended = score !== undefined && previous.bestScore !== undefined && score + 0.01 < previous.bestScore

  const repeatedReview =
    input.currentFingerprint !== undefined &&
    previous.lastReviewFingerprint !== undefined &&
    input.currentFingerprint === previous.lastReviewFingerprint
  const stalledScores =
    boundedScores.length >= 3 &&
    score !== undefined &&
    boundedScores.slice(-3).every((value) => Math.abs(value - (previous.bestScore ?? value)) <= 0.01)

  let refine = improvements.length > 0
  let reason = refine ? `${improvements.length} improvement(s) proposed` : "no improvements proposed"
  if (previous.iteration >= Math.max(0, input.maxIterations)) {
    refine = false
    reason = `improvement iteration limit (${input.maxIterations}) reached`
  } else if (repeatedReview) {
    refine = false
    reason = "review fingerprint is unchanged; no new information to act on"
  } else if (revertRecommended) {
    refine = false
    reason = "latest refinement scored below the best prior result; reverting is safer than continuing"
  } else if (stalledScores) {
    refine = false
    reason = "quality score has plateaued (diminishing returns)"
  }

  const diminishingReturns = !refine && improvements.length > 0
  const next: ImprovementState = {
    iteration: refine ? previous.iteration + 1 : previous.iteration,
    ...(bestScore !== undefined ? { bestScore } : {}),
    scores: boundedScores,
    ...(input.currentFingerprint ? { lastReviewFingerprint: input.currentFingerprint } : {}),
    diminishingReturns: previous.diminishingReturns || diminishingReturns,
    lastImprovements: improvements,
  }
  return { refine, reason, state: next, revertRecommended, improvements }
}

/** When an improvement is abandoned, record it so future continuations do not repeat it. */
export function failedImprovementApproach(improvements: readonly string[], reason: string): { approach: string; reason: string } {
  return {
    approach: improvements.slice(0, 3).join("; ") || "further refinement",
    reason,
  }
}
