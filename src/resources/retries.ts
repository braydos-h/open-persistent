import type { BudgetConfig, CircuitState, RetryState } from "../core/types.js"

export type FailureKind = "transient" | "permanent" | "unknown"

export interface FailureClassification {
  readonly kind: FailureKind
  readonly reason: string
  /** Provider-supplied retry delay when one is present in the error text. */
  readonly retryAfterMs?: number
}

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\b(429|too many requests|rate[\s_-]?limit|quota exceeded|overloaded)\b/i,
  /\b(408|425|500|502|503|504|529)\b/,
  /\b(timeout|timed out|etimedout|econnreset|econnrefused|enotfound|socket hang up|network error|fetch failed|api connection error)\b/i,
  /\b(temporarily unavailable|service unavailable|try again|transient)\b/i,
]

const PERMANENT_PATTERNS: readonly RegExp[] = [
  /\b(400|401|403|404|405|422)\b/,
  /\b(invalid api key|authentication|unauthorized|forbidden|permission denied|invalid[_ -]?request|context length exceeded|model not found|billing hard limit)\b/i,
]

/** Classify a provider/tool error so only genuinely temporary failures are retried. */
export function classifyFailure(error: unknown): FailureClassification {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : JSON.stringify(error ?? "")
  const retryAfter = extractRetryAfter(text)
  if (PERMANENT_PATTERNS.some((pattern) => pattern.test(text))) {
    // A rate-limit message can contain "quota" which is also permanent-looking; transient wins
    // when the explicit retryable signal is present.
    if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(text))) {
      return { kind: "transient", reason: text.slice(0, 300), ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}) }
    }
    return { kind: "permanent", reason: text.slice(0, 300) }
  }
  if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "transient", reason: text.slice(0, 300), ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}) }
  }
  return { kind: "unknown", reason: text.slice(0, 300) }
}

function extractRetryAfter(text: string): number | undefined {
  const match = /retry[- ]after[:\s]+(\d+(?:\.\d+)?)\s*(ms|s|seconds?|m|minutes?)?/i.exec(text)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value)) return undefined
  const unit = (match[2] ?? "s").toLowerCase()
  return value * (unit === "ms" ? 1 : unit.startsWith("m") ? 60_000 : 1_000)
}

/** Exponential backoff with a hard cap. Attempt 0 uses the base delay. */
export function retryDelayMs(attempt: number, baseMs: number, maxMs: number, retryAfterMs?: number): number {
  const exponential = baseMs * 2 ** Math.max(0, attempt)
  const capped = Math.min(Math.max(0, maxMs), exponential)
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    return Math.min(Math.max(0, maxMs), Math.max(capped, retryAfterMs))
  }
  return Math.max(0, capped)
}

export interface RetryDecision {
  readonly retry: boolean
  readonly state: RetryState
  readonly circuit: CircuitState
  readonly delayMs?: number
  readonly reason: string
}

export function circuitIsOpen(circuit: CircuitState, now: number): boolean {
  return circuit.state === "open" && circuit.openUntil !== undefined && now < circuit.openUntil
}

export function circuitBlocks(circuit: CircuitState, now: number): boolean {
  return circuitIsOpen(circuit, now)
}

/**
 * Advance retry and circuit-breaker state after a failure. Transient failures retry with
 * exponential backoff while attempts remain and the circuit is closed; repeated failures open the
 * circuit for a cooldown. Permanent failures never retry.
 */
export function nextRetryDecision(input: {
  readonly retry: RetryState
  readonly circuit: CircuitState
  readonly budgets: BudgetConfig
  readonly failure: FailureClassification
  readonly now: number
  readonly consecutiveFailures: number
}): RetryDecision {
  const { budgets, failure, now } = input
  const attempts = input.retry.attempts + 1
  const consecutiveFailures = input.consecutiveFailures
  let circuit: CircuitState = { ...input.circuit }
  if (failure.kind === "transient") {
    const failures = circuit.failures + 1
    const threshold = Math.max(1, budgets.circuitFailureThreshold)
    if (failures >= threshold) {
      circuit = {
        state: "open",
        failures,
        openedAt: now,
        openUntil: now + Math.max(0, budgets.circuitCooldownMs),
      }
    } else {
      circuit = { ...circuit, failures, state: "closed" }
    }
  }
  const base: RetryState = {
    attempts,
    consecutiveFailures,
    totalRetries: input.retry.totalRetries + (failure.kind === "transient" ? 1 : 0),
    lastError: failure.reason,
    lastKind: failure.kind,
  }
  const withinConsecutive = budgets.maxConsecutiveFailures <= 0 || consecutiveFailures < budgets.maxConsecutiveFailures
  const withinRetries =
    (budgets.maxRetries <= 0 || attempts <= budgets.maxRetries) &&
    (budgets.maxConsecutiveFailures <= 0 || consecutiveFailures < budgets.maxConsecutiveFailures)
  if (failure.kind !== "transient") {
    return {
      retry: false,
      state: base,
      circuit,
      reason:
        failure.kind === "permanent"
          ? `permanent failure: ${failure.reason}`
          : `unknown failure: ${failure.reason}`,
    }
  }
  if (!withinConsecutive || !withinRetries) {
    return {
      retry: false,
      state: base,
      circuit,
      reason:
        consecutiveFailures >= budgets.maxConsecutiveFailures && budgets.maxConsecutiveFailures > 0
          ? `${consecutiveFailures} consecutive failures; last: ${failure.reason}`
          : `retry budget exhausted after ${budgets.maxRetries} attempt(s); last: ${failure.reason}`,
    }
  }
  if (circuit.state === "open") {
    // The failing call that opened the circuit is not retried immediately; a half-open probe is
    // eligible once the cooldown elapses.
    return {
      retry: false,
      state: base,
      circuit,
      reason: `circuit breaker open after ${circuit.failures} transient failure(s); retry after ${new Date((circuit.openUntil ?? now)).toISOString()}`,
    }
  }
  const delayMs = retryDelayMs(attempts - 1, budgets.retryBaseMs, budgets.retryMaxMs, failure.retryAfterMs)
  return {
    retry: true,
    state: { ...base, nextAt: now + delayMs },
    circuit,
    delayMs,
    reason: `transient failure; retry ${attempts}/${budgets.maxRetries} in ${delayMs}ms`,
  }
}

/** Move an open circuit into half-open once its cooldown has elapsed. */
export function refreshCircuit(circuit: CircuitState, now: number): CircuitState {
  if (circuit.state === "open" && circuit.openUntil !== undefined && now >= circuit.openUntil) {
    return { state: "half-open", failures: circuit.failures, openedAt: circuit.openedAt, openUntil: circuit.openUntil, lastProbeAt: now }
  }
  return circuit
}

export function circuitAfterSuccess(circuit: CircuitState): CircuitState {
  if (circuit.state === "closed" && circuit.failures === 0) return circuit
  return { state: "closed", failures: 0 }
}

export function retrySuccess(retry: RetryState): RetryState {
  if (retry.attempts === 0 && retry.consecutiveFailures === 0 && retry.lastError === undefined) return retry
  return { attempts: 0, consecutiveFailures: 0, totalRetries: retry.totalRetries }
}
