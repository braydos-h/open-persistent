import type { HistoryEntry, RunState } from "./types.js"
import { PARKED_STATES, RUN_STATES } from "./types.js"

/**
 * Explicit transition table. Every state change goes through {@link assertTransition}, so an
 * invalid move fails loudly instead of silently corrupting a durable contract.
 */
const TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  DISABLED: ["INITIALIZING", "PLANNING", "EXECUTING", "RESTING", "PAUSED", "RECOVERING", "FAILED", "CANCELLED"],
  INITIALIZING: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "FAILED",
    "CANCELLED",
  ],
  PLANNING: [
    "DISABLED",
    "EXECUTING",
    "VERIFYING",
    "REVIEWING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  EXECUTING: [
    "DISABLED",
    "PLANNING",
    "VERIFYING",
    "REVIEWING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  VERIFYING: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "REVIEWING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  REVIEWING: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  REFINING: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REVIEWING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  RESTING: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REFINING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "FAILED",
    "CANCELLED",
  ],
  RETRYING: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REVIEWING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  WAITING_FOR_USER: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  WAITING_FOR_APPROVAL: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "RETRYING",
    "PAUSED",
    "BLOCKED",
    "RECOVERING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  BLOCKED: [
    "DISABLED",
    "PLANNING",
    "EXECUTING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "PAUSED",
    "RECOVERING",
    "FAILED",
    "CANCELLED",
  ],
  PAUSED: [
    "DISABLED",
    "INITIALIZING",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REVIEWING",
    "REFINING",
    "RESTING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "RETRYING",
    "BLOCKED",
    "RECOVERING",
    "FAILED",
    "CANCELLED",
  ],
  RECOVERING: [
    "DISABLED",
    "INITIALIZING",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "REVIEWING",
    "REFINING",
    "RESTING",
    "RETRYING",
    "WAITING_FOR_USER",
    "WAITING_FOR_APPROVAL",
    "BLOCKED",
    "PAUSED",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  COMPLETED: ["PLANNING", "EXECUTING", "REFINING", "PAUSED", "DISABLED", "RECOVERING", "CANCELLED"],
  FAILED: ["DISABLED", "PLANNING", "EXECUTING", "RESTING", "RETRYING", "PAUSED", "RECOVERING", "CANCELLED"],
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

export function isParked(state: RunState): boolean {
  return PARKED_STATES.includes(state)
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
