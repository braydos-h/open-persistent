import type { WaitCondition } from "../core/types.js"

export type PollCondition = Extract<
  WaitCondition,
  { kind: "interval" | "external" | "git" | "github-issue" | "github-pr" | "ci" | "process" }
>

/** Polling conditions all carry a poll schedule. */
export function isPollCondition(condition: WaitCondition): condition is PollCondition {
  return (
    condition.kind === "interval" ||
    condition.kind === "external" ||
    condition.kind === "git" ||
    condition.kind === "github-issue" ||
    condition.kind === "github-pr" ||
    condition.kind === "ci" ||
    condition.kind === "process"
  )
}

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
    case "git":
    case "github-issue":
    case "github-pr":
    case "ci":
    case "process":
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
    case "git":
    case "github-issue":
    case "github-pr":
    case "ci":
    case "process":
      return `${condition.kind}:${condition.id}:${condition.polls}`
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
      return `when ${condition.server} emits ${condition.event}${condition.filter ? ` matching /${condition.filter}/` : ""} — ${condition.reason}`
    case "external":
      return `when the output of \`${condition.command}\` changes (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
    case "git":
      return `when git changes${condition.path ? ` under ${condition.path}` : ""} (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
    case "github-issue":
      return `when GitHub issue ${condition.repository}#${condition.number} changes (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
    case "github-pr":
      return `when GitHub PR ${condition.repository}#${condition.number} changes (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
    case "ci":
      return `when CI changes${condition.repository ? ` for ${condition.repository}` : ""} (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
    case "process":
      return `when process ${condition.pid ?? condition.match ?? "?"} changes (every ${Math.round(condition.intervalMs / 1000)}s, max ${condition.maxPolls} polls) — ${condition.reason}`
  }
}

export function withPoll(condition: WaitCondition, nextAt: number): WaitCondition {
  if (isPollCondition(condition)) return { ...condition, polls: condition.polls + 1, nextAt }
  return condition
}

export function pollsExhausted(condition: WaitCondition): boolean {
  if (isPollCondition(condition)) return condition.polls >= condition.maxPolls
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
      if (!(condition.maxPolls > 0)) return "external maxPolls must be positive"
      if (!Number.isFinite(condition.polls) || condition.polls < 0) return "external polls must be non-negative"
      return undefined
    case "git":
      if (!(condition.intervalMs > 0)) return "git interval must be positive"
      if (!(condition.maxPolls > 0)) return "git maxPolls must be positive"
      if (!Number.isFinite(condition.nextAt)) return "git condition needs a finite nextAt"
      if (!Number.isFinite(condition.polls) || condition.polls < 0) return "git polls must be non-negative"
      if (condition.path && condition.path.includes("..")) return "git path must not traverse upwards"
      return undefined
    case "github-issue":
    case "github-pr":
      if (!condition.repository || !condition.repository.includes("/")) return `${condition.kind} needs owner/repository`
      if (!Number.isInteger(condition.number) || condition.number <= 0) return `${condition.kind} needs a positive number`
      if (!(condition.intervalMs > 0) || !(condition.maxPolls > 0)) return `${condition.kind} interval and maxPolls must be positive`
      if (!Number.isFinite(condition.nextAt)) return `${condition.kind} needs a finite nextAt`
      if (!Number.isFinite(condition.polls) || condition.polls < 0) return `${condition.kind} polls must be non-negative`
      return undefined
    case "ci":
      if (condition.repository && !condition.repository.includes("/")) return "ci repository must be owner/name"
      if (!(condition.intervalMs > 0) || !(condition.maxPolls > 0)) return "ci interval and maxPolls must be positive"
      if (!Number.isFinite(condition.nextAt)) return "ci condition needs a finite nextAt"
      if (!Number.isFinite(condition.polls) || condition.polls < 0) return "ci polls must be non-negative"
      return undefined
    case "process":
      if (condition.pid === undefined && !condition.match) return "process condition needs a pid or match"
      if (condition.pid !== undefined && (!Number.isInteger(condition.pid) || condition.pid <= 0))
        return "process pid must be a positive integer"
      if (!(condition.intervalMs > 0) || !(condition.maxPolls > 0)) return "process interval and maxPolls must be positive"
      if (!Number.isFinite(condition.nextAt)) return "process condition needs a finite nextAt"
      if (!Number.isFinite(condition.polls) || condition.polls < 0) return "process polls must be non-negative"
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

export function pollCommand(condition: WaitCondition): string | undefined {
  switch (condition.kind) {
    case "external":
      return condition.command
    case "github-issue":
      return (
        condition.command ??
        `gh issue view ${condition.number} --repo ${condition.repository} --json state,title,body,comments,updatedAt`
      )
    case "github-pr":
      return (
        condition.command ??
        `gh pr view ${condition.number} --repo ${condition.repository} --json state,title,body,comments,reviews,updatedAt`
      )
    case "ci":
      return (
        condition.command ??
        `gh run list${condition.repository ? ` --repo ${condition.repository}` : ""}${condition.branch ? ` --branch ${condition.branch}` : ""} --limit 5 --json status,conclusion,headSha,displayTitle,updatedAt`
      )
    case "process":
      if (condition.pid !== undefined) return `kill -0 ${condition.pid}`
      return `pgrep -f ${JSON.stringify(condition.match ?? "")}`
    default:
      return undefined
  }
}
