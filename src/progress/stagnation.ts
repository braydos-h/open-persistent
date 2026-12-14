import type { CheckResult, ProgressRecord, ReviewerVerdict } from "../core/types.js"
import { EMPTY_PROGRESS } from "../core/types.js"

/**
 * Progress is measured from observable signals, never from the model's assertion that it made
 * progress. Legitimate research and debugging can make progress without touching files, so tool
 * outcomes, resolved errors and new findings count as progress too.
 */
export interface ToolOutcome {
  readonly tool: string
  readonly ok: boolean
  /** Stable signature of the call (tool + normalised input) used to detect repetition. */
  readonly signature: string
  readonly title?: string
  readonly error?: string
}

export interface RoundEvidence {
  readonly toolOutcomes: readonly ToolOutcome[]
  readonly checkResults: readonly CheckResult[]
  readonly changedFiles: readonly string[]
  readonly workspaceFingerprint: string
  /** Errors that were present last round and are gone now. */
  readonly resolvedErrors: readonly string[]
  /** Research findings recorded by the host (for example a new file that was read). */
  readonly newFindings: readonly string[]
  readonly verdict?: ReviewerVerdict
}

export interface StagnationReport {
  readonly stalled: boolean
  readonly reasons: readonly string[]
  /** How the controller should respond, in escalating order. */
  readonly strategy: "none" | "alternative" | "reassess" | "pause"
  readonly fingerprint: string
  readonly next: ProgressRecord
}

const KEEP = 8

function push(list: readonly string[], value: string): readonly string[] {
  const next = [...list, value]
  return next.slice(-KEEP)
}

function countOf(list: readonly string[], value: string): number {
  let count = 0
  for (const item of list) if (item === value) count++
  return count
}

function appendToolSignatures(list: readonly string[], tools: readonly ToolOutcome[]): readonly string[] {
  let out = list
  for (const tool of tools) out = push(out, `${tool.tool}:${tool.signature}`)
  return out
}

/** Cheap, stable hash. Not cryptographic: it only needs to detect repeats. */
export function hash(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
    h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0
  }
  return `${h1.toString(36)}${h2.toString(36)}`
}

export function normalise(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ")
}

export function fingerprintEvidence(evidence: RoundEvidence): string {
  const parts = [
    `ws:${evidence.workspaceFingerprint}`,
    `files:${[...evidence.changedFiles].sort().join(",")}`,
    `checks:${evidence.checkResults.map((check) => `${check.id}=${check.status}`).join(",")}`,
    `tools:${evidence.toolOutcomes.map((tool) => `${tool.tool}:${tool.ok ? "ok" : "fail"}:${tool.signature}`).join(",")}`,
    `resolved:${[...evidence.resolvedErrors].sort().join(",")}`,
    `findings:${[...evidence.newFindings].sort().join(",")}`,
  ]
  return hash(parts.join("|"))
}

function failureSignature(evidence: RoundEvidence): string | undefined {
  const failedChecks = evidence.checkResults.filter((check) => check.status === "fail" || check.status === "error")
  const failedTools = evidence.toolOutcomes.filter((tool) => !tool.ok)
  if (failedChecks.length === 0 && failedTools.length === 0) return undefined
  const parts = [
    ...failedChecks.map((check) => `check:${check.id}:${normalise(check.summary)}`),
    ...failedTools.map((tool) => `tool:${tool.tool}:${normalise(tool.error ?? "failed")}`),
  ]
  return hash(parts.join("|"))
}

function repeatedToolFailures(evidence: RoundEvidence, record: ProgressRecord): readonly string[] {
  const out: string[] = []
  for (const tool of evidence.toolOutcomes) {
    if (tool.ok) continue
    const signature = `${tool.tool}:${tool.signature}`
    if (countOf(record.recentToolSignatures, signature) >= 2) out.push(signature)
  }
  return out
}

export interface StagnationOptions {
  readonly maxStalledIterations: number
  readonly maxStrategyAttempts: number
}

/**
 * Detect stagnation and pick the next response.
 *
 * 1. bounded alternative strategy
 * 2. reassess the blocker
 * 3. pause or block when meaningful progress is no longer possible
 */
export function detectStagnation(
  record: ProgressRecord,
  evidence: RoundEvidence,
  strategyAttempts: number,
  options: StagnationOptions,
): StagnationReport {
  const fingerprint = fingerprintEvidence(evidence)
  const reasons: string[] = []

  const repeatedFingerprint = countOf(record.recentFingerprints, fingerprint) >= 1
  const noTools = evidence.toolOutcomes.length === 0
  const noChange = evidence.changedFiles.length === 0 && evidence.resolvedErrors.length === 0

  const failure = failureSignature(evidence)
  const repeatedFailure = failure !== undefined && countOf(record.recentFailureHashes, failure) >= 2
  const ineffectiveTools = repeatedToolFailures(evidence, record)

  const recommendation = evidence.verdict
    ? hash(`${normalise(evidence.verdict.reason)}|${normalise(evidence.verdict.nextActions.join(" "))}`)
    : undefined
  const repeatedRecommendation = recommendation !== undefined && countOf(record.recentRecommendations, recommendation) >= 2

  if (noTools) reasons.push("the model called no tools this round")
  if (repeatedFingerprint) reasons.push("this round produced the same observable evidence as a previous round")
  if (repeatedFailure) reasons.push("the same failure repeated for a third time")
  if (ineffectiveTools.length > 0) reasons.push(`repeated ineffective tool calls: ${ineffectiveTools.join(", ")}`)
  if (repeatedRecommendation) reasons.push("the reviewer repeated the same recommendation")
  if (noChange && !noTools && evidence.newFindings.length === 0)
    reasons.push("no workspace change, resolved error or new finding")

  const next: ProgressRecord = {
    lastFingerprint: fingerprint,
    recentFingerprints: push(record.recentFingerprints, fingerprint),
    recentFailureHashes: failure === undefined ? record.recentFailureHashes : push(record.recentFailureHashes, failure),
    recentRecommendations:
      recommendation === undefined ? record.recentRecommendations : push(record.recentRecommendations, recommendation),
    recentToolSignatures: appendToolSignatures(record.recentToolSignatures, evidence.toolOutcomes),
    noToolRounds: noTools ? record.noToolRounds + 1 : 0,
    noChangeRounds: noChange && evidence.newFindings.length === 0 ? record.noChangeRounds + 1 : 0,
  }

  const stalled = reasons.length > 0
  let strategy: StagnationReport["strategy"] = "none"
  if (stalled) {
    const exhausted =
      options.maxStalledIterations > 0 &&
      (next.noToolRounds >= options.maxStalledIterations || next.noChangeRounds >= options.maxStalledIterations)
    if (exhausted) strategy = "pause"
    else if (strategyAttempts < Math.max(1, options.maxStrategyAttempts)) strategy = "alternative"
    else if (strategyAttempts < Math.max(1, options.maxStrategyAttempts) + 1) strategy = "reassess"
    else strategy = "pause"
  }

  return { stalled, reasons, strategy, fingerprint, next }
}

export function initialProgress(): ProgressRecord {
  return EMPTY_PROGRESS
}
