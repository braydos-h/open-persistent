import type { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"
import { PersistentRpc, renderCompact } from "./plugin/rpc.js"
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

      const refresh = async (sessionID: string) => {
        try {
          const result = await client().get({ sessionID })
          setRuns((current) => ({ ...current, [sessionID]: result.run ?? {} }))
        } catch {
          // The server part may not be loaded; the slot simply stays hidden.
        }
      }

      const runCommand = async (sessionID: string, text: string) => {
        try {
          const result = await client().command({ sessionID, text })
          const first = result.message.split("\n")[0] ?? (result.ok ? "ok" : "failed")
          context.ui.toast.show({
            title: "Persistent Mode",
            message: first,
            variant: result.ok ? "success" : "error",
            duration: 5_000,
          })
          if (result.message.includes("\n"))
            await context.ui.dialog.alert({ title: "Persistent Mode", message: result.message })
          await refresh(sessionID)
        } catch (error) {
          context.ui.toast.show({
            title: "Persistent Mode",
            message: error instanceof Error ? error.message : String(error),
            variant: "error",
          })
        }
      }

      const focusedSession = (): string | undefined => {
        const current = context.ui.router.current()
        return current.type === "session" ? (current as { sessionID: string }).sessionID : undefined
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
              const sessionID = focusedSession()
              if (!sessionID) {
                context.ui.toast.show({ title: "Persistent Mode", message: "Open a session first.", variant: "error" })
                return
              }
              await runCommand(sessionID, input ?? "")
            },
          },
        ],
      }))

      // A live status line above the composer, only while a run exists for that session.
      context.ui.slot({
        append: "session.composer.top",
        render: ({ sessionID }) => {
          const run = () => runs()[sessionID]
          if (!run()?.state) return <box height={0} />
          void refresh(sessionID)
          const contract = run() as RunSummary
          const state = String(contract.state)
          const terminal = state === "COMPLETED" || state === "CANCELLED"
          const details = renderCompact(contract as unknown as GoalContract).replace(/^∞ /, "")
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

      // Keep the status fresh from server-published changes and from settled executions.
      const stop = context.data.listen(({ details }) => {
        if (details.type === "rpc.opencode.persistent.changed") {
          const data = details.data as { sessionID?: string; run?: RunSummary | null }
          if (data.sessionID) setRuns((current) => ({ ...current, [data.sessionID!]: data.run ?? {} }))
          return
        }
        if (details.type === "session.execution.succeeded" || details.type === "session.execution.failed") {
          const sessionID = (details.data as { sessionID?: string }).sessionID
          if (sessionID && runs()[sessionID]) void refresh(sessionID)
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
