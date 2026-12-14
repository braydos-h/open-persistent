import { describe, expect, it, vi } from "vitest"
import { ManualClock } from "../../src/core/clock.js"
import { RestScheduler, nextWakeAt, type WakeEvent } from "../../src/scheduling/scheduler.js"
import { FakeCommandRunner, FakeFileSystem } from "../../src/testing/fake-host.js"
import { backoffMs, dedupKey, pollsExhausted, validateCondition } from "../../src/scheduling/conditions.js"
import type { WaitCondition } from "../../src/core/types.js"

function harness(overrides: Partial<ConstructorParameters<typeof RestScheduler>[0]> = {}) {
  const clock = new ManualClock()
  const fs = new FakeFileSystem()
  const commands = new FakeCommandRunner()
  const wakes: WakeEvent[] = []
  const scheduler = new RestScheduler({
    clock,
    fs,
    commands,
    directory: "/workspace",
    dedupWindowMs: 1_000,
    defaultDebounceMs: 100,
    maxBackoffMs: 10_000,
    maxRestMs: 60_000,
    externalTimeoutMs: 5_000,
    onWake: (event) => {
      wakes.push(event)
    },
    ...overrides,
  })
  return { clock, fs, commands, wakes, scheduler }
}

describe("rest scheduler", () => {
  it("fires a time condition once and disarms it", async () => {
    const h = harness()
    const condition: WaitCondition = { id: "t", kind: "time", at: h.clock.now() + 5_000, reason: "later" }
    h.scheduler.arm("run", [condition])
    expect(h.scheduler.armedCount("run")).toBe(1)
    h.clock.advance(4_999)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(0)
    h.clock.advance(1)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(1)
    expect(h.scheduler.armedCount("run")).toBe(0)
    // A second expiry for the same condition cannot re-fire.
    h.clock.advance(5_000)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(1)
  })

  it("debounces file events and deduplicates identical ones", async () => {
    const h = harness()
    h.scheduler.arm("run", [
      { id: "f", kind: "file", path: "build/out.json", recursive: false, debounceMs: 200, reason: "changed" },
    ])
    h.fs.emit("/workspace/build/out.json")
    h.fs.emit("/workspace/build/out.json")
    h.fs.emit("/workspace/build/out.json")
    h.clock.advance(199)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(0)
    h.clock.advance(1)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(1)
  })

  it("arms file conditions under a Windows-style run directory", async () => {
    const h = harness({ directory: "C:\\workspace" })
    h.scheduler.arm("run", [
      { id: "f", kind: "file", path: "WAKE.txt", recursive: false, debounceMs: 200, reason: "changed" },
    ])
    // Regression: backslash directories used to be rejected as escaping the run directory.
    expect(h.scheduler.armedCount("run")).toBe(1)
    h.fs.emit("C:/workspace/WAKE.txt")
    h.clock.advance(200)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(1)
    expect(h.wakes[0]?.kind).toBe("file")
  })

  it("drops duplicate wake keys inside the dedup window", async () => {
    const h = harness()
    const condition: WaitCondition = { id: "u", kind: "user", reason: "message" }
    h.scheduler.arm("run", [condition])
    await h.scheduler.notify("run", { kind: "user", detail: "same" })
    await h.scheduler.notify("run", { kind: "user", detail: "same" })
    expect(h.wakes).toHaveLength(1)
  })

  it("advances interval polls and stops at the cap", async () => {
    const h = harness({ maxRestMs: 600_000 })
    const condition: WaitCondition = {
      id: "i",
      kind: "interval",
      everyMs: 1_000,
      nextAt: h.clock.now() + 1_000,
      maxPolls: 2,
      polls: 0,
      reason: "poll",
    }
    h.scheduler.arm("run", [condition])
    h.clock.advance(1_000)
    await Promise.resolve()
    // A single wake is correct: the run leaves RESTING, so the poller is disarmed rather than
    // polling again while the agent works.
    expect(h.wakes).toHaveLength(1)
    expect(h.wakes[0]?.detail).toBe("poll 1/2")
    expect(h.scheduler.armedCount("run")).toBe(0)
    h.clock.advance(10_000)
    await Promise.resolve()
    expect(h.wakes).toHaveLength(1)
  })

  it("polls an external command and wakes only when its output changes", async () => {
    const h = harness()
    let output = "pending"
    h.commands.on("status", () => ({ exitCode: 0, stdout: output, stderr: "", timedOut: false, durationMs: 1 }))
    h.scheduler.arm("run", [
      {
        id: "e",
        kind: "external",
        command: "status",
        intervalMs: 1_000,
        nextAt: h.clock.now() + 1_000,
        maxPolls: 5,
        polls: 0,
        reason: "status changed",
      },
    ])
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(h.commands.calls).toHaveLength(1))
    // First poll only records the baseline.
    expect(h.wakes).toHaveLength(0)
    output = "green"
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(h.wakes).toHaveLength(1))
    expect(h.wakes[0]?.kind).toBe("external")
  })

  it("emits a rest-expired wake after the maximum rest duration", async () => {
    const h = harness({ maxRestMs: 10_000 })
    h.scheduler.arm("run", [{ id: "u", kind: "user", reason: "message" }])
    h.clock.advance(10_000)
    await Promise.resolve()
    expect(h.wakes.at(-1)?.kind).toBe("rest-expired")
  })

  it("disarms everything for a run and for all runs", () => {
    const h = harness()
    h.scheduler.arm("a", [{ id: "u", kind: "user", reason: "x" }])
    h.scheduler.arm("b", [{ id: "u", kind: "user", reason: "x" }])
    h.scheduler.disarm("a")
    expect(h.scheduler.armedCount("a")).toBe(0)
    expect(h.scheduler.armedCount("b")).toBe(1)
    h.scheduler.disarmAll()
    expect(h.scheduler.armedCount("b")).toBe(0)
  })

  it("ignores invalid conditions and missing watchers without throwing", () => {
    const h = harness()
    const errors: unknown[] = []
    const scheduler = new RestScheduler({
      clock: h.clock,
      fs: h.fs,
      commands: h.commands,
      directory: "/workspace",
      dedupWindowMs: 1_000,
      defaultDebounceMs: 100,
      maxBackoffMs: 1_000,
      maxRestMs: 10_000,
      externalTimeoutMs: 1_000,
      onWake: () => {},
      onError: (error) => errors.push(error),
    })
    scheduler.arm("run", [{ id: "", kind: "user", reason: "" } as WaitCondition])
    expect(errors.length).toBe(1)
    expect(scheduler.armedCount("run")).toBe(0)
  })

  it("does not run an external poller whose permission gate denies", async () => {
    const h = harness({
      authorize: async () => {
        throw new Error("permission denied")
      },
    })
    const errors: unknown[] = []
    const scheduler = new RestScheduler({
      clock: h.clock,
      fs: h.fs,
      commands: h.commands,
      directory: "/workspace",
      dedupWindowMs: 1_000,
      defaultDebounceMs: 100,
      maxBackoffMs: 10_000,
      maxRestMs: 60_000,
      externalTimeoutMs: 5_000,
      authorize: async () => {
        throw new Error("permission denied")
      },
      onWake: () => {},
      onError: (error) => errors.push(error),
    })
    scheduler.arm("run", [
      {
        id: "e",
        kind: "external",
        command: "status",
        intervalMs: 1_000,
        nextAt: h.clock.now() + 1_000,
        maxPolls: 5,
        polls: 0,
        reason: "status changed",
      },
    ])
    h.clock.advance(1_000)
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(h.commands.calls).toHaveLength(0)
  })

  it("computes the next wake and validates conditions", () => {
    const now = 1_000
    expect(
      nextWakeAt([
        { id: "a", kind: "time", at: now + 5_000, reason: "a" },
        { id: "b", kind: "time", at: now + 2_000, reason: "b" },
        { id: "c", kind: "user", reason: "c" },
      ]),
    ).toBe(now + 2_000)
    expect(validateCondition({ id: "f", kind: "file", path: "../x", recursive: false, debounceMs: 0, reason: "x" })).toMatch(/traverse/)
    expect(validateCondition({ id: "i", kind: "interval", everyMs: 0, nextAt: 0, maxPolls: 1, polls: 0, reason: "x" })).toMatch(/positive/)
    expect(validateCondition({ id: "t", kind: "time", at: Number.NaN, reason: "x" })).toMatch(/finite/)
  })

  it("backs off exponentially and caps", () => {
    expect(backoffMs(1_000, 0, 60_000)).toBe(1_000)
    expect(backoffMs(1_000, 3, 60_000)).toBe(8_000)
    expect(backoffMs(1_000, 30, 60_000)).toBe(60_000)
    expect(pollsExhausted({ id: "e", kind: "external", command: "x", intervalMs: 1, nextAt: 0, maxPolls: 1, polls: 1, reason: "x" })).toBe(true)
  })

  it("keys deduplication by condition and detail", () => {
    const condition: WaitCondition = { id: "f", kind: "file", path: "a", recursive: false, debounceMs: 0, reason: "x" }
    expect(dedupKey(condition, "a")).toBe("file:f:a")
    expect(dedupKey(condition, "b")).not.toBe(dedupKey(condition, "a"))
  })
})
