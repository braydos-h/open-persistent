import type { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"
import { PersistentRpc, renderCompact, stateLabel } from "./plugin/rpc.js"
import { formatDuration, formatNumber } from "./budgets/accounting.js"
import { errorMessage, isRpcUnavailable } from "./core/errors.js"
import type { GoalContract } from "./core/types.js"

type Context = Parameters<Plugin.Definition["setup"]>[0]

/** The subset of a run the TUI needs. Kept structural so the slot survives schema additions. */
interface RunSummary {
  readonly runID?: string
  readonly state?: string
  readonly enabled?: boolean
  readonly objective?: { readonly current?: string }
  readonly iteration?: number
  readonly createdAt?: number
  readonly updatedAt?: number
  readonly usage?: {
    readonly totalTokens?: number
    readonly costKnown?: boolean
    readonly costUsd?: number
    readonly activeTimeMs?: number
    readonly inputTokens?: number
    readonly outputTokens?: number
  }
  readonly budgets?: { readonly maxTotalTokens?: number; readonly maxIterations?: number }
  readonly criteria?: readonly { readonly required?: boolean; readonly status?: string }[]
  readonly tasks?: readonly { readonly id?: string; readonly title?: string; readonly status?: string }[]
  readonly plan?: { readonly activeTaskID?: string }
  readonly subagents?: readonly { readonly status?: string }[]
  readonly verificationResults?: readonly { readonly checks?: readonly { readonly status?: string; readonly required?: boolean }[] }[]
  readonly waits?: readonly {
    readonly kind?: string
    readonly reason?: string
    readonly at?: number
    readonly nextAt?: number
  }[]
  readonly notifications?: readonly { readonly kind?: string; readonly message?: string; readonly acknowledged?: boolean }[]
  readonly approvals?: readonly { readonly action?: string; readonly resources?: readonly string[] }[]
  readonly stopReason?: { readonly code?: string; readonly message?: string }
}

/** Bare control words: `/persistent status` and friends act on an existing session, never create one. */
const CONTROL_WORDS = new Set([
  "status",
  "pause",
  "resume",
  "continue",
  "cancel",
  "stop",
  "abort",
  "emergency",
  "clear",
  "reset",
  "restart",
  "verify",
  "plan",
  "tasks",
  "pending",
  "completed",
  "blocked",
  "blockers",
  "export",
  "report",
  "logs",
  "notifications",
  "settings",
  "on",
  "enable",
  "off",
  "disable",
  "help",
  "?",
  "history",
  "checkpoint",
  "edit",
  "steer",
  "priority",
  "urgent",
  "queue",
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

function nextWakeText(run: RunSummary): string | undefined {
  const wait = run.waits?.[0]
  if (!wait) return undefined
  const due = [wait.at, wait.nextAt].filter((value): value is number => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b)[0]
  if (due !== undefined) return `${new Date(due).toISOString()}${wait.reason ? ` — ${wait.reason}` : ""}`
  return wait.reason ?? "waiting for an external event"
}

/**
 * Terminal UI part.
 *
 * It adds `/persistent` (and `/goal` alias) completion, Alt+P / Alt+R / Alt+S / Alt+C / Alt+D /
 * Alt+E / Alt+V shortcuts (Alt+, opens settings), a live status line with expandable details above
 * the composer and attention notifications. It talks to the server part only through the plugin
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
          report?: (input: { sessionID: string }) => Promise<{ report: string }>
        }
      const [runs, setRuns] = createSignal<Record<string, RunSummary>>({})
      const [expanded, setExpanded] = createSignal(false)
      const [now, setNow] = createSignal(Date.now())
      const inflight = new Map<string, Promise<void>>()
      const lastAttempt = new Map<string, number>()
      const lastNotified = new Map<string, string>()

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

      const notify = (run: RunSummary) => {
        if (run.state === undefined) return
        const key = `${run.runID ?? ""}:${run.state}:${run.approvals?.length ?? 0}`
        if (lastNotified.get(run.runID ?? run.objective?.current ?? "") === key) return
        lastNotified.set(run.runID ?? run.objective?.current ?? "", key)
        let title: string | undefined
        let message = ""
        let variant: "info" | "success" | "warning" | "error" = "info"
        if (run.state === "COMPLETED") {
          title = "Persistent run completed"
          message = run.stopReason?.message ?? "The objective was verified complete."
          variant = "success"
        } else if (run.state === "FAILED") {
          title = "Persistent run failed"
          message = run.stopReason?.message ?? "The run failed and needs attention."
          variant = "error"
        } else if (run.state === "BLOCKED" || run.state === "WAITING_FOR_APPROVAL" || run.state === "WAITING_FOR_USER") {
          title = run.state === "BLOCKED" ? "Persistent run blocked" : "Persistent run needs you"
          message = run.approvals?.[0]?.action
            ? `Permission requested: ${run.approvals[0].action}`
            : run.stopReason?.message ?? "The run is waiting for your input."
          variant = "warning"
        } else if (run.state === "PAUSED" && run.stopReason?.code === "budget_exhausted") {
          title = "Persistent budget exhausted"
          message = run.stopReason.message ?? "Extend the budget to continue."
          variant = "warning"
        }
        if (!title) return
        context.ui.toast.show({ title, message, variant, duration: 7_000, ...(run.runID ? {} : {}) })
        try {
          void context.attention?.notify?.({
            title,
            message,
            notification: true,
            sound: run.state === "COMPLETED" ? { name: "done" } : run.state === "FAILED" ? { name: "error" } : { name: "question" },
          })
        } catch {
          // Attention notifications are optional.
        }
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

      // Persistent settings panel: control the active run and toggle details without leaving the TUI.
      const openSettings = async (sessionID: string | undefined) => {
        if (!sessionID) {
          context.ui.toast.show({ title: "Persistent Mode", message: "No session is open.", variant: "error" })
          return
        }
        const dialog = context.ui.dialog as unknown as {
          select?: <T>(options: {
            title: string
            options: readonly { title: string; value: T; description?: string }[]
          }) => Promise<T | undefined>
        }
        if (typeof dialog.select !== "function") {
          await runCommand(sessionID, "settings")
          return
        }
        const choice = await dialog.select<string>({
          title: "Persistent Mode settings",
          options: [
            { title: expanded() ? "Hide execution details" : "Show execution details", value: "details", description: "Toggle the expanded status line" },
            { title: "Pause", value: "pause", description: "Immediately pause execution" },
            { title: "Resume", value: "resume", description: "Resume a paused run" },
            { title: "Stop", value: "cancel", description: "Cancel the run" },
            { title: "Edit goal", value: "edit", description: "Change the objective" },
            { title: "Verify now", value: "verify", description: "Run deterministic verification" },
            { title: "Show full status", value: "status", description: "Open the full status panel" },
            { title: "Export report", value: "export", description: "Show the execution report" },
          ],
        })
        if (!choice) return
        if (choice === "details") {
          setExpanded((value) => !value)
          return
        }
        if (choice === "edit") {
          const prompt = context.ui.dialog as unknown as { prompt?: (input: { title: string; description?: string; placeholder?: string }) => Promise<string | undefined> }
          if (typeof prompt.prompt === "function") {
            const next = await prompt.prompt({ title: "Edit persistent objective", placeholder: "New objective" })
            if (next && next.trim()) await runCommand(sessionID, `edit ${next.trim()}`)
          } else await runCommand(sessionID, "edit")
          return
        }
        await runCommand(sessionID, choice)
      }

      // Slash command + /goal alias: the raw arguments go to the server-side parser, which owns the syntax.
      context.keymap.layer(() => ({
        mode: "global",
        priority: 5,
        commands: [
          {
            id: "persistent.command",
            title: "Persistent Mode",
            group: "Persistent",
            slash: { name: "persistent", aliases: ["goal"], arguments: true },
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
              if (text.trim().toLowerCase() === "settings") {
                await openSettings(sessionID)
                return
              }
              await runCommand(sessionID, text)
            },
          },
          {
            id: "persistent.settings",
            title: "Persistent Mode settings panel",
            group: "Persistent",
            bind: "alt+,",
            palette: true,
            run: async () => {
              await openSettings(focusedSession())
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
          const resting = state === "RESTING"
          const terminal = state === "COMPLETED" || state === "CANCELLED"
          let details = stateLabel(state)
          try {
            details = renderCompact(contract as unknown as GoalContract).replace(/^∞ /, "")
          } catch {
            details = state
          }
          const elapsed = contract.createdAt ? formatDuration(Math.max(0, now() - contract.createdAt)) : undefined
          const activeAgents = (contract.subagents ?? []).filter((item) => item.status === "running" || item.status === "pending").length
          const activeTask = contract.plan?.activeTaskID
            ? contract.tasks?.find((task) => task.id === contract.plan?.activeTaskID)
            : undefined
          const required = (contract.criteria ?? []).filter((criterion) => criterion.required)
          const met = required.filter((criterion) => criterion.status === "met").length
          const checks = contract.verificationResults?.at(-1)?.checks ?? []
          const checksPassed = checks.filter((check) => check.status === "pass").length
          const blocked = (contract.tasks ?? []).filter((task) => task.status === "blocked").length
          const waiting = nextWakeText(contract)
          const pendingNotification = (contract.notifications ?? []).find((item) => !item.acknowledged)
          return (
            <box flexDirection="column" paddingLeft={1} paddingRight={1}>
              <box flexDirection="row" gap={1}>
                <text fg={context.theme.text.accent} bold>
                  {resting ? "∞ Resting" : "∞ Persistent"}
                </text>
                <text fg={context.theme.text.base}>{details}</text>
                {elapsed ? <text fg={context.theme.text.muted}>{elapsed}</text> : null}
              </box>
              <text fg={context.theme.text.muted} wrap="none">
                {contract.objective?.current ?? ""}
              </text>
              {expanded() ? (
                <box flexDirection="column">
                  {activeTask ? (
                    <text fg={context.theme.text.base} wrap="none">
                      Phase: {stateLabel(state)} · Current: {activeTask.title}
                    </text>
                  ) : (
                    <text fg={context.theme.text.base} wrap="none">
                      Phase: {stateLabel(state)}
                    </text>
                  )}
                  <text fg={context.theme.text.muted} wrap="none">
                    Tasks {contract.tasks?.filter((task) => task.status === "completed").length ?? 0}/
                    {contract.tasks?.length ?? 0} · Remaining{" "}
                    {(contract.tasks ?? []).filter((task) => task.status !== "completed" && task.status !== "cancelled").length} · Agents{" "}
                    {activeAgents} · Criteria {met}/{required.length} · Checks {checksPassed}/{checks.length}
                  </text>
                  <text fg={context.theme.text.muted} wrap="none">
                    Iterations {contract.iteration ?? 0}/{contract.budgets?.maxIterations ?? "?"} · Tokens{" "}
                    {formatNumber(contract.usage?.totalTokens ?? 0)} · Cost{" "}
                    {contract.usage?.costKnown ? `$${(contract.usage?.costUsd ?? 0).toFixed(2)}` : "unknown"}
                    {contract.usage?.activeTimeMs ? ` · Active ${formatDuration(contract.usage.activeTimeMs)}` : ""}
                  </text>
                  {waiting ? (
                    <text fg={context.theme.text.muted} wrap="none">
                      Next wake: {waiting}
                    </text>
                  ) : null}
                  {blocked > 0 || pendingNotification || (contract.approvals?.length ?? 0) > 0 ? (
                    <text fg={context.theme.text.accent} wrap="none">
                      {blocked > 0 ? `Blockers: ${blocked}. ` : ""}
                      {contract.approvals?.length ? `Permission pending: ${contract.approvals[0]?.action}. ` : ""}
                      {pendingNotification ? `${pendingNotification.kind}: ${pendingNotification.message}` : ""}
                    </text>
                  ) : null}
                </box>
              ) : null}
              {!terminal ? (
                <text fg={context.theme.text.muted} dim>
                  Alt+P pause · Alt+R resume · Alt+S status · Alt+C cancel · Alt+D details · Alt+, settings · /persistent help
                </text>
              ) : null}
            </box>
          )
        },
      })

      // Alt+<key> acts only while a persistent run exists in the focused session, so ordinary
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
            { id: "persistent.resume", bind: "alt+r", title: "Resume persistent run", group: "Persistent", enabled: active, run: () => void runCommand(sessionID!, "resume") },
            { id: "persistent.status", bind: "alt+s", title: "Persistent status", group: "Persistent", enabled: active, run: () => void runCommand(sessionID!, "status") },
            { id: "persistent.cancel", bind: "alt+c", title: "Cancel persistent run", group: "Persistent", enabled: active, run: () => void runCommand(sessionID!, "cancel") },
            {
              id: "persistent.details",
              bind: "alt+d",
              title: "Toggle persistent execution details",
              group: "Persistent",
              enabled: active,
              run: () => {
                setExpanded((value) => !value)
              },
            },
            {
              id: "persistent.verify",
              bind: "alt+v",
              title: "Verify persistent run now",
              group: "Persistent",
              enabled: active,
              run: () => void runCommand(sessionID!, "verify"),
            },
            {
              id: "persistent.edit",
              bind: "alt+e",
              title: "Edit persistent objective",
              group: "Persistent",
              enabled: active,
              run: async () => {
                const dialog = context.ui.dialog as unknown as { prompt?: (input: { title: string; placeholder?: string }) => Promise<string | undefined> }
                if (typeof dialog.prompt === "function") {
                  const next = await dialog.prompt({ title: "Edit persistent objective", placeholder: "New objective" })
                  if (next && next.trim()) await runCommand(sessionID!, `edit ${next.trim()}`)
                } else {
                  await runCommand(sessionID!, "status")
                }
              },
            },
            {
              id: "persistent.settings",
              bind: "alt+,",
              title: "Persistent mode settings",
              group: "Persistent",
              enabled: active,
              run: () => void openSettings(sessionID!),
            },
          ],
        }
      })

      // Keep the status fresh from server-published changes, session switches and settled executions.
      const stop = context.data.listen(({ details }) => {
        if (details === null || typeof details !== "object") return
        const record = details as unknown as Record<string, unknown>
        if (record["type"] === "rpc.opencode.persistent.changed") {
          const data = (record["data"] ?? {}) as { sessionID?: string; run?: RunSummary | null }
          if (data.sessionID) {
            setRuns((current) => {
              const previous = current[data.sessionID!]
              const next = data.run ?? {}
              if ((next as RunSummary).state && (previous?.state !== next.state || next.runID)) notify(next as RunSummary)
              return { ...current, [data.sessionID!]: next }
            })
          }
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

      // Lightweight elapsed-time ticker; unref'd when the runtime supports it so it never keeps a test
      // or CLI process alive, and cleared with the plugin lifecycle.
      const ticker = setInterval(() => setNow(Date.now()), 1_000)
      if (typeof (ticker as { unref?: () => void }).unref === "function") (ticker as { unref: () => void }).unref()

      onCleanup(() => {
        stop()
        clearInterval(ticker)
      })
      return () => {
        stop()
        clearInterval(ticker)
      }
    },
  }
}

export default createTuiPlugin()
