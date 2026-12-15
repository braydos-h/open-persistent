import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { BudgetConfig, ModelRef, VerificationConfig } from "./core/types.js"
import { DEFAULT_BUDGETS, DEFAULT_VERIFICATION } from "./core/goal-contract.js"

export type LogLevel = "debug" | "info" | "warn" | "error"

export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]

export interface PersistentConfig {
  readonly version: 1
  /** Persistent Mode is inert until explicitly activated. */
  readonly enabled: boolean
  readonly defaults: {
    readonly budgets: BudgetConfig
    readonly verification: VerificationConfig
    readonly reviewerModel: "inherit" | ModelRef
    readonly reasoningEffort?: string
    readonly autoResumeAfterRestart: boolean
    readonly model?: ModelRef
    readonly agent?: string
  }
  readonly rest: {
    readonly defaultIntervalMs: number
    readonly defaultPolls: number
    readonly maxRestMs: number
    readonly dedupWindowMs: number
    readonly defaultDebounceMs: number
    readonly maxBackoffMs: number
    readonly externalTimeoutMs: number
    readonly wakeRateLimit: number
    readonly wakeRateWindowMs: number
  }
  readonly logging: {
    readonly level: LogLevel
    readonly debug: boolean
    readonly file?: string
    readonly maxBytes: number
    readonly backups: number
    readonly persist: boolean
  }
  readonly subagents: {
    readonly enabled: boolean
    readonly worktrees: boolean
    readonly defaultRoles: boolean
  }
  readonly security: {
    readonly protectedPaths: readonly string[]
    readonly redactSecrets: boolean
    readonly auditTools: boolean
  }
  readonly notifications: {
    readonly enabled: boolean
  }
}

export const DEFAULT_CONFIG: PersistentConfig = {
  version: 1,
  enabled: false,
  defaults: {
    budgets: DEFAULT_BUDGETS,
    verification: DEFAULT_VERIFICATION,
    reviewerModel: "inherit",
    autoResumeAfterRestart: false,
  },
  rest: {
    defaultIntervalMs: 60_000,
    defaultPolls: 30,
    maxRestMs: 3_600_000,
    dedupWindowMs: 1_000,
    defaultDebounceMs: 500,
    maxBackoffMs: 300_000,
    externalTimeoutMs: 60_000,
    wakeRateLimit: 30,
    wakeRateWindowMs: 60_000,
  },
  logging: {
    level: "info",
    debug: false,
    maxBytes: 1_048_576,
    backups: 3,
    persist: true,
  },
  subagents: {
    enabled: true,
    worktrees: false,
    defaultRoles: true,
  },
  security: {
    protectedPaths: [
      ".opencode/persistent.json",
      ".opencode/plugins/opencode-persistent",
      "opencode.json",
      "opencode.jsonc",
      ".opencode/opencode.json",
      ".opencode/opencode.jsonc",
    ],
    redactSecrets: true,
    auditTools: true,
  },
  notifications: {
    enabled: true,
  },
}

export interface ConfigLoadResult {
  readonly config: PersistentConfig
  readonly sources: readonly string[]
  readonly warnings: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Deep merge plain objects; arrays and scalar values are replaced. Undefined values keep the base. */
export function mergeConfig<T>(base: T, override: unknown): T {
  if (override === undefined) return base
  if (!isRecord(base) || !isRecord(override)) return override as T
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue
    if (key === "id" || key === "version") continue
    out[key] = key in out ? mergeConfig(out[key], value) : value
  }
  return out as T
}

function numberValue(value: unknown, fallback: number, min = 0): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= min) return value
  return fallback
}

function boolValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    if (["1", "true", "yes", "on"].includes(value.trim().toLowerCase())) return true
    if (["0", "false", "no", "off"].includes(value.trim().toLowerCase())) return false
  }
  return fallback
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function modelRef(value: unknown): ModelRef | undefined {
  if (!isRecord(value)) return undefined
  const providerID = stringValue(value["providerID"])
  const modelID = stringValue(value["modelID"])
  if (!providerID || !modelID) return undefined
  const variant = stringValue(value["variant"])
  return variant ? { providerID, modelID, variant } : { providerID, modelID }
}

function normalise(raw: unknown, base: PersistentConfig, warnings: string[], source: string): Partial<PersistentConfig> {
  if (!isRecord(raw)) {
    warnings.push(`${source}: expected a JSON object; ignoring it`)
    return {}
  }
  const out: Record<string, unknown> = {}
  if (raw["enabled"] !== undefined) out["enabled"] = boolValue(raw["enabled"], base.enabled)

  if (isRecord(raw["defaults"])) {
    const defaults = raw["defaults"]
    const next: Record<string, unknown> = {}
    if (isRecord(defaults["budgets"])) {
      const budgets: Record<string, number> = {}
      for (const key of Object.keys(DEFAULT_BUDGETS)) {
        const value = defaults["budgets"][key]
        if (value === undefined) continue
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          warnings.push(`${source}: defaults.budgets.${key} must be a finite non-negative number; ignoring it`)
          continue
        }
        budgets[key] = value
      }
      next["budgets"] = budgets
    }
    if (isRecord(defaults["verification"])) next["verification"] = defaults["verification"]
    if (defaults["reviewerModel"] === "inherit") next["reviewerModel"] = "inherit"
    else {
      const reviewer = modelRef(defaults["reviewerModel"])
      if (reviewer) next["reviewerModel"] = reviewer
    }
    const effort = stringValue(defaults["reasoningEffort"])
    if (effort) next["reasoningEffort"] = effort
    if (defaults["autoResumeAfterRestart"] !== undefined)
      next["autoResumeAfterRestart"] = boolValue(defaults["autoResumeAfterRestart"], false)
    const model = modelRef(defaults["model"])
    if (model) next["model"] = model
    const agent = stringValue(defaults["agent"])
    if (agent) next["agent"] = agent
    out["defaults"] = next
  }

  for (const section of ["rest", "logging", "subagents", "security", "notifications"] as const) {
    if (isRecord(raw[section])) out[section] = raw[section]
  }
  return out as Partial<PersistentConfig>
}

function validate(config: PersistentConfig, warnings: string[]): PersistentConfig {
  const warningsList = warnings
  const level = (LOG_LEVELS as readonly string[]).includes(config.logging.level) ? config.logging.level : "info"
  if (level !== config.logging.level) warningsList.push(`logging.level ${String(config.logging.level)} is invalid; using info`)
  const budgets: BudgetConfig = {
    ...config.defaults.budgets,
    maxIterations: Math.max(1, numberValue(config.defaults.budgets.maxIterations, DEFAULT_BUDGETS.maxIterations, 1)),
    maxWallTimeMs: numberValue(config.defaults.budgets.maxWallTimeMs, DEFAULT_BUDGETS.maxWallTimeMs),
    maxTotalTokens: numberValue(config.defaults.budgets.maxTotalTokens, DEFAULT_BUDGETS.maxTotalTokens),
    maxCostUsd: numberValue(config.defaults.budgets.maxCostUsd, DEFAULT_BUDGETS.maxCostUsd),
    maxConsecutiveFailures: numberValue(config.defaults.budgets.maxConsecutiveFailures, DEFAULT_BUDGETS.maxConsecutiveFailures),
    maxStalledIterations: numberValue(config.defaults.budgets.maxStalledIterations, DEFAULT_BUDGETS.maxStalledIterations),
    maxReviewerRetries: numberValue(config.defaults.budgets.maxReviewerRetries, DEFAULT_BUDGETS.maxReviewerRetries),
    maxConcurrentSubagents: numberValue(config.defaults.budgets.maxConcurrentSubagents, DEFAULT_BUDGETS.maxConcurrentSubagents),
    maxSubagentDepth: numberValue(config.defaults.budgets.maxSubagentDepth, DEFAULT_BUDGETS.maxSubagentDepth),
    maxToolDurationMs: numberValue(config.defaults.budgets.maxToolDurationMs, DEFAULT_BUDGETS.maxToolDurationMs),
    maxRetries: numberValue(config.defaults.budgets.maxRetries, DEFAULT_BUDGETS.maxRetries),
    retryBaseMs: numberValue(config.defaults.budgets.retryBaseMs, DEFAULT_BUDGETS.retryBaseMs, 1),
    retryMaxMs: numberValue(config.defaults.budgets.retryMaxMs, DEFAULT_BUDGETS.retryMaxMs, 1),
    circuitFailureThreshold: Math.max(
      1,
      numberValue(config.defaults.budgets.circuitFailureThreshold, DEFAULT_BUDGETS.circuitFailureThreshold, 1),
    ),
    circuitCooldownMs: numberValue(config.defaults.budgets.circuitCooldownMs, DEFAULT_BUDGETS.circuitCooldownMs),
    wakeRateLimit: numberValue(config.defaults.budgets.wakeRateLimit, DEFAULT_BUDGETS.wakeRateLimit),
    wakeRateWindowMs: numberValue(config.defaults.budgets.wakeRateWindowMs, DEFAULT_BUDGETS.wakeRateWindowMs, 1),
    maxImprovementIterations: numberValue(
      config.defaults.budgets.maxImprovementIterations,
      DEFAULT_BUDGETS.maxImprovementIterations,
    ),
    warnAt:
      config.defaults.budgets.warnAt > 0 && config.defaults.budgets.warnAt < 1
        ? config.defaults.budgets.warnAt
        : DEFAULT_BUDGETS.warnAt,
  }
  const rawChecks = config.defaults.verification.checks
  let checks: VerificationConfig["checks"] = DEFAULT_VERIFICATION.checks
  if (rawChecks === "auto") checks = "auto"
  else if (Array.isArray(rawChecks)) {
    const parsed: import("./core/types.js").CheckSpec[] = []
    for (const [index, item] of rawChecks.entries()) {
      if (typeof item === "string" && item.trim()) {
        parsed.push({ id: `check${index + 1}`, kind: "command", target: item.trim(), required: true, timeoutMs: 600_000, inferred: true })
        continue
      }
      if (!isRecord(item)) {
        warningsList.push(`defaults.verification.checks[${index}] is invalid; ignoring it`)
        continue
      }
      const kind = item["kind"]
      const target = item["target"]
      if (
        (kind !== "command" && kind !== "file-exists" && kind !== "file-contains" && kind !== "diff") ||
        typeof target !== "string" ||
        target.trim() === ""
      ) {
        warningsList.push(`defaults.verification.checks[${index}] needs a valid kind and target; ignoring it`)
        continue
      }
      const contains = typeof item["contains"] === "string" ? item["contains"] : undefined
      parsed.push({
        id: typeof item["id"] === "string" && item["id"] ? item["id"] : `check${index + 1}`,
        kind,
        target,
        ...(contains !== undefined ? { contains } : {}),
        ...(typeof item["timeoutMs"] === "number" && item["timeoutMs"] > 0 ? { timeoutMs: item["timeoutMs"] } : {}),
        required: item["required"] !== false,
        ...(item["inferred"] === true ? { inferred: true } : {}),
      })
    }
    checks = parsed
  }
  const verification: VerificationConfig = {
    ...DEFAULT_VERIFICATION,
    ...config.defaults.verification,
    checks,
    timeoutMs: Math.max(1_000, numberValue(config.defaults.verification.timeoutMs, DEFAULT_VERIFICATION.timeoutMs, 1_000)),
  }
  return {
    ...config,
    version: 1,
    defaults: { ...config.defaults, budgets, verification },
    rest: {
      ...config.rest,
      defaultIntervalMs: Math.max(100, numberValue(config.rest.defaultIntervalMs, DEFAULT_CONFIG.rest.defaultIntervalMs, 100)),
      defaultPolls: Math.max(1, numberValue(config.rest.defaultPolls, DEFAULT_CONFIG.rest.defaultPolls, 1)),
      maxRestMs: Math.max(1_000, numberValue(config.rest.maxRestMs, DEFAULT_CONFIG.rest.maxRestMs, 1_000)),
      dedupWindowMs: numberValue(config.rest.dedupWindowMs, DEFAULT_CONFIG.rest.dedupWindowMs),
      defaultDebounceMs: numberValue(config.rest.defaultDebounceMs, DEFAULT_CONFIG.rest.defaultDebounceMs),
      maxBackoffMs: Math.max(1_000, numberValue(config.rest.maxBackoffMs, DEFAULT_CONFIG.rest.maxBackoffMs, 1_000)),
      externalTimeoutMs: Math.max(1_000, numberValue(config.rest.externalTimeoutMs, DEFAULT_CONFIG.rest.externalTimeoutMs, 1_000)),
      wakeRateLimit: Math.max(1, numberValue(config.rest.wakeRateLimit, DEFAULT_CONFIG.rest.wakeRateLimit, 1)),
      wakeRateWindowMs: Math.max(1_000, numberValue(config.rest.wakeRateWindowMs, DEFAULT_CONFIG.rest.wakeRateWindowMs, 1_000)),
    },
    logging: {
      ...config.logging,
      level,
      maxBytes: Math.max(4_096, numberValue(config.logging.maxBytes, DEFAULT_CONFIG.logging.maxBytes, 4_096)),
      backups: Math.max(0, Math.floor(numberValue(config.logging.backups, DEFAULT_CONFIG.logging.backups))),
    },
  }
}

function envOverrides(env: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const defaults: Record<string, unknown> = {}
  if (env["OPENCODE_PERSISTENT_ENABLED"] !== undefined) out["enabled"] = boolValue(env["OPENCODE_PERSISTENT_ENABLED"], false)
  if (env["OPENCODE_PERSISTENT_REASONING_EFFORT"]) defaults["reasoningEffort"] = env["OPENCODE_PERSISTENT_REASONING_EFFORT"]!.trim()
  if (env["OPENCODE_PERSISTENT_AUTO_RESUME"] !== undefined)
    defaults["autoResumeAfterRestart"] = boolValue(env["OPENCODE_PERSISTENT_AUTO_RESUME"], false)
  if (Object.keys(defaults).length > 0) out["defaults"] = defaults
  const logging: Record<string, unknown> = {}
  if (env["OPENCODE_PERSISTENT_LOG_LEVEL"]) logging["level"] = env["OPENCODE_PERSISTENT_LOG_LEVEL"]!.trim().toLowerCase()
  if (env["OPENCODE_PERSISTENT_DEBUG"] !== undefined) logging["debug"] = boolValue(env["OPENCODE_PERSISTENT_DEBUG"], false)
  if (env["OPENCODE_PERSISTENT_LOG_FILE"]) logging["file"] = env["OPENCODE_PERSISTENT_LOG_FILE"]
  if (env["OPENCODE_PERSISTENT_LOG_PERSIST"] !== undefined) logging["persist"] = boolValue(env["OPENCODE_PERSISTENT_LOG_PERSIST"], true)
  if (Object.keys(logging).length > 0) out["logging"] = logging
  const rest: Record<string, unknown> = {}
  if (env["OPENCODE_PERSISTENT_MAX_REST_MS"]) rest["maxRestMs"] = Number(env["OPENCODE_PERSISTENT_MAX_REST_MS"])
  if (env["OPENCODE_PERSISTENT_REST_INTERVAL_MS"])
    rest["defaultIntervalMs"] = Number(env["OPENCODE_PERSISTENT_REST_INTERVAL_MS"])
  if (Object.keys(rest).length > 0) out["rest"] = rest
  return out
}

export interface LoadConfigOptions {
  readonly directory: string
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly explicit?: unknown
  /** Injectable file reader; returning undefined means the file does not exist. */
  readonly readFile?: (path: string) => string | undefined
}

function defaultReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** Load global, project, environment and explicit plugin options in that precedence order. */
export function loadPersistentConfig(options: LoadConfigOptions): ConfigLoadResult {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const read = options.readFile ?? defaultReadFile
  const sources: string[] = []
  const warnings: string[] = []
  let config = DEFAULT_CONFIG
  const layers: { source: string; raw: unknown }[] = []
  const globalPath = join(home, ".config", "opencode", "persistent.json")
  const projectPath = join(options.directory, ".opencode", "persistent.json")
  for (const [source, path] of [
    ["global", globalPath],
    ["project", projectPath],
  ] as const) {
    const text = read(path)
    if (text === undefined) continue
    try {
      layers.push({ source: `${source} ${path}`, raw: JSON.parse(text) })
      sources.push(path)
    } catch (error) {
      warnings.push(`${source} config ${path} is not valid JSON (${error instanceof Error ? error.message : String(error)}); ignoring it`)
    }
  }
  layers.push({ source: "environment", raw: envOverrides(env) })
  if (options.explicit !== undefined) layers.push({ source: "plugin options", raw: options.explicit })
  for (const layer of layers) {
    config = mergeConfig(config, normalise(layer.raw, config, warnings, layer.source))
  }
  return { config: validate(config, warnings), sources, warnings }
}

export function loadConfig(options: LoadConfigOptions): PersistentConfig {
  return loadPersistentConfig(options).config
}

export function configForReport(config: PersistentConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    defaults: {
      budgets: { ...config.defaults.budgets },
      verification: { ...config.defaults.verification },
      reviewerModel: config.defaults.reviewerModel,
      reasoningEffort: config.defaults.reasoningEffort ?? null,
      autoResumeAfterRestart: config.defaults.autoResumeAfterRestart,
      model: config.defaults.model ?? null,
      agent: config.defaults.agent ?? null,
    },
    rest: { ...config.rest },
    logging: { ...config.logging },
    subagents: { ...config.subagents },
    security: { ...config.security, protectedPaths: [...config.security.protectedPaths] },
    notifications: { ...config.notifications },
  }
}
