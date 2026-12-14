import type { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"
import { PersistentRpc, renderCompact } from "./plugin/rpc.js"
import { errorMessage, isRpcUnavailable } from "./core/errors.js"
import type { GoalContract } from "./core/types.js"

type Context = Parameters<Plugin.Definition["setup"]>[0]

/** The subset of a run the TUI needs. Kept structural so the slot survives schema additions. */
interface RunSummary {
  readonly state?: string
  readonly objective?: { readonly current?: string }
  readonly iteration?: number
  readonly usage?: { readonly totalTokens?: number }
  readonly stopReason?: { readonly code?: string }
}

/** Bare control words: `/persistent status` and friends act on an existing session, never create one. */
const CONTROL_WORDS = new Set([
  "status",
  "pause",
  "resume",
  "cancel",
  "stop",
  "clear",
  "help",
  "?",
  "history",
  "checkpoint",
  "edit",
  "steer",
  "budget",
])

function commandText(input: unknown): string {
  if (typeof input === "string") return input
  if (input !== null && typeof input === "object") {
    const value = input as Record<string, unknown>
    for (const key of ["text", "args", "arguments", "input"] as const) {
      const candidate = value[key]
      if (typeof candidate === "string") return candidate
    }
  }
  return ""
}

/** True when the slash text starts a new run (an objective), as opposed to controlling one. */
function isStartText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.startsWith("--")) return false
  const first = trimmed.split(/\s+/)[0]?.toLowerCase() ?? ""
  return !CONTROL_WORDS.has(first)
}

function eventSessionID(details: Record<string, unknown>): string | undefined {
  const data = details["data"]
  const candidates: unknown[] = [details["sessionID"]]
  if (data !== null && typeof data === "object") {
    const record = data as Record<string, unknown>
    candidates.push(record["sessionID"], record["id"])
    const info = record["info"]
    if (info !== null && typeof info === "object") candidates.push((info as Record<string, unknown>)["id"])
  }
  return candidates.find((candidate): candidate is string => typeof candidate === "string" && candidate !== "")
}

/**
 * Retry an RPC call while the server part is still registering its RPC port.
 *
 * Right after a session/location boots the plugin, calls fail with
 * `rpc.unavailable` for a short window. The handler never ran in that case, so
 * retrying (including a start command) is safe. Other errors are not retried.
 */
async function withRetry<T>(call: () => Promise<T>): Promise<T> {
  const delays = [200, 400, 800, 1600]
  for (let attempt = 0; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      const delay = delays[attempt]
      if (!isRpcUnavailable(error) || delay === undefined) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/**
 * Terminal UI part.
 *
 * It adds `/persistent` completion, Alt+P / Alt+S / Alt+C shortcuts while a run is active, and a
 * compact live status line above the composer. It talks to the server part only through the plugin
 * RPC, so it works against a local or a remote server.
 */
export function createTuiPlugin(): Plugin.Definition {
  return {
    id: "opencode.persistent.tui",
    setup(context: Context) {
      const client = () =>
        context.client.rpc(PersistentRpc as never) as unknown as {
          get: (input: { sessionID: string }) => Promise<{ run: RunSummary | null }>
          command: (input: { sessionID: string; text: string }) => Promise<{ ok: boolean; message: string }>
        }
      const [runs, setRuns] = createSignal<Record<string, RunSummary>>({})
      const inflight = new Map<string, Promise<void>>()
      const lastAttempt = new Map<string, number>()

      const refresh = (sessionID: string, force = false): Promise<void> => {
        const pending = inflight.get(sessionID)
        if (pending) return pending
        if (!force && Date.now() - (lastAttempt.get(sessionID) ?? 0) < 1500) return Promise.resolve()
        lastAttempt.set(sessionID, Date.now())
        const task = (async () => {
          try {
            const result = await withRetry(() => client().get({ sessionID }))
            const run = (result as { run?: RunSummary | null } | null)?.run
            setRuns((current) => ({ ...current, [sessionID]: run ?? {} }))
          } catch {
            // The server part may still be loading; the slot stays hidden and the next
            // trigger (render, event or command) retries the refresh.
          } finally {
            inflight.delete(sessionID)
          }
        })()
        inflight.set(sessionID, task)
        return task
      }

      const runCommand = async (sessionID: string, text: string) => {
        try {
          const result = await withRetry(() => client().command({ sessionID, text }))
          const ok = (result as { ok?: unknown } | null)?.ok === true
          const message =
            typeof (result as { message?: unknown } | null)?.message === "string"
              ? (result as { message: string }).message
              : ok
                ? "ok"
                : "failed"
          const first = message.split("\n")[0] ?? (ok ? "ok" : "failed")
          context.ui.toast.show({
            title: "Persistent Mode",
            message: first,
            variant: ok ? "success" : "error",
            duration: 5_000,
          })
          if (message.includes("\n"))
            await context.ui.dialog.alert({ title: "Persistent Mode", message })
          await refresh(sessionID, true)
        } catch (error) {
          context.ui.toast.show({
            title: "Persistent Mode",
            message: isRpcUnavailable(error)
              ? "Persistent Mode is still starting on the server — try again in a moment."
              : errorMessage(error),
            variant: "error",
          })
        }
      }

      const focusedSession = (): string | undefined => {
        try {
          const current = context.ui.router.current()
          return current.type === "session" ? (current as { sessionID: string }).sessionID : undefined
        } catch {
          return undefined
        }
      }

      const createAndOpenSession = async (): Promise<string | undefined> => {
        try {
          const created = await (
            context.client as unknown as {
              session: {
                create: (input: { readonly title?: string }) => Promise<{ id?: unknown; data?: { id?: unknown } }>
              }
            }
          ).session.create({ title: "Persistent session" })
          const sessionID = typeof created?.id === "string" ? created.id : created?.data?.id
          if (typeof sessionID !== "string" || sessionID === "") return undefined
          context.ui.router.navigate({ type: "session", sessionID })
          return sessionID
        } catch {
          return undefined
        }
      }

      // Slash command: the raw arguments go to the server-side parser, which owns the syntax.
      context.keymap.layer(() => ({
        mode: "global",
        priority: 5,
        commands: [
          {
            id: "persistent.command",
            title: "Persistent Mode",
            group: "Persistent",
            slash: { name: "persistent", arguments: true },
            palette: true,
            run: async (input) => {
              const text = commandText(input)
              let sessionID = focusedSession()
              // From the home screen there is no session yet: starting a run creates (and
              // opens) one instead of dead-ending on "open a session first".
              if (!sessionID && isStartText(text)) sessionID = await createAndOpenSession()
              if (!sessionID) {
                context.ui.toast.show({
                  title: "Persistent Mode",
                  message:
                    "No session is open. Send any message to start a session, or run /persistent <objective> and one will be created for you.",
                  variant: "error",
                })
                return
              }
              await runCommand(sessionID, text)
            },
          },
        ],
      }))

      // A live status line above the composer, only while a run exists for that session.
      context.ui.slot({
        append: "session.composer.top",
        render: ({ sessionID }) => {
          if (!Object.prototype.hasOwnProperty.call(runs(), sessionID)) void refresh(sessionID)
          const run = () => runs()[sessionID]
          if (!run()?.state) return <box height={0} />
          const contract = run() as RunSummary
          const state = String(contract.state)
          const terminal = state === "COMPLETED" || state === "CANCELLED"
          let details = state
          try {
            details = renderCompact(contract as unknown as GoalContract).replace(/^∞ /, "")
          } catch {
            details = state
          }
          return (
            <box flexDirection="column" paddingLeft={1} paddingRight={1}>
              <box flexDirection="row" gap={1}>
                <text fg={context.theme.text.accent} bold>
                  ∞ Persistent
                </text>
                <text fg={context.theme.text.base}>{details}</text>
              </box>
              <text fg={context.theme.text.muted} wrap="none">
                {contract.objective?.current ?? ""}
              </text>
              {!terminal ? (
                <text fg={context.theme.text.muted} dim>
                  Alt+P pause · Alt+S status · Alt+C cancel · /persistent help
                </text>
              ) : null}
            </box>
          )
        },
      })

      // Alt+<key> acts only while a persistent run is active in the focused session, so ordinary
      // typing is never captured.
      context.keymap.layer(() => {
        const sessionID = focusedSession()
        const active = sessionID !== undefined && (runs()[sessionID]?.state ?? "") !== ""
        return {
          mode: "global",
          priority: 20,
          enabled: active,
          commands: [
            { id: "persistent.pause", bind: "alt+p", title: "Pause persistent run", group: "Persistent", enabled: active, run: () => void runCommand(sessionID!, "pause") },
            { id: "persistent.status", bind: "alt+s", title: "Persistent status", group: "Persistent", enabled: active, run: () => void runCommand(sessionID!, "status") },
            { id: "persistent.cancel", bind: "alt+c", title: "Cancel persistent run", group: "Persistent", enabled: active, run: () => void runCommand(sessionID!, "cancel") },
          ],
        }
      })

      // Keep the status fresh from server-published changes, session switches and settled executions.
      const stop = context.data.listen(({ details }) => {
        if (details === null || typeof details !== "object") return
        const record = details as unknown as Record<string, unknown>
        if (record["type"] === "rpc.opencode.persistent.changed") {
          const data = (record["data"] ?? {}) as { sessionID?: string; run?: RunSummary | null }
          if (data.sessionID) setRuns((current) => ({ ...current, [data.sessionID!]: data.run ?? {} }))
          return
        }
        const sessionID = eventSessionID(record)
        if (!sessionID) return
        if (
          record["type"] === "session.execution.succeeded" ||
          record["type"] === "session.execution.failed" ||
          record["type"] === "tui.session.select" ||
          record["type"] === "session.created"
        ) {
          void refresh(sessionID, true)
        }
      })

      const initial = focusedSession()
      if (initial) void refresh(initial)

      onCleanup(() => stop())
      return () => stop()
    },
  }
}

export default createTuiPlugin()
