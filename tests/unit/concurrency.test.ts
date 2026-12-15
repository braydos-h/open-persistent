import { describe, expect, it } from "vitest"
import { createHarness } from "../../src/testing/index.js"
import { createContract } from "../../src/core/goal-contract.js"
import { MemoryStorage, RunStore } from "../../src/persistence/store.js"
import type { GoalContract } from "../../src/core/types.js"
import type { StorageEntry, StoragePort } from "../../src/core/ports.js"

/** A deterministic one-shot barrier. Tests never sleep on wall-clock time. */
class Gate {
  private open!: () => void
  private started!: () => void
  readonly opened = new Promise<void>((resolve) => {
    this.open = resolve
  })
  readonly startedPromise = new Promise<void>((resolve) => {
    this.started = resolve
  })

  start(): void {
    this.started()
  }

  release(): void {
    this.open()
  }

  async startedNow(): Promise<void> {
    await this.startedPromise
  }
}

/** Storage wrapper that holds the first write open while another writer is attempted. */
class GatedStorage implements StoragePort {
  reads = 0
  writes = 0
  armed = false
  readonly firstWrite = new Gate()

  constructor(private readonly delegate: MemoryStorage) {}

  async get(key: string): Promise<never | undefined> {
    this.reads++
    return this.delegate.get(key)
  }

  async set(key: string, value: never): Promise<void> {
    this.writes++
    if (this.armed && this.writes === 1) {
      this.firstWrite.start()
      await this.firstWrite.opened
    }
    await this.delegate.set(key, value)
  }

  async remove(key: string): Promise<void> {
    await this.delegate.remove(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{ entries: readonly StorageEntry[]; next?: string }> {
    return this.delegate.scan(options as never)
  }
}

async function microtasks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) await Promise.resolve()
}

function baseContract(): GoalContract {
  return createContract({
    runID: "run_atomic",
    sessionID: "ses_atomic",
    projectID: "p",
    directory: "/workspace",
    workspaceCanonical: "/workspace",
    objective: "be atomic",
    owner: "boot-1",
    now: 1_000,
    leaseMs: 60_000,
  })
}

describe("adversarial concurrency", () => {
  it("serialises the compare-and-write and never lets two guarded writes both succeed", async () => {
    const storage = new GatedStorage(new MemoryStorage())
    const store = new RunStore(storage)
    const initial = baseContract()
    await store.put(initial)
    storage.writes = 0
    storage.armed = true

    const loaded = await store.get(initial.runID)
    expect(loaded).toBeDefined()
    const first = store.replace(loaded!, { ...loaded!, state: "PAUSED", updatedAt: loaded!.updatedAt + 1 })
    await storage.firstWrite.startedNow()

    const second = store.replace(loaded!, { ...loaded!, state: "CANCELLED", updatedAt: loaded!.updatedAt + 2 })
    await microtasks()
    // The second writer must still be queued on the store critical section, not reading the same
    // stale snapshot while the first write is in flight.
    expect(storage.reads).toBe(3) // put() index check + first replace() read + store.get()
    storage.firstWrite.release()

    const results = await Promise.all([first, second])
    expect(results.filter(Boolean)).toHaveLength(1)
    const final = await store.get(initial.runID)
    expect(["PAUSED", "CANCELLED"]).toContain(final?.state)
  })

  it("keeps a guarded write valid after a lease-only heartbeat", async () => {
    const store = new RunStore(new MemoryStorage())
    const initial = baseContract()
    await store.put(initial)
    const loaded = await store.get(initial.runID)
    expect(loaded).toBeDefined()

    const touched = await store.touchLease(initial.runID, "boot-1", initial.lease.epoch, initial.lease.expiresAt + 30_000)
    expect(touched?.updatedAt).toBe(initial.updatedAt)

    // A boundary that loaded before the heartbeat must still be able to commit.
    const stored = await store.replace(loaded!, { ...loaded!, iteration: 1, updatedAt: loaded!.updatedAt })
    expect(stored?.iteration).toBe(1)
  })

  it("pause is not blocked by an in-flight reviewer, and the continuation is not admitted", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "long task", checks: [] })
    h.deliver()

    const reviewer = new Gate()
    let first = true
    h.host.beforeGenerate = async () => {
      if (!first) return
      first = false
      reviewer.start()
      await reviewer.opened
    }

    const before = h.host.admitted.length
    const turn = h.turn("ses_1", {
      tools: [{ tool: "edit", ok: true, signature: "edit:1" }],
      files: ["src/a.ts"],
    })
    await reviewer.startedNow()

    // The command must complete while the reviewer is still blocked.
    const paused = await h.controller.pause("ses_1", "pause during review")
    expect(paused.ok).toBe(true)
    expect((await h.controller.status("ses_1"))?.state).toBe("PAUSED")

    reviewer.release()
    const outcome = await turn
    expect(outcome.action).toBe("none")
    expect(h.host.admitted.length).toBe(before)
    await h.dispose()
  })

  it("cancel during a blocked host.admit retracts the queued continuation", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "long task", checks: [] })
    h.deliver()

    const admit = new Gate()
    let block = true
    h.host.beforeAdmit = async () => {
      if (!block) return
      block = false
      admit.start()
      await admit.opened
    }

    const turn = h.turn("ses_1", {
      tools: [{ tool: "edit", ok: true, signature: "edit:1" }],
      files: ["src/a.ts"],
    })
    await admit.startedNow()

    const cancelled = await h.controller.cancel("ses_1", "cancel during admit")
    expect(cancelled.ok).toBe(true)
    expect((await h.controller.status("ses_1"))?.state).toBe("CANCELLED")

    admit.release()
    const outcome = await turn
    expect(outcome.action).toBe("none")
    expect(h.host.cancelledAdmissions.length).toBeGreaterThan(0)
    expect((await h.controller.status("ses_1"))?.state).toBe("CANCELLED")
    await h.dispose()
  })

  it("an objective revision during a blocked admit wins over the stale continuation", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "first objective", checks: [] })
    h.deliver()

    const admit = new Gate()
    let block = true
    h.host.beforeAdmit = async () => {
      if (!block) return
      block = false
      admit.start()
      await admit.opened
    }

    const turn = h.turn("ses_1", {
      tools: [{ tool: "edit", ok: true, signature: "edit:1" }],
      files: ["src/a.ts"],
    })
    await admit.startedNow()

    const editedPromise = h.controller.edit("ses_1", "second objective")
    // Let the durable revision land while the old admission is still blocked in the host.
    await microtasks(24)
    expect((await h.controller.status("ses_1"))?.objective.revision).toBe(2)
    admit.release()
    const edited = await editedPromise
    expect(edited.ok).toBe(true)
    expect(edited.contract?.objective.revision).toBe(2)

    const outcome = await turn
    expect(outcome.action).toBe("none")
    expect(h.host.cancelledAdmissions.length).toBeGreaterThan(0)
    const final = await h.controller.status("ses_1")
    expect(final?.objective.revision).toBe(2)
    expect(final?.objective.current).toBe("second objective")
    await h.dispose()
  })

  it("concurrent start, pause, cancel and edit leave one consistent run", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'

    const [a, b] = await Promise.all([
      h.controller.start("ses_1", { objective: "A", checks: [] }),
      h.controller.start("ses_1", { objective: "B", checks: [] }),
    ])
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    const runs = (await h.storage.keys()).filter((key) => key.startsWith("run:"))
    expect(runs).toHaveLength(1)
    h.deliver()

    const [paused, cancelled] = await Promise.all([h.controller.pause("ses_1"), h.controller.cancel("ses_1")])
    expect([paused.ok, cancelled.ok].some(Boolean)).toBe(true)
    expect((await h.controller.status("ses_1"))?.state).toBe("CANCELLED")
    await h.dispose()
  })

  it("a deleted child session does not cancel the parent run", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.createSession("ses_child", "ses_1")
    await h.controller.start("ses_1", { objective: "work", checks: [] })
    h.deliver()
    await h.controller.handleEvent({ type: "session.deleted", sessionID: "ses_child" })
    expect((await h.controller.status("ses_1"))?.state).toBe("EXECUTING")
    await h.dispose()
  })

  it("a stale write for a terminal run cannot steal the session index from a newer run", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const first = await h.controller.start("ses_1", { objective: "first", checks: [] })
    await h.controller.cancel("ses_1")
    h.deliver()
    const second = await h.controller.start("ses_1", { objective: "second", checks: [] })
    expect(second.ok).toBe(true)
    expect(second.contract?.runID).not.toBe(first.contract?.runID)

    // Simulate a late writer for the old run (for example a delayed recovery apply).
    await h.store.put({ ...first.contract!, updatedAt: first.contract!.updatedAt + 10 })
    const status = await h.controller.status("ses_1")
    expect(status?.runID).toBe(second.contract?.runID)
    expect(status?.objective.current).toBe("second")
    await h.dispose()
  })

  it("a fenced admission is idempotent when the same operation id is retried", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    const first = await h.host.admit({
      sessionID: "ses_1",
      text: "one",
      metadata: { source: "test" },
      id: "op-1",
    })
    const second = await h.host.admit({
      sessionID: "ses_1",
      text: "one",
      metadata: { source: "test" },
      id: "op-1",
    })
    expect(second.inboxID).toBe(first.inboxID)
    expect(h.host.admitted).toHaveLength(1)
  })
})
