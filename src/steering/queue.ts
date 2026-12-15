import type { GoalContract, SteeringNote } from "../core/types.js"
import { addSteering, pendingSteering } from "../core/goal-contract.js"
import { orderedPendingSteering } from "./feedback.js"

export interface QueuedInstruction {
  readonly id: string
  readonly text: string
  readonly priority: "normal" | "priority"
  readonly at: number
}

export function enqueueInstruction(
  contract: GoalContract,
  input: { readonly text: string; readonly priority?: "normal" | "priority"; readonly messageID?: string },
  now: number,
): GoalContract {
  const text = input.priority === "priority" ? `[PRIORITY] ${input.text.trim()}` : input.text.trim()
  const next = addSteering(contract, text, now, input.messageID)
  if (input.priority !== "priority") return next
  const lastIndex = next.steering.length - 1
  if (lastIndex < 0) return next
  return {
    ...next,
    steering: next.steering.map((note, index) => (index === lastIndex ? { ...note, priority: "priority" as const, queue: "steer" as const } : note)),
  }
}

export function nextQueuedInstructions(contract: GoalContract): readonly SteeringNote[] {
  return orderedPendingSteering(contract)
}

export function pendingInstructionCount(contract: GoalContract): number {
  return pendingSteering(contract).length
}

export function dropObsoleteInstructions(contract: GoalContract, ids: readonly string[]): GoalContract {
  if (ids.length === 0) return contract
  const set = new Set(ids)
  return {
    ...contract,
    steering: contract.steering.filter((note) => !set.has(note.id)),
  }
}
