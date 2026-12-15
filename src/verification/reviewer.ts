import type { CheckResult, GoalContract, ReviewerVerdict, VerdictDecision } from "../core/types.js"
import { VERDICT_DECISIONS } from "../core/types.js"
import type { HostPort } from "../core/ports.js"
import { boundText, redact, truncate } from "../core/goal-contract.js"
import { errorMessage } from "../core/errors.js"
import { reviewerPrompt, reviewerSystemPrompt } from "../context/prompts.js"
import type { RoundEvidence } from "../progress/stagnation.js"
import { classifyFailure } from "../resources/retries.js"

export interface ReviewerRequest {
  readonly contract: GoalContract
  readonly evidence: RoundEvidence
  readonly checks: readonly CheckResult[]
  readonly workspaceFingerprint: string
  readonly now: number
  /** Optional backoff sleep used before retrying transient provider errors. */
  readonly sleep?: (ms: number) => Promise<void>
}

export interface ReviewerOutcome {
  readonly verdict?: ReviewerVerdict
  readonly error?: string
  readonly attempts: number
  readonly usage: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cacheRead: number
    readonly cacheWrite: number
    /** `true` only when every attempt reported tokens and cost. */
    readonly known: boolean
    readonly tokensKnown: boolean
    readonly costUsd?: number
  }
}

/**
 * Extract the first balanced JSON object from a model reply.
 * Reviewers often wrap JSON in a fence or add a sentence around it; anything else is rejected.
 */
export function extractJson(text: string): string | undefined {
  const start = text.indexOf("{")
  if (start === -1) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === "{") depth++
    else if (char === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return undefined
}

function stringArray(value: unknown, max: number): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return undefined
    out.push(truncate(redact(item), 400))
    if (out.length >= max) break
  }
  return out
}

export interface ParsedVerdict {
  readonly decision: VerdictDecision
  readonly reason: string
  readonly evidence: readonly string[]
  readonly unresolved: readonly string[]
  readonly nextActions: readonly string[]
  readonly improvements?: readonly string[]
  readonly qualityScore?: number
  readonly assumptions?: readonly string[]
  readonly tasks?: readonly { readonly title: string; readonly priority?: number; readonly dependsOn?: readonly string[] }[]
}

/** Strict validation. A malformed or unsupported reply is rejected, never coerced. */
export function parseVerdict(text: string): ParsedVerdict | undefined {
  const json = extractJson(text)
  if (!json) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return undefined
  }
  if (typeof raw !== "object" || raw === null) return undefined
  const value = raw as Record<string, unknown>
  const decision = value["decision"]
  if (typeof decision !== "string" || !(VERDICT_DECISIONS as readonly string[]).includes(decision)) return undefined
  const reason = value["reason"]
  if (typeof reason !== "string" || reason.trim().length === 0) return undefined
  const evidenceRaw = value["evidence"]
  const unresolvedRaw = value["unresolved"]
  const nextRaw = value["next_actions"]
  const evidence = stringArray(evidenceRaw ?? [], 10)
  const unresolved = stringArray(unresolvedRaw ?? [], 10)
  const nextActions = stringArray(nextRaw ?? [], 10)
  // A field that is present but not an array of strings is malformed, not empty.
  if (evidence === undefined || unresolved === undefined || nextActions === undefined) return undefined
  // A COMPLETE verdict without any cited evidence is not actionable evidence.
  if (decision === "COMPLETE" && evidence.length === 0) return undefined
  const improvementsRaw = value["improvements"]
  const improvements = improvementsRaw === undefined ? undefined : stringArray(improvementsRaw, 8)
  if (improvementsRaw !== undefined && improvements === undefined) return undefined
  const assumptionsRaw = value["assumptions"]
  const assumptions = assumptionsRaw === undefined ? undefined : stringArray(assumptionsRaw, 8)
  if (assumptionsRaw !== undefined && assumptions === undefined) return undefined
  let qualityScore: number | undefined
  if (value["quality_score"] !== undefined) {
    const score = value["quality_score"]
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) return undefined
    qualityScore = score
  }
  let tasks: ParsedVerdict["tasks"]
  if (value["tasks"] !== undefined) {
    if (!Array.isArray(value["tasks"])) return undefined
    const parsedTasks: { title: string; priority?: number; dependsOn?: readonly string[] }[] = []
    for (const item of value["tasks"].slice(0, 10)) {
      if (typeof item !== "object" || item === null) return undefined
      const record = item as Record<string, unknown>
      const title = record["title"]
      if (typeof title !== "string" || title.trim() === "") return undefined
      const priority = record["priority"]
      if (priority !== undefined && (typeof priority !== "number" || !Number.isFinite(priority))) return undefined
      const dependsRaw = record["depends_on"] ?? record["dependsOn"]
      let dependsOn: readonly string[] | undefined
      if (dependsRaw !== undefined) {
        const parsedDeps = stringArray(dependsRaw, 10)
        if (!parsedDeps) return undefined
        dependsOn = parsedDeps
      }
      parsedTasks.push({
        title: truncate(redact(title), 200),
        ...(priority !== undefined ? { priority: Math.max(0, Math.min(100, Math.round(priority))) } : {}),
        ...(dependsOn ? { dependsOn } : {}),
      })
    }
    tasks = parsedTasks
  }
  return {
    decision: decision as VerdictDecision,
    reason: truncate(redact(reason), 600),
    evidence,
    unresolved,
    nextActions,
    ...(improvements && improvements.length > 0 ? { improvements } : {}),
    ...(qualityScore !== undefined ? { qualityScore } : {}),
    ...(assumptions && assumptions.length > 0 ? { assumptions } : {}),
    ...(tasks && tasks.length > 0 ? { tasks } : {}),
  }
}

/**
 * Ask a reviewer for a structured verdict, with bounded retries.
 * The objective revision and workspace fingerprint are stamped by the host, never by the model,
 * so a verdict can always be checked for staleness.
 */
export async function requestVerdict(host: HostPort, request: ReviewerRequest): Promise<ReviewerOutcome> {
  const { contract } = request
  const prompt = reviewerPrompt(contract, request.evidence, request.checks)
  const maxAttempts = Math.max(1, contract.reviewer.retries + 1)
  let input = 0
  let output = 0
  let reasoning = 0
  let cacheRead = 0
  let cacheWrite = 0
  let costUsd = 0
  let costKnown = true
  let tokensKnown = true
  let lastError = "no attempt was made"

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let text: string
    try {
      const result =
        contract.reviewer.model === "inherit"
          ? await host.generateInSession(contract.sessionID, prompt)
          : await host.generateStateless({
              model: contract.reviewer.model,
              system: reviewerSystemPrompt(),
              prompt: boundText(prompt, 40_000),
            })
      text = result.text
      if (result.tokens) {
        input += result.tokens.input
        output += result.tokens.output
        reasoning += result.tokens.reasoning
        cacheRead += result.tokens.cacheRead
        cacheWrite += result.tokens.cacheWrite
      } else {
        // The stateless generate API returns text only in this host version. The call still
        // happened, so the token count is unknown rather than zero.
        tokensKnown = false
      }
      if (result.costUsd === undefined) costKnown = false
      else costUsd += result.costUsd
    } catch (error) {
      lastError = errorMessage(error)
      tokensKnown = false
      costKnown = false
      if (attempt < maxAttempts && request.sleep) {
        const classification = classifyFailure(error)
        if (classification.kind === "transient") {
          const delay = Math.min(30_000, contract.budgets.retryBaseMs * 2 ** (attempt - 1))
          await request.sleep(classification.retryAfterMs ?? delay)
        }
      }
      continue
    }

    const parsed = parseVerdict(text)
    if (!parsed) {
      lastError = "the reviewer returned no valid verdict object"
      continue
    }

    const model =
      contract.reviewer.model === "inherit"
        ? "inherit"
        : `${contract.reviewer.model.providerID}/${contract.reviewer.model.modelID}`

    return {
      attempts: attempt,
      usage: {
        input,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        known: tokensKnown && costKnown,
        tokensKnown,
        ...(costKnown ? { costUsd } : {}),
      },
      verdict: {
        decision: parsed.decision,
        reason: parsed.reason,
        evidence: parsed.evidence,
        unresolved: parsed.unresolved,
        nextActions: parsed.nextActions,
        ...(parsed.improvements ? { improvements: parsed.improvements } : {}),
        ...(parsed.qualityScore !== undefined ? { qualityScore: parsed.qualityScore } : {}),
        ...(parsed.assumptions ? { assumptions: parsed.assumptions } : {}),
        ...(parsed.tasks ? { tasks: parsed.tasks } : {}),
        objectiveRevision: contract.objective.revision,
        workspaceFingerprint: request.workspaceFingerprint,
        reviewerModel: model,
        at: request.now,
      },
    }
  }

  return {
    attempts: maxAttempts,
    error: lastError,
    usage: {
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      known: tokensKnown && costKnown,
      tokensKnown,
      ...(costKnown ? { costUsd } : {}),
    },
  }
}
