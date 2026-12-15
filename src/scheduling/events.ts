import type { HostEvent } from "../core/ports.js"
import type { UsageDelta } from "../budgets/accounting.js"
import type { ToolOutcome } from "../progress/stagnation.js"

/** What a host event means to a persistent run. Pure mapping, no I/O. */
export interface EventEffects {
  readonly usage?: UsageDelta
  readonly tool?: ToolOutcome
  readonly files?: readonly string[]
  readonly lifecycle?: "started" | "succeeded" | "failed" | "interrupted" | "deleted" | "compacted"
  readonly failure?: string
  readonly wake?: {
    readonly kind: "background" | "user" | "mcp"
    readonly detail: string
    readonly work?: string
    readonly server?: string
    readonly event?: string
  }
  readonly permissionAsked?: { readonly requestID: string; readonly action: string; readonly resources: readonly string[] }
  readonly permissionReplied?: { readonly requestID: string; readonly reply: string }
  readonly steer?: { readonly text?: string }
  readonly inbox?: { readonly inboxID: string; readonly kind: string }
  readonly nativeGoal?: { readonly status: string | null }
  readonly retryScheduled?: { readonly attempt: number; readonly at: number; readonly error: string }
}

export function interpret(event: HostEvent): EventEffects {
  switch (event.type) {
    case "execution.started":
      return { lifecycle: "started" }
    case "execution.succeeded":
      return { lifecycle: "succeeded", wake: { kind: "background", detail: "session execution finished", work: "subagent" } }
    case "execution.failed":
      return { lifecycle: "failed", failure: event.error }
    case "execution.interrupted":
      return { lifecycle: "interrupted", failure: `interrupted: ${event.reason}` }
    case "step.ended": {
      const usage = event.usage
      return {
        usage: {
          input: usage.input,
          output: usage.output,
          reasoning: usage.reasoning,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
          modelCalls: 1,
          source: "step",
        },
        files: event.files,
      }
    }
    case "usage": {
      const usage = event.usage
      return {
        usage: {
          input: usage.input,
          output: usage.output,
          reasoning: usage.reasoning,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
          source: usage.source,
        },
      }
    }
    case "tool":
      return {
        tool: {
          tool: event.tool,
          ok: event.ok,
          signature: event.signature,
          ...(event.title ? { title: event.title } : {}),
          ...(event.error ? { error: event.error } : {}),
        },
      }
    case "permission.asked":
      return { permissionAsked: { requestID: event.requestID, action: event.action, resources: event.resources } }
    case "permission.replied":
      return { permissionReplied: { requestID: event.requestID, reply: event.reply } }
    case "session.deleted":
      return { lifecycle: "deleted" }
    case "compaction.ended":
      return { lifecycle: "compacted" }
    case "inbox.enqueued":
      return { inbox: { inboxID: event.inboxID, kind: event.kind }, ...(event.kind === "user" ? { wake: { kind: "user", detail: event.inboxID } } : {}) }
    case "inbox.delivered":
      return { inbox: { inboxID: event.inboxID, kind: "delivered" } }
    case "mcp.event":
      return { wake: { kind: "mcp", detail: JSON.stringify(event.data ?? null).slice(0, 500), server: event.server, event: event.event } }
    case "session.created":
      return {}
    case "retry.scheduled":
      return { retryScheduled: { attempt: event.attempt, at: event.at, error: event.error } }
    case "native.goal":
      return { nativeGoal: { status: event.status } }
  }
}
