import type { StoragePort } from "../core/ports.js"
import type { Checkpoint, GoalContract, OperationRecord } from "../core/types.js"
import { CURRENT_SCHEMA_VERSION, migrateContract } from "./migrations.js"

/**
 * Durable store for goal contracts, operations and checkpoints.
 *
 * Keys are namespaced by the host's per-plugin storage, so no other plugin can read or write them.
 * Every write of a contract goes through {@link RunStore.replace} when the caller has an expected
 * prior state: storage has no compare-and-set, so we re-read and compare before writing. That is
 * the same guard the native goal plugin uses, and it is what stops a user's `/persistent pause`
 * from being overwritten by a decision the controller made a moment earlier.
 */
export class RunStore {
  constructor(private readonly storage: StoragePort) {}

  static runKey(runID: string): string {
    return `run:${runID}`
  }

  static sessionKey(sessionID: string): string {
    return `session:${sessionID}`
  }

  static opKey(runID: string, opID: string): string {
    return `op:${runID}:${opID}`
  }

  static checkpointKey(runID: string, seq: number): string {
    return `ckpt:${runID}:${String(seq).padStart(8, "0")}`
  }

  async put(contract: GoalContract): Promise<void> {
    await this.storage.set(RunStore.runKey(contract.runID), contract as unknown as never)
    await this.storage.set(RunStore.sessionKey(contract.sessionID), contract.runID as unknown as never)
  }

  async get(runID: string): Promise<GoalContract | undefined> {
    const raw = await this.storage.get(RunStore.runKey(runID))
    if (raw === undefined || raw === null) return undefined
    return migrateContract(raw)
  }

  async bySession(sessionID: string): Promise<GoalContract | undefined> {
    const runID = await this.storage.get(RunStore.sessionKey(sessionID))
    if (typeof runID !== "string") return undefined
    return this.get(runID)
  }

  async list(): Promise<GoalContract[]> {
    const entries = await this.scanAll("run:")
    const out: GoalContract[] = []
    for (const entry of entries) {
      const contract = migrateContract(entry.value)
      if (contract) out.push(contract)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async delete(runID: string): Promise<void> {
    const contract = await this.get(runID)
    await this.storage.remove(RunStore.runKey(runID))
    if (contract) await this.storage.remove(RunStore.sessionKey(contract.sessionID))
    for (const entry of await this.scanAll(`op:${runID}:`)) await this.storage.remove(entry.key)
    for (const entry of await this.scanAll(`ckpt:${runID}:`)) await this.storage.remove(entry.key)
  }

  /**
   * Guarded write: only applies when the stored contract still matches `expected`.
   * Returns the stored contract, or `undefined` when another writer won, so the caller can
   * re-read and decide again instead of overwriting a newer state.
   */
  async replace(expected: GoalContract, next: GoalContract): Promise<GoalContract | undefined> {
    const current = await this.get(expected.runID)
    if (!current) return undefined
    if (current.updatedAt !== expected.updatedAt) return undefined
    if (current.state !== expected.state) return undefined
    if (current.objective.revision !== expected.objective.revision) return undefined
    if (current.lease.owner !== expected.lease.owner || current.lease.epoch !== expected.lease.epoch) return undefined
    const stored: GoalContract = {
      ...next,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: Math.max(next.updatedAt, current.updatedAt + 1),
    }
    await this.put(stored)
    return stored
  }

  async putOperation(op: OperationRecord): Promise<void> {
    await this.storage.set(RunStore.opKey(op.runID, op.opID), op as unknown as never)
  }

  async getOperation(runID: string, opID: string): Promise<OperationRecord | undefined> {
    const raw = await this.storage.get(RunStore.opKey(runID, opID))
    if (!raw || typeof raw !== "object") return undefined
    const value = raw as unknown as OperationRecord
    if (typeof value.opID !== "string" || typeof value.kind !== "string") return undefined
    return value
  }

  /** Every operation record for a run, oldest first. */
  async listOperations(runID: string): Promise<OperationRecord[]> {
    const entries = await this.scanAll(`op:${runID}:`)
    const out: OperationRecord[] = []
    for (const entry of entries) {
      const value = entry.value as OperationRecord
      if (value && typeof value.opID === "string" && typeof value.kind === "string" && typeof value.state === "string")
        out.push(value)
    }
    return out.sort((a, b) => a.at - b.at)
  }

  async putCheckpoint(runID: string, checkpoint: Checkpoint): Promise<void> {
    await this.storage.set(RunStore.checkpointKey(runID, checkpoint.seq), checkpoint as unknown as never)
  }

  async listCheckpoints(runID: string, limit = 20): Promise<Checkpoint[]> {
    const entries = await this.scanAll(`ckpt:${runID}:`)
    const out: Checkpoint[] = []
    for (const entry of entries) {
      const value = entry.value as unknown as Checkpoint
      if (value && typeof value.seq === "number" && typeof value.at === "number") out.push(value)
    }
    out.sort((a, b) => b.seq - a.seq)
    return out.slice(0, limit)
  }

  /** Drop checkpoint records older than `keep` so a long run cannot grow the database without bound. */
  async pruneCheckpoints(runID: string, keep: number): Promise<void> {
    const entries = await this.scanAll(`ckpt:${runID}:`)
    if (entries.length <= keep) return
    const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const entry of sorted.slice(0, sorted.length - keep)) await this.storage.remove(entry.key)
  }

  async pruneOperations(runID: string, keep: number): Promise<void> {
    const entries = await this.scanAll(`op:${runID}:`)
    if (entries.length <= keep) return
    const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const entry of sorted.slice(0, sorted.length - keep)) await this.storage.remove(entry.key)
  }

  private async scanAll(prefix: string): Promise<{ key: string; value: unknown }[]> {
    const out: { key: string; value: unknown }[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.storage.scan({ prefix, ...(after ? { after } : {}), limit: 200 })
      for (const entry of page.entries) out.push({ key: entry.key, value: entry.value })
      if (page.next === undefined) return out
      after = page.next
    }
  }
}

/** In-memory storage used by tests and by the fake host. */
export class MemoryStorage implements StoragePort {
  private readonly data = new Map<string, unknown>()

  async get(key: string): Promise<never | undefined> {
    const value = this.data.get(key)
    return value === undefined ? undefined : (structuredClone(value) as never)
  }

  async set(key: string, value: never): Promise<void> {
    this.data.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{ entries: readonly { key: string; value: never }[]; next?: string }> {
    const keys = [...this.data.keys()].filter((key) => key.startsWith(options.prefix)).sort()
    const start = options.after ? keys.findIndex((key) => key > options.after!) : 0
    const from = start < 0 ? keys.length : start
    const limit = options.limit ?? 100
    const slice = keys.slice(from, from + limit)
    const entries = slice.map((key) => ({ key, value: structuredClone(this.data.get(key)) as never }))
    const next = from + limit < keys.length ? slice[slice.length - 1] : undefined
    return next === undefined ? { entries } : { entries, next }
  }

  /** Test helper: raw keys currently stored. */
  keys(): string[] {
    return [...this.data.keys()].sort()
  }

  /** Test helper: simulate a process restart by dropping nothing (storage is durable). */
  snapshot(): Record<string, unknown> {
    return Object.fromEntries([...this.data.entries()].map(([key, value]) => [key, structuredClone(value)]))
  }

  restore(snapshot: Record<string, unknown>): void {
    this.data.clear()
    for (const [key, value] of Object.entries(snapshot)) this.data.set(key, structuredClone(value))
  }
}
