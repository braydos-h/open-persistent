import { describe, expect, it } from "vitest"
import { isSupportedVersion, parseVersion, MIN_VERSION } from "../../src/plugin/server.js"
import { mapEvent, tokenUsage } from "../../src/adapters/opencode/plugin-adapter.js"
import { interpret } from "../../src/scheduling/events.js"

describe("host compatibility", () => {
  it("parses versions", () => {
    expect(parseVersion("2.5.1")).toEqual({ major: 2, minor: 5, patch: 1 })
    expect(parseVersion("v2.4.5")).toBeUndefined()
    expect(parseVersion("nonsense")).toBeUndefined()
  })

  it("supports the releases the plugin targets", () => {
    expect(isSupportedVersion("2.4.5")).toBe(true)
    expect(isSupportedVersion("2.5.1")).toBe(true)
    expect(isSupportedVersion("3.0.0")).toBe(true)
  })

  it("refuses older or unknown releases instead of half-loading", () => {
    expect(isSupportedVersion("2.3.9")).toBe(false)
    expect(isSupportedVersion("1.19.6")).toBe(false)
    expect(isSupportedVersion("unknown")).toBe(false)
    expect(MIN_VERSION).toEqual({ major: 2, minor: 4 })
  })
})

describe("event mapping", () => {
  it("maps execution lifecycle events", () => {
    expect(mapEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })).toEqual({
      type: "execution.succeeded",
      sessionID: "s1",
    })
    expect(mapEvent({ type: "session.execution.failed", data: { sessionID: "s1", error: { message: "boom" } } })).toEqual({
      type: "execution.failed",
      sessionID: "s1",
      error: "boom",
    })
    expect(mapEvent({ type: "session.execution.interrupted", data: { sessionID: "s1", reason: "user" } })).toEqual({
      type: "execution.interrupted",
      sessionID: "s1",
      reason: "user",
    })
  })

  it("maps tool usage without inventing costs", () => {
    const event = mapEvent({
      type: "session.step.ended",
      data: {
        sessionID: "s1",
        tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 3 } },
        files: ["a.ts"],
      },
    })
    expect(event).toMatchObject({
      type: "step.ended",
      sessionID: "s1",
      usage: { input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 3 },
      files: ["a.ts"],
    })
    expect((event as { usage: { costUsd?: number } }).usage.costUsd).toBeUndefined()
  })

  it("maps permissions, inbox and mcp events", () => {
    expect(mapEvent({ type: "permission.asked", data: { sessionID: "s", id: "per_1", action: "shell", resources: ["rm -rf x"] } })).toMatchObject({
      type: "permission.asked",
      requestID: "per_1",
      action: "shell",
    })
    expect(mapEvent({ type: "session.inbox.enqueued", data: { sessionID: "s", inboxID: "i", item: { type: "user", payload: { text: "hi" } } } })).toMatchObject({
      type: "inbox.enqueued",
      kind: "user",
    })
    expect(mapEvent({ type: "experimental.mcp.event", data: { server: "ci", name: "check_failed", data: { id: 1 } } })).toMatchObject({
      type: "mcp.event",
      server: "ci",
      event: "check_failed",
    })
    expect(mapEvent({ type: "rpc.opencode.goal.changed", data: { sessionID: "s", goal: { status: "active" } } })).toEqual({
      type: "native.goal",
      sessionID: "s",
      status: "active",
    })
  })

  it("ignores unknown events rather than guessing", () => {
    expect(mapEvent({ type: "session.text.delta", data: {} })).toBeUndefined()
    expect(mapEvent({ type: "session.execution.succeeded", data: {} })).toBeUndefined()
  })

  it("treats a user inbox item as a wake signal but not an automatic one", () => {
    expect(interpret({ type: "inbox.enqueued", sessionID: "s", inboxID: "i", kind: "user" }).wake?.kind).toBe("user")
    expect(interpret({ type: "inbox.enqueued", sessionID: "s", inboxID: "i", kind: "synthetic" }).wake).toBeUndefined()
  })

  it("never counts a usage event as a reviewer call", () => {
    const effects = interpret({
      type: "usage",
      sessionID: "s",
      usage: { source: "generate", input: 10, output: 2 },
    })
    expect(effects.usage?.reviewerCalls).toBeUndefined()
  })

  it("parses token usage defensively", () => {
    expect(tokenUsage(undefined)).toBeUndefined()
    expect(tokenUsage({ input: 1, output: 2, cache: {} })).toEqual({ input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
  })
})
