import type { FeedbackNote, GoalContract, SteeringNote } from "../core/types.js"
import { addSteering, pendingSteering, truncate } from "../core/goal-contract.js"
import { addFeedback, classifyFeedback, markFeedbackProcessed } from "../goals/manager.js"

export interface SteeringInput {
  readonly text: string
  readonly messageID?: string
  readonly priority?: "normal" | "priority"
  readonly queue?: "steer" | "queue"
}

/** A live user message: recorded as feedback and steering without replacing the objective. */
export function applyUserSteering(contract: GoalContract, input: SteeringInput, now: number): GoalContract {
  const text = input.text.trim()
  if (!text) return contract
  const kind = classifyFeedback(text)
  let next = addFeedback(contract, { text, source: "user", priority: input.priority ?? "normal", kind, ...(input.messageID ? { messageID: input.messageID } : {}) }, now)
  next = addSteering(next, input.priority === "priority" ? `[PRIORITY] ${text}` : text, now, input.messageID)
  if (input.priority === "priority" || input.queue === "queue") {
    const marked = next.steering.map((note) =>
      note.messageID === input.messageID && note.text.includes(truncate(text, 2_000))
        ? { ...note, priority: input.priority ?? "normal", queue: input.queue ?? "steer" }
        : note,
    )
    next = { ...next, steering: marked }
  }
  return next
}

/** Priority notes come first; within a priority preserve arrival order. */
export function orderedPendingSteering(contract: GoalContract): readonly SteeringNote[] {
  const pending = pendingSteering(contract)
  return [
    ...pending.filter((note) => note.priority === "priority"),
    ...pending.filter((note) => note.priority !== "priority"),
  ]
}

export function pendingFeedbackNotes(contract: GoalContract): readonly FeedbackNote[] {
  return contract.pendingFeedback.filter((note) => !note.processed)
}

export function markDeliveredFeedback(contract: GoalContract, ids: readonly string[], now: number): GoalContract {
  return markFeedbackProcessed(contract, ids, now)
}

export function isStatusRequest(contract: GoalContract): boolean {
  return pendingFeedbackNotes(contract).some((note) => note.kind === "status")
}

export function isCancellationRequest(contract: GoalContract): boolean {
  return pendingFeedbackNotes(contract).some((note) => note.kind === "cancellation")
}

/** Only explicit requests to stop the persistent run cancel it; ordinary messages never do. */
export function isExplicitCancellation(text: string): boolean {
  const trimmed = text.trim()
  return (
    /^(?:\/?persistent\s+)?(?:please\s+)?(?:cancel|stop|abort)\s+(?:the\s+)?(?:persistent\s+)?(?:run|goal|mode|execution|task)\s*[.!]?\s*$/i.test(trimmed) ||
    /^(?:cancel|stop|abort)\s+(?:everything|now|it all)\s*[.!]?\s*$/i.test(trimmed) ||
    /^(?:emergency\s+stop|stop\s+everything)\s*[.!]?\s*$/i.test(trimmed)
  )
}

export function extractConstraintInstruction(text: string): string | undefined {
  const trimmed = text.trim()
  const match = /^(?:(?:add|new)\s+)?constraint\s*:\s*(.+)$/is.exec(trimmed) ?? /^\[constraint\]\s*(.+)$/is.exec(trimmed)
  return match?.[1]?.trim() || undefined
}

export function extractPriorityInstruction(text: string): { text: string; priority: boolean } {
  const trimmed = text.trim()
  const match = /^(?:\[priority\]|priority\s*:)\s*(.+)$/is.exec(trimmed)
  if (match?.[1]) return { text: match[1].trim(), priority: true }
  if (trimmed.startsWith("!")) return { text: trimmed.slice(1).trim(), priority: true }
  return { text: trimmed, priority: false }
}

export function isQuestion(contract: GoalContract): boolean {
  return pendingFeedbackNotes(contract).some((note) => note.kind === "question")
}

export function renderFeedbackQueue(contract: GoalContract): string {
  const notes = pendingFeedbackNotes(contract)
  if (notes.length === 0) return "No pending feedback."
  return notes.map((note) => `${note.priority === "priority" ? "!" : "-"} [${note.kind}] ${note.text}`).join("\n")
}
