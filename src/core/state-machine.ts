import type { HistoryEntry, RunState } from "./types.js"
import { RUN_STATES } from "./types.js"

/**
 * Explicit transition table. Every state change goes through {@link assertTransition}, so an
 * invalid move fails loudly instead of silently corrupting a durable contract.
 */
const TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  CREATED: ["PLANNING", "RUNNING", "RESTING", "PAUSED", "CANCELLED", "FAILED", "RECOVERING"],
  PLANNING: [
    "RUNNING",
    "VERIFYING",
    "RESTING",
    "WAITING_FOR_INPUT",
    "WAITING_FOR_APPROVAL",
    "PAUSED",
    "BLOCKED",
    "BUDGET_EXHAUSTED",
    "CANCELLED",
    "FAILED",
    "RECOVERING",
  ],
  RUNNING: [
    "VERIFYING",
    "RESTING",
    "WAITING_FOR_INPUT",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "COMPLETED",
    "BUDGET_EXHAUSTED",
    "FAILED",
    "CANCELLED",
    "RECOVERING",
  ],
  VERIFYING: [
    "RUNNING",
    "RESTING",
    "WAITING_FOR_INPUT",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "COMPLETED",
    "BUDGET_EXHAUSTED",
    "FAILED",
    "CANCELLED",
    "RECOVERING",
  ],
  RESTING: [
    "RUNNING",
    "VERIFYING",
    "WAITING_FOR_INPUT",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "BUDGET_EXHAUSTED",
    "FAILED",
    "CANCELLED",
    "RECOVERING",
  ],
  WAITING_FOR_INPUT: [
    "RUNNING",
    "VERIFYING",
    "RESTING",
    "PAUSED",
    "BLOCKED",
    "BUDGET_EXHAUSTED",
    "CANCELLED",
    "FAILED",
    "RECOVERING",
  ],
  WAITING_FOR_APPROVAL: [
    "RUNNING",
    "VERIFYING",
    "RESTING",
    "PAUSED",
    "BLOCKED",
    "BUDGET_EXHAUSTED",
    "CANCELLED",
    "FAILED",
    "RECOVERING",
  ],
  RETRYING: [
    "RUNNING",
    "VERIFYING",
    "RESTING",
    "PAUSED",
    "BLOCKED",
    "BUDGET_EXHAUSTED",
    "FAILED",
    "CANCELLED",
    "RECOVERING",
  ],
  PAUSED: ["PLANNING", "RUNNING", "RESTING", "BLOCKED", "BUDGET_EXHAUSTED", "CANCELLED", "RECOVERING"],
  RECOVERING: [
    "PLANNING",
    "RUNNING",
    "VERIFYING",
    "RESTING",
    "WAITING_FOR_INPUT",
    "WAITING_FOR_APPROVAL",
    "PAUSED",
    "BLOCKED",
    "BUDGET_EXHAUSTED",
    "FAILED",
    "CANCELLED",
  ],
  COMPLETED: ["PLANNING", "RUNNING", "CANCELLED"],
  BLOCKED: ["RUNNING", "PLANNING", "RESTING", "PAUSED", "BUDGET_EXHAUSTED", "CANCELLED", "RECOVERING"],
  BUDGET_EXHAUSTED: ["RUNNING", "PLANNING", "RESTING", "PAUSED", "CANCELLED"],
  FAILED: ["RECOVERING", "RETRYING", "RUNNING", "PAUSED", "CANCELLED"],
  CANCELLED: [],
}

export class InvalidTransitionError extends Error {
  readonly from: RunState
  readonly to: RunState
  constructor(from: RunState, to: RunState) {
    super(`invalid transition ${from} -> ${to}`)
    this.name = "InvalidTransitionError"
    this.from = from
    this.to = to
  }
}

export function isRunState(value: unknown): value is RunState {
  return typeof value === "string" && (RUN_STATES as readonly string[]).includes(value)
}

export function allowedTransitions(from: RunState): readonly RunState[] {
  return TRANSITIONS[from]
}

export function canTransition(from: RunState, to: RunState): boolean {
  if (from === to) return true
  return TRANSITIONS[from].includes(to)
}

export function assertTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to)
}

/** Terminal states accept no further automatic work. */
export function isTerminal(state: RunState): boolean {
  return state === "COMPLETED" || state === "CANCELLED"
}

/**
 * Apply a transition to a contract-shaped object, returning a new object.
 * Throws {@link InvalidTransitionError} for disallowed moves.
 */
export function applyTransition<T extends { state: RunState; history: readonly HistoryEntry[]; updatedAt: number }>(
  contract: T,
  to: RunState,
  message: string,
  now: number,
  data?: Record<string, unknown>,
): T {
  assertTransition(contract.state, to)
  const entry: HistoryEntry = {
    at: now,
    kind: "state",
    state: to,
    message,
    ...(data ? { data } : {}),
  }
  const history = [...contract.history, entry].slice(-HISTORY_LIMIT)
  return { ...contract, state: to, history, updatedAt: now }
}

/** Bounded execution history: the contract stays small and cheap to rewrite. */
export const HISTORY_LIMIT = 200
