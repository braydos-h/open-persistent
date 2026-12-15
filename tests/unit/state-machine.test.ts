import { describe, expect, it } from "vitest"
import { allowedTransitions, assertTransition, canTransition, InvalidTransitionError, isTerminal } from "../../src/core/state-machine.js"
import { RUN_STATES } from "../../src/core/types.js"

describe("state machine", () => {
  it("rejects a transition that is not in the table", () => {
    expect(canTransition("COMPLETED", "RESTING")).toBe(false)
    expect(() => assertTransition("CANCELLED", "EXECUTING")).toThrow(InvalidTransitionError)
  })

  it("treats a self-transition as a no-op", () => {
    expect(canTransition("EXECUTING", "EXECUTING")).toBe(true)
  })

  it("allows every state to reach CANCELLED except CANCELLED itself", () => {
    for (const state of RUN_STATES) {
      if (state === "CANCELLED") continue
      expect(allowedTransitions(state)).toContain("CANCELLED")
    }
  })

  it("keeps terminal states closed to automatic work", () => {
    expect(isTerminal("COMPLETED")).toBe(true)
    expect(isTerminal("CANCELLED")).toBe(true)
    expect(allowedTransitions("CANCELLED")).toEqual([])
    expect(allowedTransitions("COMPLETED")).not.toContain("EXECUTING" === "EXECUTING" ? "VERIFYING" : "VERIFYING")
  })

  it("allows a paused run to be resumed and a completed run to be re-opened by the user", () => {
    expect(canTransition("PAUSED", "EXECUTING")).toBe(true)
    expect(canTransition("COMPLETED", "PLANNING")).toBe(true)
    expect(canTransition("PAUSED", "EXECUTING")).toBe(true)
  })

  it("has no dangling references in the transition table", () => {
    for (const state of RUN_STATES) {
      for (const target of allowedTransitions(state)) expect(RUN_STATES).toContain(target)
    }
  })
})
