import type { WaitCondition } from "../core/types.js"

/** Exponential backoff for bounded polling: doubling, capped. */
export function backoffMs(baseMs: number, attempt: number, capMs: number): number {
  const value = baseMs * 2 ** Math.max(0, attempt)
  return Math.min(capMs, value)
}

export function nextDueAt(condition: WaitCondition): number | undefined {
  switch (condition.kind) {
    case "time":
      return condition.at
    case "interval":
    case "external":
      return condition.nextAt
    default:
      return undefined
  }
}

export function conditionId(kind: WaitCondition["kind"], suffix: string): string {
  return `${kind}:${suffix}`
}

/**
 * Stable deduplication key for a wake event. Two events with the same key inside the dedup window
 * are the same event as far as the controller is concerned.
 */
export function dedupKey(condition: WaitCondition, detail: string): string {
  switch (condition.kind) {
    case "time":
      return `time:${condition.id}`
    case "interval":
      return `interval:${condition.id}:${condition.polls}`
    case "file":
      return `file:${condition.id}:${detail}`
    case "background":
      return `background:${condition.id}:${detail}`
    case "user":
      return `user:${condition.id}:${detail}`
    case "mcp":
      return `mcp:${condition.id}:${detail}`
    case "external":
      return `external:${condition.id}:${condition.polls}`
  }
}

export function describeCondition(condition: WaitCondition): string {
  switch (condition.kind) {
    case "time":
      return `at ${new Date(condition.at).toISOString()} — ${condition.reason}`
    case "interval":
      return `every ${Math.round(condition.everyMs / 1000)}s (max ${condition.maxPolls} polls) — ${condition.reason}`
    case "file":
      return `when ${condition.path} changes — ${condition.reason}`
    case "background":
      return `when background ${condition.work} finishes — ${condition.reason}`
    case "user":
      return `when the user sends a message — ${condition.reason}`
    case "mcp":
      return `when ${condition.server} emits ${condition.event} — ${condition.reason}`
    case "external":
      return `when the output of \`${condition.command}\` changes (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
  }
}

export function withPoll(condition: WaitCondition, nextAt: number): WaitCondition {
  if (condition.kind === "interval" || condition.kind === "external")
    return { ...condition, polls: condition.polls + 1, nextAt }
  return condition
}

export function pollsExhausted(condition: WaitCondition): boolean {
  if (condition.kind === "interval" || condition.kind === "external") return condition.polls >= condition.maxPolls
  return false
}

export function validateCondition(condition: WaitCondition): string | undefined {
  if (typeof condition.id !== "string" || condition.id === "") return "condition id is required"
  if (typeof condition.reason !== "string" || condition.reason.trim() === "") return "condition reason is required"
  switch (condition.kind) {
    case "time":
      if (!Number.isFinite(condition.at)) return "time condition needs a finite timestamp"
      return undefined
    case "interval":
      if (!(condition.everyMs > 0)) return "interval must be positive"
      if (!(condition.maxPolls > 0)) return "maxPolls must be positive"
      if (!Number.isFinite(condition.nextAt)) return "interval needs a finite nextAt"
      if (typeof condition.polls !== "number" || condition.polls < 0) return "interval polls must be a non-negative number"
      return undefined
    case "file":
      if (condition.path.trim() === "") return "file condition needs a path"
      if (condition.path.includes("..")) return "file condition path must not traverse upwards"
      return undefined
    case "external":
      if (condition.command.trim() === "") return "external condition needs a command"
      if (!(condition.intervalMs > 0)) return "external interval must be positive"
      if (!Number.isFinite(condition.nextAt)) return "external condition needs a finite nextAt"
      if (!(condition.maxPolls > 0)) return "maxPolls must be positive"
      return undefined
    case "background":
    case "user":
    case "mcp":
      if (condition.kind === "mcp" && (condition.server.trim() === "" || condition.event.trim() === ""))
        return "mcp condition needs a server and an event"
      return undefined
    default:
      return "unknown condition kind"
  }
}
