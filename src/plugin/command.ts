import type { CheckSpec, StartOptions, StopCondition, WaitCondition } from "../core/types.js"

/** Parsed `/persistent` (or `/goal`) invocation. */
export type ParsedCommand =
  | { readonly kind: "help" }
  | { readonly kind: "status" }
  | { readonly kind: "pause" }
  | { readonly kind: "resume" }
  | { readonly kind: "cancel" }
  | { readonly kind: "on" }
  | { readonly kind: "off" }
  | { readonly kind: "restart" }
  | { readonly kind: "verify" }
  | { readonly kind: "plan" }
  | { readonly kind: "clear" }
  | { readonly kind: "reset" }
  | { readonly kind: "export" }
  | { readonly kind: "logs"; readonly limit: number }
  | { readonly kind: "notifications"; readonly acknowledge: boolean }
  | { readonly kind: "inspect"; readonly filter: "pending" | "completed" | "blocked" | "all" }
  | { readonly kind: "history"; readonly limit: number }
  | { readonly kind: "checkpoint" }
  | { readonly kind: "edit"; readonly text: string }
  | { readonly kind: "steer"; readonly text: string; readonly priority?: "normal" | "priority"; readonly queue?: "steer" | "queue" }
  | { readonly kind: "budget"; readonly values: Record<string, number> }
  | { readonly kind: "settings"; readonly values: Record<string, string> }
  | { readonly kind: "start"; readonly options: StartOptions }

export const HELP = `Persistent Mode — durable, verified, event-driven autonomous execution.

Usage:
  /persistent <objective>            start a persistent run (/goal is an alias)
  /persistent on | off               enable or disable mode without restarting OpenCode
  /persistent status                 show full run status
  /persistent pause | resume         control execution
  /persistent stop | cancel          stop execution (emergency stop)
  /persistent restart                restart execution of the same objective
  /persistent clear                  clear the active objective
  /persistent reset                  delete saved execution state for this session
  /persistent edit <objective>       replace the objective (new revision + replan)
  /persistent steer <instruction>    add an instruction (--priority, --queue)
  /persistent priority <instruction> immediate priority instruction
  /persistent queue <instruction>    queue an instruction for the next continuation
  /persistent plan                   show the task dependency graph
  /persistent pending | completed | blockers
  /persistent verify                 run verification immediately
  /persistent budget <key>=<value>   change a budget (requires your authorisation)
  /persistent history [limit]        show checkpoints
  /persistent logs [limit]           show structured execution logs
  /persistent export                 export a full execution report
  /persistent checkpoint             write a checkpoint now
  /persistent notifications [ack]    show or acknowledge notifications
  /persistent help

Start options:
  --takeover                 pause a native /goal on this session first
  --expected-outcome <text>  define the expected outcome
  --secondary <text>         secondary objective (repeatable)
  --constraint <text>        a user constraint (repeatable, authoritative)
  --criterion <text>         a required completion criterion (repeatable)
  --assume <text>            record an assumption (repeatable)
  --task <title>             add an explicit task to the initial plan (repeatable)
  --check <command>          a deterministic verification command (repeatable)
  --no-checks                disable deterministic checks
  --reviewer <provider/model>  use a dedicated reviewer model
  --model <provider/model>   request a specific model
  --reasoning <effort>       fixed reasoning effort while active (low|medium|high|...)
  --max-iterations <n>       iteration budget (or "unlimited")
  --max-tokens <n>           total token budget ("unlimited" or 0 disables)
  --max-wall <duration>      wall-clock budget, e.g. 2h
  --max-cost <usd>           cost budget
  --max-failures <n>         maximum consecutive failures
  --max-retries <n>          bounded retries for transient provider failures
  --stop-at <duration|date>  user stopping condition: stop at time
  --stop-iterations <n>      user stopping condition: stop after n iterations
  --stop-file <path>         user stopping condition: stop when file exists
  --stop-when <command>      user stopping condition: stop when command succeeds
  --auto-resume              resume automatically after a server restart
  --rest <kind:value>        start resting instead of working (no model call until a wake)
                             time:10m | interval:5m | file:build/status.json | user |
                             git[:path] | external:"gh run list"@5m | mcp:server/event |
                             github-issue:owner/repo#12@5m | github-pr:owner/repo#12@5m |
                             ci:owner/repo@5m | process:name@5m

Budget keys: maxIterations, maxWallTimeMs, maxActiveTimeMs, maxInputTokens, maxOutputTokens,
maxTotalTokens, maxCostUsd, maxConsecutiveFailures, maxStalledIterations, maxReviewerRetries,
maxConcurrentSubagents, maxSubagentDepth, maxToolDurationMs, maxRetries, retryBaseMs, retryMaxMs,
circuitFailureThreshold, circuitCooldownMs, wakeRateLimit, wakeRateWindowMs, maxImprovementIterations,
warnAt (use 0/"unlimited" for unlimited token, cost or time budgets).`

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

export const BUDGET_KEYS = new Set([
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
  "maxSubagentDepth",
  "maxToolDurationMs",
  "maxRetries",
  "retryBaseMs",
  "retryMaxMs",
  "circuitFailureThreshold",
  "circuitCooldownMs",
  "wakeRateLimit",
  "wakeRateWindowMs",
  "maxImprovementIterations",
  "warnAt",
])

const UNLIMITED_ITERATIONS = 1_000_000_000

export function parseBudgetValue(key: string, raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === "unlimited" || trimmed === "none" || trimmed === "∞") {
    return key === "maxIterations" ? UNLIMITED_ITERATIONS : 0
  }
  const numeric = Number(trimmed)
  if (Number.isFinite(numeric)) return numeric
  if (key.toLowerCase().includes("ms") || key.toLowerCase().includes("wall") || key.toLowerCase().includes("duration"))
    return parseDuration(trimmed)
  return parseDuration(trimmed)
}

/**
 * Split on whitespace while keeping quoted runs together.
 * An apostrophe inside a word is literal. Single-quoted values preserve shell
 * quotes/backslashes; double-quoted values accept escaped double quotes and backslashes.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: string | undefined
  let started = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (quote) {
      const next = text[index + 1]
      if (quote === '"' && char === "\\" && (next === '"' || next === "\\")) {
        current += next
        index++
      } else if (char === quote) {
        quote = undefined
      } else {
        current += char
      }
      continue
    }
    // Keep support for inline values such as external:"gh run list"@5m
    // and key='value', while leaving user's and users' intact.
    if (char === '"' || (char === "'" && (!started || current.endsWith("=") || current.endsWith(":")))) {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) tokens.push(current)
      current = ""
      started = false
      continue
    }
    current += char
    started = true
  }
  if (quote) throw new Error("Unterminated quoted value. Close the quote before starting Persistent Mode.")
  if (started) tokens.push(current)
  return tokens
}

function pollFields(now: number, value: string, defaultIntervalMs = 60_000): { intervalMs: number; nextAt: number; maxPolls: number; polls: number } | undefined {
  const at = value.lastIndexOf("@")
  const rawInterval = at === -1 ? undefined : value.slice(at + 1)
  const interval = rawInterval ? parseDuration(rawInterval) : defaultIntervalMs
  if (interval === undefined || interval <= 0) return undefined
  return { intervalMs: interval, nextAt: now + interval, maxPolls: 240, polls: 0 }
}

export function parseRest(spec: string, now: number, index: number): WaitCondition | undefined {
  const [rawKind = "", ...rest] = spec.split(":")
  const rawValue = rest.join(":")
  const id = `rest${index}`
  switch (rawKind.trim().toLowerCase()) {
    case "time": {
      const parsed = parseDuration(rawValue)
      if (parsed === undefined) return undefined
      // A duration ("10m") is relative; a parseable date or epoch is absolute. Reject the past.
      const at = parsed < now ? now + parsed : parsed
      if (!Number.isFinite(at) || at <= now) return undefined
      return { id, kind: "time", at, reason: `scheduled for ${new Date(at).toISOString()}` }
    }
    case "interval": {
      const everyMs = parseDuration(rawValue)
      if (everyMs === undefined || everyMs <= 0) return undefined
      return { id, kind: "interval", everyMs, nextAt: now + everyMs, maxPolls: 60, polls: 0, reason: `re-check every ${rawValue}` }
    }
    case "file": {
      if (!rawValue || rawValue.includes("..")) return undefined
      return { id, kind: "file", path: rawValue, recursive: false, debounceMs: 500, reason: `${rawValue} changed` }
    }
    case "user":
      return { id, kind: "user", reason: "the user sent a message" }
    case "git": {
      const at = rawValue.lastIndexOf("@")
      const path = at === -1 ? rawValue : rawValue.slice(0, at)
      const poll = pollFields(now, rawValue)
      if (!poll) return undefined
      if (path.includes("..")) return undefined
      return {
        id,
        kind: "git",
        ...(path ? { path } : {}),
        ...poll,
        reason: path ? `git changes under ${path}` : "git working tree changes",
      }
    }
    case "external": {
      // external:"<command>"@<interval>
      const at = rawValue.lastIndexOf("@")
      const command = at === -1 ? rawValue : rawValue.slice(0, at)
      const intervalMs = at === -1 ? 60_000 : parseDuration(rawValue.slice(at + 1))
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
      const [server = "", event = ""] = rawValue.split("/")
      if (!server || !event) return undefined
      return { id, kind: "mcp", server, event, reason: `${server} emitted ${event}` }
    }
    case "github-issue":
    case "github-pr": {
      const at = rawValue.lastIndexOf("@")
      const ref = at === -1 ? rawValue : rawValue.slice(0, at)
      const match = /^([^\s#]+)#(\d+)$/.exec(ref)
      const poll = pollFields(now, rawValue)
      if (!match || !poll) return undefined
      return {
        id,
        kind: rawKind.trim().toLowerCase() as "github-issue" | "github-pr",
        repository: match[1]!,
        number: Number(match[2]),
        ...poll,
        reason: `${rawKind} ${ref} changed`,
      }
    }
    case "ci": {
      const at = rawValue.lastIndexOf("@")
      const repo = at === -1 ? rawValue : rawValue.slice(0, at)
      const poll = pollFields(now, rawValue)
      if (!repo || !poll || repo.includes("..")) return undefined
      const [repository, branch] = repo.split("#")
      if (repository && !repository.includes("/")) return undefined
      return {
        id,
        kind: "ci",
        ...(repository ? { repository } : {}),
        ...(branch ? { branch } : {}),
        ...poll,
        reason: `CI status${repository ? ` for ${repository}` : ""} changed`,
      }
    }
    case "process": {
      const at = rawValue.lastIndexOf("@")
      const target = at === -1 ? rawValue : rawValue.slice(0, at)
      const poll = pollFields(now, rawValue)
      if (!target || !poll) return undefined
      const pid = /^\d+$/.test(target) ? Number(target) : undefined
      return {
        id,
        kind: "process",
        ...(pid !== undefined ? { pid } : { match: target }),
        ...poll,
        reason: `process ${target} changed`,
      }
    }
    default:
      return undefined
  }
}

export function parseStopCondition(spec: string, now: number, index: number): StopCondition | undefined {
  const [rawKind = "", ...rest] = spec.split(":")
  const value = rest.join(":")
  const id = `stop${index}`
  switch (rawKind.trim().toLowerCase()) {
    case "time":
    case "at": {
      if (!value) return undefined
      const parsed = parseDuration(value)
      if (parsed === undefined) return undefined
      const at = parsed < now ? now + parsed : parsed
      if (at <= now) return undefined
      return { id, kind: "time", at, reason: `stop at ${new Date(at).toISOString()}` }
    }
    case "iterations":
    case "after": {
      const max = Number(value)
      if (!Number.isFinite(max) || max <= 0) return undefined
      return { id, kind: "iterations", max: Math.floor(max), reason: `stop after ${Math.floor(max)} iteration(s)` }
    }
    case "file":
    case "file-exists": {
      if (!value || value.includes("..")) return undefined
      return { id, kind: "file-exists", path: value, reason: `stop when ${value} exists` }
    }
    case "command":
    case "when": {
      if (!value) return undefined
      return { id, kind: "command", command: value, reason: `stop when \`${value}\` succeeds` }
    }
    case "event": {
      const [server, event] = value.includes("/") ? value.split("/") : [undefined, value]
      if (!event) return undefined
      return { id, kind: "event", ...(server ? { server } : {}), event, reason: `stop on event ${value}` }
    }
    case "manual":
      return { id, kind: "manual", reason: "manual stop condition" }
    default:
      if (!value) return undefined
      return { id, kind: "command", command: spec, reason: `stop when \`${spec}\` succeeds` }
  }
}

function parseSteerOptions(text: string): { text: string; priority?: "normal" | "priority"; queue?: "steer" | "queue" } {
  const tokens = tokenize(text)
  let priority: "normal" | "priority" | undefined
  let queue: "steer" | "queue" | undefined
  const words: string[] = []
  for (const token of tokens) {
    if (token === "--priority" || token === "-p") priority = "priority"
    else if (token === "--queue" || token === "-q") queue = "queue"
    else words.push(token)
  }
  return {
    text: words.join(" ").trim(),
    ...(priority ? { priority } : {}),
    ...(queue ? { queue } : {}),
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
      case "continue":
        return { kind: "resume" }
      case "cancel":
      case "stop":
      case "abort":
      case "emergency":
        return { kind: "cancel" }
      case "on":
      case "enable":
        return { kind: "on" }
      case "off":
      case "disable":
        return { kind: "off" }
      case "restart":
        return { kind: "restart" }
      case "verify":
        return { kind: "verify" }
      case "plan":
      case "tasks":
        return { kind: "plan" }
      case "clear":
        return { kind: "clear" }
      case "reset":
        return { kind: "reset" }
      case "export":
      case "report":
        return { kind: "export" }
      case "checkpoint":
        return { kind: "checkpoint" }
      case "history":
        return { kind: "history", limit: 10 }
      case "logs":
        return { kind: "logs", limit: 50 }
      case "notifications":
        return { kind: "notifications", acknowledge: false }
      case "pending":
        return { kind: "inspect", filter: "pending" }
      case "completed":
        return { kind: "inspect", filter: "completed" }
      case "blockers":
      case "blocked":
        return { kind: "inspect", filter: "blocked" }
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
    case "logs": {
      const limit = Number(words[1] ?? "50")
      if (words.length <= 2) return { kind: "logs", limit: Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 50 }
      break
    }
    case "notifications": {
      if (words[1]?.toLowerCase() === "ack" || words[1]?.toLowerCase() === "clear")
        return { kind: "notifications", acknowledge: true }
      return { kind: "notifications", acknowledge: false }
    }
    case "edit":
      return { kind: "edit", text: trimmed.slice(first.length).trim() }
    case "steer": {
      const parsed = parseSteerOptions(trimmed.slice(first.length))
      return { kind: "steer", ...parsed }
    }
    case "priority":
    case "urgent":
      return { kind: "steer", text: trimmed.slice(first.length).trim(), priority: "priority" }
    case "queue":
      return { kind: "steer", text: trimmed.slice(first.length).trim(), queue: "queue" }
    case "budget": {
      const values: Record<string, number> = {}
      for (const token of tokenize(trimmed.slice(first.length))) {
        const [key, raw] = token.split("=")
        if (!key || raw === undefined) continue
        if (!BUDGET_KEYS.has(key)) continue
        const value = parseBudgetValue(key, raw)
        if (value === undefined || !Number.isFinite(value) || value < 0) continue
        values[key] = value
      }
      return { kind: "budget", values }
    }
    case "settings": {
      const values: Record<string, string> = {}
      for (const token of tokenize(trimmed.slice(first.length))) {
        const [key, ...rest] = token.split("=")
        if (!key || rest.length === 0) continue
        if (!["reasoning", "maxRestMs", "logLevel", "debug", "unlimited", "restIntervalMs"].includes(key)) continue
        values[key] = rest.join("=")
      }
      return { kind: "settings", values }
    }
    default:
      break
  }

  // Start: an objective with optional flags.
  const tokens = tokenize(trimmed)
  const objectiveParts: string[] = []
  const constraints: string[] = []
  const criteria: string[] = []
  const assumptions: string[] = []
  const secondaryObjectives: string[] = []
  const stopConditions: StopCondition[] = []
  const explicitTasks: { title: string; priority?: number }[] = []
  const checks: CheckSpec[] = []
  const rests: WaitCondition[] = []
  let takeover = false
  let autoResume: boolean | undefined
  let noChecks = false
  let reviewer: StartOptions["reviewerModel"]
  let model: StartOptions["model"]
  let agent: string | undefined
  let expectedOutcome: string | undefined
  let reasoningEffort: string | undefined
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
      case "--assume":
        if (next) {
          assumptions.push(next)
          index++
        }
        break
      case "--secondary":
        if (next) {
          secondaryObjectives.push(next)
          index++
        }
        break
      case "--task":
        if (next) {
          explicitTasks.push({ title: next, priority: 7 })
          index++
        }
        break
      case "--expected-outcome":
        if (next) {
          expectedOutcome = next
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
      case "--model":
        if (next && next.includes("/")) {
          const [providerID = "", modelID = ""] = next.split("/")
          if (providerID && modelID) model = { providerID, modelID }
          index++
        }
        break
      case "--agent":
        if (next) {
          agent = next
          index++
        }
        break
      case "--reasoning":
        if (next) {
          reasoningEffort = next
          index++
        }
        break
      case "--max-iterations":
      case "--max-tokens":
      case "--max-wall":
      case "--max-cost":
      case "--max-failures":
      case "--max-retries":
      case "--max-tool-duration": {
        if (!next) break
        const tokenToKey: Record<string, string> = {
          "--max-iterations": "maxIterations",
          "--max-tokens": "maxTotalTokens",
          "--max-wall": "maxWallTimeMs",
          "--max-cost": "maxCostUsd",
          "--max-failures": "maxConsecutiveFailures",
          "--max-retries": "maxRetries",
          "--max-tool-duration": "maxToolDurationMs",
        }
        const key = tokenToKey[token]!
        const value = parseBudgetValue(key, next)
        if (value !== undefined && Number.isFinite(value) && value >= 0) budgets[key] = value
        index++
        break
      }
      case "--stop-at":
        if (next) {
          const condition = parseStopCondition(`time:${next}`, context.now, stopConditions.length + 1)
          if (condition) stopConditions.push(condition)
          index++
        }
        break
      case "--stop-iterations":
        if (next) {
          const condition = parseStopCondition(`iterations:${next}`, context.now, stopConditions.length + 1)
          if (condition) stopConditions.push(condition)
          index++
        }
        break
      case "--stop-file":
        if (next) {
          const condition = parseStopCondition(`file:${next}`, context.now, stopConditions.length + 1)
          if (condition) stopConditions.push(condition)
          index++
        }
        break
      case "--stop-when":
        if (next) {
          const condition = parseStopCondition(`command:${next}`, context.now, stopConditions.length + 1)
          if (condition) stopConditions.push(condition)
          index++
        }
        break
      case "--stop":
        if (next) {
          const condition = parseStopCondition(next, context.now, stopConditions.length + 1)
          if (condition) stopConditions.push(condition)
          index++
        }
        break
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
    ...(expectedOutcome ? { expectedOutcome } : {}),
    ...(secondaryObjectives.length > 0 ? { secondaryObjectives } : {}),
    ...(constraints.length > 0 ? { constraints } : {}),
    ...(criteria.length > 0 ? { criteria } : {}),
    ...(assumptions.length > 0 ? { assumptions } : {}),
    ...(explicitTasks.length > 0 ? { tasks: explicitTasks } : {}),
    ...(stopConditions.length > 0 ? { stopConditions } : {}),
    ...(noChecks ? { checks: [] } : checks.length > 0 ? { checks } : {}),
    ...(reviewer ? { reviewerModel: reviewer } : {}),
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(Object.keys(budgets).length > 0 ? { budgets } : {}),
    ...(takeover ? { takeover: true } : {}),
    ...(autoResume === undefined ? {} : { autoResumeAfterRestart: autoResume }),
    ...(rests.length > 0 ? { restUntil: rests } : {}),
  }
  return { kind: "start", options }
}
