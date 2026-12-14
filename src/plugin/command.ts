import type { CheckSpec, StartOptions, WaitCondition } from "../core/types.js"

/** Parsed `/persistent` invocation. */
export type ParsedCommand =
  | { readonly kind: "help" }
  | { readonly kind: "status" }
  | { readonly kind: "pause" }
  | { readonly kind: "resume" }
  | { readonly kind: "cancel" }
  | { readonly kind: "history"; readonly limit: number }
  | { readonly kind: "checkpoint" }
  | { readonly kind: "edit"; readonly text: string }
  | { readonly kind: "steer"; readonly text: string }
  | { readonly kind: "budget"; readonly values: Record<string, number> }
  | { readonly kind: "start"; readonly options: StartOptions }

export const HELP = `Persistent Mode — durable, verified, event-driven autonomous execution.

Usage:
  /persistent <objective>            start a persistent run
  /persistent status                 show the current run
  /persistent pause | resume | cancel
  /persistent edit <objective>       replace the objective (new revision)
  /persistent steer <instruction>    add an instruction without changing the objective
  /persistent budget <key>=<value>   change a budget (requires your authorisation)
  /persistent history [limit]        show checkpoints
  /persistent checkpoint             write a checkpoint now
  /persistent help

Start options:
  --takeover                 pause a native /goal on this session first
  --constraint <text>        a user constraint (repeatable, authoritative)
  --criterion <text>         a required completion criterion (repeatable)
  --check <command>          a deterministic verification command (repeatable)
  --no-checks                disable deterministic checks
  --reviewer <provider/model>  use a dedicated reviewer model
  --max-iterations <n>       iteration budget
  --max-tokens <n>           total token budget
  --max-wall <duration>      wall-clock budget, e.g. 2h
  --auto-resume              resume automatically after a server restart
  --rest <kind:value>        start resting instead of working (no model call until a wake)
                             time:10m | interval:5m | file:build/status.json | user |
                             external:"gh run list"@5m | mcp:server/event

Budget keys: maxIterations, maxWallTimeMs, maxActiveTimeMs, maxInputTokens, maxOutputTokens,
maxTotalTokens, maxCostUsd, maxConsecutiveFailures, maxStalledIterations, maxReviewerRetries,
maxConcurrentSubagents.`

const DURATION = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i

export function parseDuration(text: string): number | undefined {
  const match = DURATION.exec(text.trim())
  if (!match) {
    const asDate = Date.parse(text)
    return Number.isNaN(asDate) ? undefined : asDate
  }
  const value = Number(match[1])
  const unit = (match[2] ?? "s").toLowerCase()
  const factor = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
  return value * factor
}

const BUDGET_KEYS = new Set([
  "maxIterations",
  "maxWallTimeMs",
  "maxActiveTimeMs",
  "maxInputTokens",
  "maxOutputTokens",
  "maxTotalTokens",
  "maxCostUsd",
  "maxConsecutiveFailures",
  "maxStalledIterations",
  "maxReviewerRetries",
  "maxConcurrentSubagents",
])

/** Split on whitespace while keeping quoted runs together. */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: string | undefined
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) tokens.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

function parseRest(spec: string, now: number, index: number): WaitCondition | undefined {
  const [rawKind = "", ...rest] = spec.split(":")
  const value = rest.join(":")
  const id = `rest${index}`
  switch (rawKind.trim().toLowerCase()) {
    case "time": {
      const parsed = parseDuration(value)
      if (parsed === undefined) return undefined
      // A duration ("10m") is relative; a parseable date or epoch is absolute. Reject the past.
      const at = parsed < now ? now + parsed : parsed
      if (!Number.isFinite(at) || at <= now) return undefined
      return { id, kind: "time", at, reason: `scheduled for ${new Date(at).toISOString()}` }
    }
    case "interval": {
      const everyMs = parseDuration(value)
      if (everyMs === undefined || everyMs <= 0) return undefined
      return { id, kind: "interval", everyMs, nextAt: now + everyMs, maxPolls: 60, polls: 0, reason: `re-check every ${value}` }
    }
    case "file": {
      if (!value || value.includes("..")) return undefined
      return { id, kind: "file", path: value, recursive: false, debounceMs: 500, reason: `${value} changed` }
    }
    case "user":
      return { id, kind: "user", reason: "the user sent a message" }
    case "external": {
      // external:"<command>"@<interval>
      const at = value.lastIndexOf("@")
      const command = at === -1 ? value : value.slice(0, at)
      const intervalMs = at === -1 ? 60_000 : parseDuration(value.slice(at + 1))
      if (!command || intervalMs === undefined || intervalMs <= 0) return undefined
      return {
        id,
        kind: "external",
        command,
        intervalMs,
        nextAt: now + intervalMs,
        maxPolls: 240,
        polls: 0,
        reason: `the output of \`${command}\` changed`,
      }
    }
    case "mcp": {
      const [server = "", event = ""] = value.split("/")
      if (!server || !event) return undefined
      return { id, kind: "mcp", server, event, reason: `${server} emitted ${event}` }
    }
    default:
      return undefined
  }
}

export interface ParseContext {
  readonly now: number
}

export function parseCommand(text: string, context: ParseContext): ParsedCommand {
  const trimmed = text.trim()
  if (trimmed === "") return { kind: "status" }
  const lowered = trimmed.toLowerCase()
  const words = trimmed.split(/\s+/)
  const first = lowered.split(/\s+/)[0] ?? ""
  // Bare control words only. "pause the CI pipeline" is an objective, not a pause.
  const single = words.length === 1

  if (single) {
    switch (first) {
      case "help":
      case "?":
        return { kind: "help" }
      case "status":
        return { kind: "status" }
      case "pause":
        return { kind: "pause" }
      case "resume":
        return { kind: "resume" }
      case "cancel":
      case "stop":
      case "clear":
        return { kind: "cancel" }
      case "checkpoint":
        return { kind: "checkpoint" }
      case "history":
        return { kind: "history", limit: 10 }
      default:
        break
    }
  }

  switch (first) {
    case "history": {
      const limit = Number(words[1] ?? "10")
      if (words.length <= 2) return { kind: "history", limit: Number.isFinite(limit) && limit > 0 ? Math.min(100, Math.floor(limit)) : 10 }
      break
    }
    case "edit":
      return { kind: "edit", text: trimmed.slice(first.length).trim() }
    case "steer":
      return { kind: "steer", text: trimmed.slice(first.length).trim() }
    case "budget": {
      const values: Record<string, number> = {}
      for (const token of tokenize(trimmed.slice(first.length))) {
        const [key, raw] = token.split("=")
        if (!key || raw === undefined) continue
        if (!BUDGET_KEYS.has(key)) continue
        // Accept both a raw number and a duration ("2h", "90s").
        const numeric = Number(raw)
        const value = Number.isFinite(numeric) ? numeric : parseDuration(raw)
        if (value === undefined || !Number.isFinite(value) || value < 0) continue
        values[key] = value
      }
      return { kind: "budget", values }
    }
    default:
      break
  }

  // Start: an objective with optional flags.
  const tokens = tokenize(trimmed)
  const objectiveParts: string[] = []
  const constraints: string[] = []
  const criteria: string[] = []
  const checks: CheckSpec[] = []
  const rests: WaitCondition[] = []
  let takeover = false
  let autoResume: boolean | undefined
  let noChecks = false
  let reviewer: StartOptions["reviewerModel"]
  const budgets: Record<string, number> = {}

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    const next = tokens[index + 1]
    switch (token) {
      case "--takeover":
        takeover = true
        break
      case "--auto-resume":
        autoResume = true
        break
      case "--no-checks":
        noChecks = true
        break
      case "--constraint":
        if (next) {
          constraints.push(next)
          index++
        }
        break
      case "--criterion":
        if (next) {
          criteria.push(next)
          index++
        }
        break
      case "--check":
        if (next) {
          checks.push({ id: `check${checks.length + 1}`, kind: "command", target: next, required: true, timeoutMs: 600_000 })
          index++
        }
        break
      case "--reviewer":
        if (next && next.includes("/")) {
          const [providerID = "", modelID = ""] = next.split("/")
          if (providerID && modelID) reviewer = { providerID, modelID }
          index++
        }
        break
      case "--max-iterations":
      case "--max-tokens":
      case "--max-wall":
      case "--max-cost": {
        if (!next) break
        const key =
          token === "--max-iterations"
            ? "maxIterations"
            : token === "--max-tokens"
              ? "maxTotalTokens"
              : token === "--max-wall"
                ? "maxWallTimeMs"
                : "maxCostUsd"
        const value = key === "maxWallTimeMs" ? parseDuration(next) : Number(next)
        if (value !== undefined && Number.isFinite(value) && value >= 0) budgets[key] = value
        index++
        break
      }
      case "--rest": {
        if (!next) break
        const condition = parseRest(next, context.now, rests.length + 1)
        if (condition) rests.push(condition)
        index++
        break
      }
      default:
        if (token.startsWith("--")) break
        objectiveParts.push(token)
    }
  }

  const objective = objectiveParts.join(" ").trim()
  const options: StartOptions = {
    objective,
    ...(constraints.length > 0 ? { constraints } : {}),
    ...(criteria.length > 0 ? { criteria } : {}),
    ...(noChecks ? { checks: [] } : checks.length > 0 ? { checks } : {}),
    ...(reviewer ? { reviewerModel: reviewer } : {}),
    ...(Object.keys(budgets).length > 0 ? { budgets } : {}),
    ...(takeover ? { takeover: true } : {}),
    ...(autoResume === undefined ? {} : { autoResumeAfterRestart: autoResume }),
    ...(rests.length > 0 ? { restUntil: rests } : {}),
  }
  return { kind: "start", options }
}
