import type { GoalContract } from "../core/types.js"
import { CURRENT_SCHEMA_VERSION, EMPTY_PROGRESS } from "../core/types.js"
import { isRunState } from "../core/state-machine.js"
import { DEFAULT_BUDGETS, DEFAULT_VERIFICATION, EMPTY_USAGE } from "../core/goal-contract.js"

/**
 * Versioned persistence schema.
 *
 * `CURRENT_SCHEMA_VERSION` is bumped whenever the stored shape changes; `migrateContract` upgrades
 * older records in place. A record that cannot be understood is rejected (returns `undefined`)
 * rather than guessed at, so a corrupt entry can never drive a live run.
 */
export { CURRENT_SCHEMA_VERSION }

export interface Migration {
  readonly from: number
  readonly to: number
  readonly describe: string
  apply(raw: Record<string, unknown>): Record<string, unknown>
}

const MIGRATIONS: readonly Migration[] = [
  {
    from: 1,
    to: 2,
    describe: "add progress bookkeeping, denied-command cache and reviewer configuration",
    apply(raw) {
      const next = { ...raw }
      if (!next["progress"]) next["progress"] = EMPTY_PROGRESS
      if (!Array.isArray(next["deniedCommands"])) next["deniedCommands"] = []
      if (!next["reviewer"]) next["reviewer"] = { model: "inherit", retries: 2, readOnly: true }
      if (typeof next["checkpointCount"] !== "number") next["checkpointCount"] = 0
      if (typeof next["strategyAttempts"] !== "number") next["strategyAttempts"] = 0
      return next
    },
  },
  {
    from: 2,
    to: 3,
    describe: "add the control-epoch fence and admission tracking",
    apply(raw) {
      const next = { ...raw }
      if (typeof next["controlEpoch"] !== "number" || !Number.isFinite(next["controlEpoch"])) next["controlEpoch"] = 0
      return next
    },
  },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Structural validation. Returns `undefined` for anything that is not a usable contract. */
export function validateContract(raw: unknown): GoalContract | undefined {
  if (!isRecord(raw)) return undefined
  const requiredStrings = ["runID", "sessionID", "projectID", "directory", "workspaceCanonical"] as const
  for (const key of requiredStrings) if (typeof raw[key] !== "string" || raw[key] === "") return undefined
  if (typeof raw["schemaVersion"] !== "number") return undefined
  if (!isRunState(raw["state"])) return undefined
  const objective = raw["objective"]
  if (!isRecord(objective)) return undefined
  if (typeof objective["current"] !== "string" || typeof objective["original"] !== "string") return undefined
  if (typeof objective["revision"] !== "number") return undefined
  if (!Array.isArray(objective["revisions"])) return undefined
  const lease = raw["lease"]
  if (!isRecord(lease) || typeof lease["owner"] !== "string" || typeof lease["expiresAt"] !== "number") return undefined

  const contract = raw as unknown as GoalContract
  const { admission: rawAdmission, ...withoutAdmission } = contract
  const admission =
    isRecord(rawAdmission) &&
    typeof rawAdmission["opID"] === "string" &&
    typeof rawAdmission["objectiveRevision"] === "number" &&
    typeof rawAdmission["controlEpoch"] === "number"
      ? (rawAdmission as unknown as GoalContract["admission"])
      : undefined
  // Fill anything a migration may legitimately have left out, without inventing semantics.
  return {
    ...withoutAdmission,
    constraints: Array.isArray(contract.constraints) ? contract.constraints : [],
    criteria: Array.isArray(contract.criteria) ? contract.criteria : [],
    verification: { ...DEFAULT_VERIFICATION, ...(contract.verification ?? {}) },
    budgets: { ...DEFAULT_BUDGETS, ...(contract.budgets ?? {}) },
    usage: { ...EMPTY_USAGE, ...(contract.usage ?? {}) },
    waits: Array.isArray(contract.waits) ? contract.waits : [],
    approvals: Array.isArray(contract.approvals) ? contract.approvals : [],
    steering: Array.isArray(contract.steering) ? contract.steering : [],
    history: Array.isArray(contract.history) ? contract.history : [],
    progress: contract.progress ?? EMPTY_PROGRESS,
    deniedCommands: Array.isArray(contract.deniedCommands) ? contract.deniedCommands : [],
    controlEpoch: typeof contract.controlEpoch === "number" && Number.isFinite(contract.controlEpoch) ? contract.controlEpoch : 0,
    ...(admission ? { admission } : {}),
    reviewer: contract.reviewer ?? { model: "inherit", retries: 2, readOnly: true },
    checkpointCount: typeof contract.checkpointCount === "number" ? contract.checkpointCount : 0,
    iteration: typeof contract.iteration === "number" ? contract.iteration : 0,
    consecutiveFailures: typeof contract.consecutiveFailures === "number" ? contract.consecutiveFailures : 0,
    stalledIterations: typeof contract.stalledIterations === "number" ? contract.stalledIterations : 0,
    strategyAttempts: typeof contract.strategyAttempts === "number" ? contract.strategyAttempts : 0,
    autoResumeAfterRestart: contract.autoResumeAfterRestart === true,
  }
}

/** Upgrade a stored record to {@link CURRENT_SCHEMA_VERSION}. */
export function migrateContract(raw: unknown): GoalContract | undefined {
  if (!isRecord(raw)) return undefined
  let version = typeof raw["schemaVersion"] === "number" ? raw["schemaVersion"] : 0
  let current: Record<string, unknown> = { ...raw }
  if (version < 1) version = 1 // records written before versioning
  while (version < CURRENT_SCHEMA_VERSION) {
    const migration = MIGRATIONS.find((candidate) => candidate.from === version)
    if (!migration) return undefined
    current = migration.apply(current)
    version = migration.to
    current["schemaVersion"] = version
  }
  if (version > CURRENT_SCHEMA_VERSION)
    // A newer plugin wrote this record. Refuse to drive it rather than misinterpret it.
    return undefined
  return validateContract(current)
}

export function migrations(): readonly Migration[] {
  return MIGRATIONS
}
