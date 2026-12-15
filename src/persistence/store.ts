import type { StoragePort } from "../core/ports.js"
import type { Checkpoint, GoalContract, OperationRecord } from "../core/types.js"
import { KeyedMutex, PROCESS_MUTEX } from "../core/lock.js"
import { CURRENT_SCHEMA_VERSION, migrateContract } from "./migrations.js"

function storeKey(runID: string): string {
  return `store:${runID}`
}

const BACKUP_PREFIX = "backup:run:"
const LOG_PREFIX = "log:"

export function backupKey(runID: string): string {
  return `${BACKUP_PREFIX}${runID}`
}

/** Build a checkpoint snapshot from the durable contract without mutating it. */
export function createCheckpoint(contract: GoalContract, now: number): Checkpoint {
  const previous = contract.checkpoint
  const requiredOpen = contract.criteria.filter((criterion) => criterion.required && criterion.status !== "met")
  return {
    seq: contract.checkpointCount + 1,
    at: now,
    objectiveRevision: contract.objective.revision,
    phase: contract.state,
    objective: contract.objective.current,
    constraints: contract.constraints,
    completed: previous?.completed ?? contract.tasks.filter((task) => task.status === "completed").map((task) => task.title),
    outstanding: requiredOpen.map((criterion) => `${criterion.id}: ${criterion.text}`),
    decisions: previous?.decisions ?? contract.decisions.slice(-8).map((decision) => decision.text),
    modifiedFiles: previous?.modifiedFiles ?? [],
    testResults: previous?.testResults ?? [],
    knownFailures: previous?.knownFailures ?? [],
    blockers: previous?.blockers ?? contract.tasks.filter((task) => task.status === "blocked").map((task) => task.title),
    nextActions: previous?.nextActions ?? [],
    usage: contract.usage,
    iteration: contract.iteration,
  }
}

/** True when the raw run record exists but cannot be decoded as a contract. */
export async function hasCorruptRun(storage: StoragePort, runID: string): Promise<boolean> {
  const raw = await storage.get(`run:${runID}`)
  return raw !== undefined && raw !== null && migrateContract(raw) === undefined
}

/** Attempt to restore the last known-good backup for a corrupted run record. */
export async function recoverCorruptedState(storage: StoragePort, runID: string): Promise<GoalContract | undefined> {
  const raw = await storage.get(backupKey(runID))
  if (raw === undefined || raw === null) return undefined
  const recovered = migrateContract(raw)
  if (!recovered) return undefined
  await storage.set(`run:${runID}`, recovered as unknown as never)
  return recovered
}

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
  private readonly mutex: KeyedMutex

  constructor(private readonly storage: StoragePort, mutex: KeyedMutex = PROCESS_MUTEX) {
    this.mutex = mutex
  }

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

  static modeKey(sessionID: string): string {
    return `mode:${sessionID}`
  }

  /** Per-session `/persistent on|off` preference. Undefined means default (off until a run is started). */
  async mode(sessionID: string): Promise<"on" | "off" | undefined> {
    const value = await this.storage.get(RunStore.modeKey(sessionID))
    return value === "on" || value === "off" ? value : undefined
  }

  async setMode(sessionID: string, mode: "on" | "off"): Promise<void> {
    await this.storage.set(RunStore.modeKey(sessionID), mode as unknown as never)
  }

  async put(contract: GoalContract): Promise<void> {
    // Keep a last-known-good copy outside the primary record so a corrupted/torn write can be
    // recovered without losing the objective. This is a plain write: recovery only reads it when
    // the primary record fails validation.
    await this.storage.set(backupKey(contract.runID), contract as unknown as never)
    await this.storage.set(RunStore.runKey(contract.runID), contract as unknown as never)
    // Never let a stale write for an older terminal run clobber the index of a newer run in the
    // same session. New runs link explicitly after creation.
    const current = await this.storage.get(RunStore.sessionKey(contract.sessionID))
    if (current === undefined || current === contract.runID)
      await this.storage.set(RunStore.sessionKey(contract.sessionID), contract.runID as unknown as never)
  }

  /** Point a session index at a run. Used by `/persistent start` after creating a replacement run. */
  async linkSession(sessionID: string, runID: string): Promise<void> {
    await this.storage.set(RunStore.sessionKey(sessionID), runID as unknown as never)
  }

  async get(runID: string): Promise<GoalContract | undefined> {
    const raw = await this.storage.get(RunStore.runKey(runID))
    if (raw === undefined || raw === null) return undefined
    const contract = migrateContract(raw)
    if (contract) return contract
    // Corrupted primary record: recover from the last known-good backup and rewrite the primary.
    const backup = await this.storage.get(backupKey(runID))
    const recovered = backup === undefined || backup === null ? undefined : migrateContract(backup)
    if (!recovered) return undefined
    try {
      await this.storage.set(RunStore.runKey(runID), recovered as unknown as never)
    } catch {
      // Still return the recovered value; the next write can repair storage.
    }
    return recovered
  }

  async bySession(sessionID: string): Promise<GoalContract | undefined> {
    const runID = await this.storage.get(RunStore.sessionKey(sessionID))
    if (typeof runID === "string") {
      const contract = await this.get(runID)
      if (contract) return contract
    }
    // The session index is written after the run record. A crash in between leaves an orphaned run
    // rather than silently losing the objective; recover it on a miss.
    const runs = await this.list()
    return runs.find((contract) => contract.sessionID === sessionID)
  }

  async list(): Promise<GoalContract[]> {
    const entries = await this.scanAll("run:")
    const out: GoalContract[] = []
    for (const entry of entries) {
      let contract = migrateContract(entry.value)
      if (!contract) {
        const runID = entry.key.startsWith("run:") ? entry.key.slice(4) : undefined
        if (runID) {
          const backup = await this.storage.get(backupKey(runID))
          if (backup !== undefined && backup !== null) contract = migrateContract(backup)
        }
      }
      if (contract) out.push(contract)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async delete(runID: string): Promise<void> {
    const contract = await this.get(runID)
    await this.storage.remove(RunStore.runKey(runID))
    await this.storage.remove(backupKey(runID))
    if (contract) {
      const current = await this.storage.get(RunStore.sessionKey(contract.sessionID))
      if (current === contract.runID) await this.storage.remove(RunStore.sessionKey(contract.sessionID))
    }
    for (const entry of await this.scanAll(`op:${runID}:`)) await this.storage.remove(entry.key)
    for (const entry of await this.scanAll(`ckpt:${runID}:`)) await this.storage.remove(entry.key)
    for (const entry of await this.scanAll(`${LOG_PREFIX}${runID}:`)) await this.storage.remove(entry.key)
  }

  /**
   * Guarded write: only applies when the stored contract still matches `expected`.
   * Returns the stored contract, or `undefined` when another writer won, so the caller can
   * re-read and decide again instead of overwriting a newer state.
   *
   * The compare and the write are one critical section inside this process. That is the strongest
   * guarantee the plugin storage API offers; across processes the `updatedAt`/epoch compare still
   * detects the loser, and the shared state mutex in the controller prevents two local writers from
   * both passing the compare.
   */
  async replace(expected: GoalContract, next: GoalContract): Promise<GoalContract | undefined> {
    return this.mutex.run(storeKey(expected.runID), async () => {
      const current = await this.get(expected.runID)
      if (!current) return undefined
      if (current.updatedAt !== expected.updatedAt) return undefined
      if (current.state !== expected.state) return undefined
      if (current.objective.revision !== expected.objective.revision) return undefined
      if (current.lease.owner !== expected.lease.owner || current.lease.epoch !== expected.lease.epoch) return undefined
      if (current.controlEpoch !== expected.controlEpoch) return undefined
      const stored: GoalContract = {
        ...next,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: Math.max(next.updatedAt, current.updatedAt + 1),
      }
      // Preserve the previous good record as the recovery backup before overwriting.
      await this.storage.set(backupKey(expected.runID), current as unknown as never)
      await this.storage.set(RunStore.runKey(stored.runID), stored as unknown as never)
      const indexed = await this.storage.get(RunStore.sessionKey(stored.sessionID))
      if (indexed === undefined || indexed === stored.runID)
        await this.storage.set(RunStore.sessionKey(stored.sessionID), stored.runID as unknown as never)
      return stored
    })
  }

  /**
   * Mark an admission as delivered without changing `updatedAt`. This is advisory recovery metadata;
   * it must not invalidate a boundary write that is already in flight.
   */
  async markAdmissionDelivered(runID: string, inboxID: string): Promise<GoalContract | undefined> {
    return this.mutex.run(storeKey(runID), async () => {
      const current = await this.get(runID)
      if (!current?.admission || current.admission.inboxID !== inboxID) return undefined
      const stored: GoalContract = {
        ...current,
        admission: { ...current.admission, status: "delivered" },
      }
      await this.storage.set(RunStore.runKey(runID), stored as unknown as never)
      return stored
    })
  }

  /**
   * Lease-only write. It deliberately preserves `updatedAt`: a heartbeat must not invalidate a
   * boundary's in-flight guarded write, it only extends the owner's expiry.
   */
  async touchLease(runID: string, owner: string, epoch: number, expiresAt: number): Promise<GoalContract | undefined> {
    return this.mutex.run(storeKey(runID), async () => {
      const current = await this.get(runID)
      if (!current) return undefined
      if (current.lease.owner !== owner || current.lease.epoch !== epoch) return undefined
      const stored: GoalContract = { ...current, lease: { ...current.lease, expiresAt } }
      await this.storage.set(RunStore.runKey(runID), stored as unknown as never)
      return stored
    })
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

  async putLog(runID: string, seq: number, record: unknown): Promise<void> {
    await this.storage.set(`${LOG_PREFIX}${runID}:${String(seq).padStart(10, "0")}`, record as never)
  }

  async listLogs(runID: string, limit = 200): Promise<unknown[]> {
    const entries = await this.scanAll(`${LOG_PREFIX}${runID}:`)
    return entries
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((entry) => entry.value)
      .slice(-limit)
  }

  async pruneLogs(runID: string, keep: number): Promise<void> {
    const entries = await this.scanAll(`${LOG_PREFIX}${runID}:`)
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
