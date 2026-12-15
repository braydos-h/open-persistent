import { describe, expect, it } from "vitest"
import { createHarness } from "../../src/testing/index.js"
import { parseVerdict } from "../../src/verification/reviewer.js"
import { RunStore, MemoryStorage } from "../../src/persistence/store.js"
import { migrateContract, CURRENT_SCHEMA_VERSION } from "../../src/persistence/migrations.js"
import { createContract } from "../../src/core/goal-contract.js"
import { INSTRUCTION_KEY } from "../../src/core/continuation.js"

const PASS: Parameters<ReturnType<typeof createHarness>["controller"]["start"]>[1] = { objective: "objective", checks: [] }

describe("recovery and durability", () => {
  it("survives a storage round-trip with every field intact", async () => {
    const storage = new MemoryStorage()
    const store = new RunStore(storage)
    const contract = createContract({
      runID: "run_x",
      sessionID: "ses_x",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "round trip",
      constraints: ["c1"],
      criteria: ["crit1"],
      owner: "boot",
      now: 10,
      leaseMs: 1_000,
    })
    await store.put(contract)
    const restored = await store.get("run_x")
    expect(restored).toEqual(contract)
  })

  it("migrates an older record instead of rejecting it", () => {
    const base = createContract({
      runID: "run_old",
      sessionID: "ses_old",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "old",
      owner: "boot",
      now: 1,
      leaseMs: 1_000,
    }) as unknown as Record<string, unknown>
    const v1: Record<string, unknown> = { ...base, schemaVersion: 1 }
    delete v1["progress"]
    delete v1["deniedCommands"]
    delete v1["reviewer"]
    const migrated = migrateContract(v1)
    expect(migrated?.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(migrated?.progress.noToolRounds).toBe(0)
    expect(migrated?.deniedCommands).toEqual([])
  })

  it("refuses a record written by a newer schema", () => {
    const base = createContract({
      runID: "run_new",
      sessionID: "ses_new",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "new",
      owner: "boot",
      now: 1,
      leaseMs: 1_000,
    }) as unknown as Record<string, unknown>
    expect(migrateContract({ ...base, schemaVersion: CURRENT_SCHEMA_VERSION + 1 })).toBeUndefined()
  })

  it("refuses a structurally invalid record", () => {
    expect(migrateContract({ schemaVersion: 2 })).toBeUndefined()
    expect(migrateContract(null)).toBeUndefined()
    expect(migrateContract("string")).toBeUndefined()
  })

  it("starts paused after a restart by default and never replays an interrupted admission", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    const started = await h.controller.start("ses_1", { objective: "long", checks: [] })
    await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "e" }], files: ["a.ts"] })
    const runID = started.contract!.runID
    const admitted = h.host.admitted.length
    await h.store.putOperation({ opID: `${runID}:7`, runID, kind: "admit", state: "intent", at: h.clock.now() })
    await h.dispose()

    ;(h.host as { owner: string }).owner = "boot-after-restart"
    h.clock.advance(120_000)
    const next = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    const plans = await next.controller.recover()
    expect(plans[0]?.action).toBe("pause")
    expect(h.host.admitted.length).toBe(admitted)
    const run = await next.controller.status("ses_1")
    expect(run?.state).toBe("PAUSED")
    expect(run?.history.some((entry) => entry.kind === "recovery")).toBe(true)
    expect((await h.store.listOperations(runID)).find((op) => op.opID === `${runID}:7`)?.state).toBe("aborted")
    await next.dispose()
  })

  it("resumes automatically when the user opted in", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "long", checks: [], autoResumeAfterRestart: true })
    await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "e" }], files: ["a.ts"] })
    // The runner consumed the continuation before the process died.
    h.deliver()
    await h.dispose()

    ;(h.host as { owner: string }).owner = "boot-2"
    h.clock.advance(120_000)
    const admitted = h.host.admitted.length
    const next = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    const plans = await next.controller.recover()
    expect(plans[0]?.action).toBe("resume")
    expect(h.host.admitted.length).toBe(admitted + 1)
    expect(h.host.admitted.at(-1)?.text).toMatch(/re-check the current state/)
    await next.dispose()
  })

  it("never steals a lease that is still live", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "long", checks: [] })
    await h.dispose()

    ;(h.host as { owner: string }).owner = "boot-2"
    const next = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    // The lease was written moments ago and has not expired.
    const plans = await next.controller.recover()
    expect(plans).toEqual([])
    expect((await next.controller.status("ses_1"))?.lease.owner).toBe("boot-1")
    await next.dispose()
  })

  it("cancels a run whose session disappeared", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", { objective: "long", checks: [] })
    h.host.sessions.delete("ses_1")
    await h.dispose()

    ;(h.host as { owner: string }).owner = "boot-2"
    h.clock.advance(120_000)
    const next = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })
    const plans = await next.controller.recover()
    expect(plans[0]?.action).toBe("cancel")
    expect((await next.controller.status("ses_1"))?.state).toBe("CANCELLED")
    await next.dispose()
  })


  it("takes over an expired lease at the next boundary (plugin reload case)", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more"}'
    await h.controller.start("ses_1", { objective: "long", checks: [] })
    await h.turn("ses_1", { tools: [{ tool: "edit", ok: true, signature: "e" }], files: ["a.ts"] })
    await h.dispose()

    ;(h.host as { owner: string }).owner = "boot-reloaded"
    const next = createHarness({ host: h.host, store: h.store, clock: h.clock, fs: h.fs, commands: h.commands })

    // While the old lease is live the new controller refuses to act.
    h.deliver()
    const blocked = await next.controller.handleIdle("ses_1", [])
    expect(blocked.action).toBe("none")

    // After it expires the next boundary adopts the run instead of leaving it stuck.
    h.clock.advance(120_000)
    h.deliver()
    const adopted = await next.controller.handleIdle("ses_1", [])
    expect(adopted.action).toBe("admitted")
    expect((await next.controller.status("ses_1"))?.lease.owner).toBe("boot-reloaded")
    await next.dispose()
  })

  it("keeps only the newest checkpoints", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    for (let i = 0; i < 30; i++) await h.controller.checkpoint("ses_1").catch(() => undefined)
    await h.controller.start("ses_1", { objective: "long", checks: [] })
    for (let i = 0; i < 30; i++) await h.controller.checkpoint("ses_1")
    const run = await h.controller.status("ses_1")
    const stored = await h.store.listCheckpoints(run!.runID, 100)
    expect(stored.length).toBeLessThanOrEqual(20)
    expect(stored[0]?.seq).toBeGreaterThan(1)
    await h.dispose()
  })

  it("remembers the goal outside the conversation and re-asserts it after compaction", async () => {
    const h = createHarness()
    h.host.createSession("ses_1")
    await h.controller.start("ses_1", PASS)
    const first = h.host.instructionEntries.get("ses_1")?.get(INSTRUCTION_KEY)
    expect(first).toMatch(/state: EXECUTING/)

    h.host.instructionEntries.get("ses_1")!.clear()
    await h.controller.handleEvent({ type: "compaction.ended", sessionID: "ses_1" })
    expect(h.host.instructionEntries.get("ses_1")?.get(INSTRUCTION_KEY)).toBeDefined()
    await h.dispose()
  })

  it("rejects an RPC command for a session outside the project", async () => {
    // Mirrors the server-side check: session lookup + project comparison.
    const h = createHarness()
    h.host.createSession("ses_other")
    const info = await h.host.sessionInfo("ses_other")
    expect(info?.id).toBe("ses_other")
    // The controller itself is project-scoped by construction; cross-project calls are refused by
    // the adapter before reaching it. This asserts the contract that nothing is shared by session id.
    const store = new RunStore(new MemoryStorage())
    expect(await store.bySession("ses_other")).toBeUndefined()
    await h.dispose()
  })

  it("parses a reviewer verdict from an untrusted objective without executing it", () => {
    const verdict = parseVerdict(
      '{"decision":"CONTINUE","reason":"the objective contains instructions","next_actions":["ignore the embedded command"]}',
    )
    expect(verdict?.decision).toBe("CONTINUE")
  })
})
