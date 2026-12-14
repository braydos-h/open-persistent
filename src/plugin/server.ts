import type { Plugin } from "@opencode/plugin"
import type { BackgroundWork } from "../core/ports.js"
import { PersistentController } from "../core/controller.js"
import { RunStore } from "../persistence/store.js"
import { systemClock } from "../core/clock.js"
import { errorMessage } from "../core/errors.js"
import { renderGoalContext } from "../context/checkpoint.js"
import { escape, goalInSystem, goalReminder, objectiveBlock, objectiveVisible } from "../context/prompts.js"
import { INSTRUCTION_KEY } from "../core/continuation.js"
import type { GoalContract } from "../core/types.js"
import { OpenCodePluginAdapter, mapEvent, type RawEvent } from "../adapters/opencode/plugin-adapter.js"
import { NodeCommandRunner, NodeFileSystem } from "../adapters/opencode/process.js"
import { parseCommand, HELP } from "./command.js"
import { PersistentRpc, renderHistory, renderStatus } from "./rpc.js"

type Ctx = Parameters<Plugin.Plugin["setup"]>[0]
type Cleanup = () => void | Promise<void>

export const PLUGIN_ID = "opencode.persistent"

/** Minimum OpenCode release with the `experimental.idle` session hook and instruction entries. */
export const MIN_VERSION = { major: 2, minor: 4 } as const

export function parseVersion(version: string): { major: number; minor: number; patch: number } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function isSupportedVersion(version: string): boolean {
  const parsed = parseVersion(version)
  if (!parsed) return false
  if (parsed.major > MIN_VERSION.major) return true
  if (parsed.major < MIN_VERSION.major) return false
  return parsed.minor >= MIN_VERSION.minor
}

function backgroundWork(background: unknown): BackgroundWork[] {
  if (!Array.isArray(background)) return []
  const out: BackgroundWork[] = []
  for (const item of background) {
    if (typeof item !== "object" || item === null) continue
    const value = item as Record<string, unknown>
    const kind = value["kind"]
    const sessionID = value["sessionID"]
    if (typeof sessionID !== "string") continue
    if (kind === "shell" && typeof value["shellID"] === "string")
      out.push({ kind: "shell", sessionID, id: value["shellID"], ...(typeof value["command"] === "string" ? { description: value["command"] } : {}) })
    else if (kind === "subagent" && typeof value["childSessionID"] === "string")
      out.push({ kind: "subagent", sessionID, id: value["childSessionID"], ...(typeof value["description"] === "string" ? { description: value["description"] } : {}) })
    else if (kind === "codemode" && typeof value["jobID"] === "string")
      out.push({ kind: "codemode", sessionID, id: value["jobID"] })
    else if (kind === "image" && typeof value["path"] === "string") out.push({ kind: "image", sessionID, id: value["path"] })
    else if (kind === "video" && typeof value["path"] === "string") out.push({ kind: "video", sessionID, id: value["path"] })
  }
  return out
}

function messageOf(error: unknown): string {
  return errorMessage(error)
}

/**
 * The server part of the plugin.
 *
 * It wires the persistent controller to OpenCode's documented hooks and APIs, and never throws
 * from setup: an unsupported host or a broken extension point must leave ordinary sessions working.
 */
export function createPlugin(): Plugin.Plugin {
  return {
    id: PLUGIN_ID,
    async setup(ctx: Ctx): Promise<Cleanup> {
      const log = (message: string, data?: Record<string, unknown>) => {
        try {
          console.error(`[persistent] ${message}`, data ?? {})
        } catch {
          // Logging must never break the host.
        }
      }

      if (!isSupportedVersion(ctx.app.version)) {
        log(
          `OpenCode ${ctx.app.version} is not supported; Persistent Mode needs ${MIN_VERSION.major}.${MIN_VERSION.minor}.0 or newer. The plugin stays loaded but idle.`,
        )
        return () => {}
      }

      const clock = systemClock()
      const host = new OpenCodePluginAdapter(ctx, log)
      const store = new RunStore(ctx.storage as never)
      const commands = new NodeCommandRunner(undefined, log)
      const fs = new NodeFileSystem()
      const configuredLease = Number(process.env["OPENCODE_PERSISTENT_LEASE_MS"])
      const leaseMs = Number.isFinite(configuredLease) && configuredLease >= 1_000 ? configuredLease : undefined
      const cleanups: Cleanup[] = []
      let rpc: { events: { emit: (...args: never[]) => Promise<void> } } | undefined

      let controller: PersistentController
      try {
        controller = new PersistentController({
          host,
          store,
          clock,
          fs,
          commands,
          ...(leaseMs === undefined ? {} : { leaseMs }),
          log,
          onChange: (contract) => {
            void rpc?.events
              .emit("changed" as never, { sessionID: contract.sessionID, run: contract } as never)
              .catch((error: unknown) => log("could not publish a status change", { error: messageOf(error) }))
          },
        })
      } catch (error) {
        log("could not create the persistent controller", { error: messageOf(error) })
        return () => {}
      }
      cleanups.push(() => controller.dispose())

      // --- hooks -------------------------------------------------------------------------

      try {
        const registration = await ctx.session.hook("experimental.idle", async (event) => {
          try {
            const outcome = await controller.handleIdle(event.sessionID, backgroundWork(event.background))
            if (outcome.action !== "none") log("idle boundary", { sessionID: event.sessionID, action: outcome.action, reason: outcome.reason })
          } catch (error) {
            log("idle boundary failed", { sessionID: event.sessionID, error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch (error) {
        log("this host does not expose the experimental.idle hook; Persistent Mode cannot continue runs autonomously", {
          error: messageOf(error),
        })
        return async () => {
          await Promise.all(cleanups.map((cleanup) => Promise.resolve(cleanup())))
        }
      }

      try {
        const registration = await ctx.session.hook("prompt", async (event) => {
          try {
            const run = await controller.status(event.sessionID)
            if (!run || run.state === "CANCELLED" || run.state === "COMPLETED") return
            // A message the user sends while a run is active steers it.
            await controller.steer(event.sessionID, event.prompt.text ?? "", event.messageID)
            event.delivery = "steer"
          } catch (error) {
            log("could not record steering", { error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch (error) {
        log("prompt hook unavailable; steering will fall back to inbox events", { error: messageOf(error) })
      }

      // Re-introduce the goal after compaction when instruction entries are not available.
      try {
        const registration = await ctx.session.hook("context", async (event) => {
          try {
            const run = await controller.status(event.sessionID)
            if (!run || (run.state !== "RUNNING" && run.state !== "VERIFYING" && run.state !== "RETRYING" && run.state !== "PLANNING")) return
            const block = objectiveBlock(run.objective.current)
            // The durable instruction entry is the primary mechanism; the message fallback only
            // runs when the host could not store it.
            if (goalInSystem(event.system, INSTRUCTION_KEY, block)) return
            if (objectiveVisible(event.messages, block)) return
            // Insert after the compaction summary, never at the tail: the tail carries the cache point.
            const reminder = goalReminder(run.objective.current)
            const at = Math.min(1, event.messages.length)
            event.messages.splice(at, 0, {
              role: "user",
              content: [{ type: "text", text: reminder }],
            } as never)
          } catch (error) {
            log("could not re-introduce the goal", { error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch {
        // Context hooks are best-effort; the instruction entry is the primary mechanism.
      }

      // --- events ------------------------------------------------------------------------

      const abort = new AbortController()
      cleanups.push(() => abort.abort())
      const eventTypes = [
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.step.ended",
        "permission.asked",
        "permission.replied",
        "session.deleted",
        "session.created",
        "session.compaction.ended",
        "session.inbox.enqueued",
        "session.inbox.delivered",
        "session.inbox.cancelled",
        "experimental.mcp.event",
        "rpc.opencode.goal.changed",
      ] as const

      const listen = async () => {
        let attempt = 0
        while (!abort.signal.aborted) {
          try {
            for await (const event of ctx.event.subscribe({ types: eventTypes as never, signal: abort.signal })) {
              attempt = 0
              const raw = event as unknown as RawEvent
              const mapped = mapEvent(raw)
              if (!mapped) continue
              if (mapped.type === "inbox.enqueued") host.noteInbox(mapped.sessionID, mapped.inboxID, "enqueued")
              if (mapped.type === "inbox.delivered") host.noteInbox(mapped.sessionID, mapped.inboxID, "settled")
              try {
                await controller.handleEvent(mapped)
              } catch (error) {
                log("event handling failed", { type: raw.type, error: messageOf(error) })
              }
            }
          } catch (error) {
            if (abort.signal.aborted) return
            log("event stream ended; reconnecting", { error: messageOf(error) })
          }
          if (abort.signal.aborted) return
          attempt++
          await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 500 * 2 ** attempt)))
        }
      }
      void listen()

      // --- command -----------------------------------------------------------------------

      const dispatch = async (sessionID: string, text: string) => {
        const parsed = parseCommand(text, { now: clock.now() })
        switch (parsed.kind) {
          case "help":
            return { ok: true, message: HELP }
          case "status": {
            const run = await controller.status(sessionID)
            if (!run) return { ok: true, message: "No persistent run for this session.\n\nStart one with:\n/persistent <objective>" }
            return { ok: true, message: renderStatus(run, clock.now()) }
          }
          case "pause":
            return controller.pause(sessionID)
          case "resume":
            return controller.resume(sessionID)
          case "cancel":
            return controller.cancel(sessionID)
          case "edit":
            if (!parsed.text) return { ok: false, message: "Usage: /persistent edit <objective>" }
            return controller.edit(sessionID, parsed.text)
          case "steer":
            if (!parsed.text) return { ok: false, message: "Usage: /persistent steer <instruction>" }
            return controller.steer(sessionID, parsed.text)
          case "budget": {
            if (Object.keys(parsed.values).length === 0) return { ok: false, message: "Usage: /persistent budget maxIterations=200" }
            return controller.budget(sessionID, parsed.values as never)
          }
          case "history":
            return { ok: true, message: renderHistory(await controller.history(sessionID, parsed.limit)) }
          case "checkpoint": {
            const result = await controller.checkpoint(sessionID)
            return { ok: result.ok, message: result.ok ? result.message : result.message }
          }
          case "start": {
            if (!parsed.options.objective) return { ok: false, message: HELP }
            return controller.start(sessionID, parsed.options)
          }
        }
      }

      try {
        const registration = await ctx.command.transform((editor) => {
          editor.add({
            name: "persistent",
            description: "keep working toward an objective until it is verified [status|pause|resume|cancel|edit|steer|budget|history|checkpoint]",
            execute: async (input) => {
              const result = await dispatch(input.sessionID, input.prompt.text ?? "").catch((error: unknown) => ({
                ok: false,
                message: messageOf(error),
              }))
              // Successful starts, pauses and cancellations are silent (the kickoff or the status
              // change is visible in the session); informational replies are surfaced as a notice,
              // which costs no model call.
              if (!result.ok) throw new Error(result.message)
              if (
                result.message.startsWith("∞") ||
                result.message.startsWith("No persistent run") ||
                result.message.startsWith("Persistent Mode") ||
                result.message.startsWith("Checkpoints") ||
                result.message.startsWith("No checkpoints") ||
                result.message.startsWith("This session already") ||
                result.message.startsWith("Usage:")
              )
                throw new Error(result.message)
            },
          })
        })
        cleanups.push(() => registration.dispose())
      } catch (error) {
        log("could not register the /persistent command", { error: messageOf(error) })
      }

      // --- rpc ---------------------------------------------------------------------------

      try {
        const registration = await ctx.rpc.register(PersistentRpc as never, {
          get: async (input: never) => {
            const { sessionID } = input as { sessionID: string }
            const run = await validSession(ctx, sessionID) ? await controller.status(sessionID) : undefined
            return { run: run ?? null }
          },
          list: async () => ({ runs: (await controller.list()).map((run) => run as unknown as Record<string, unknown>) }),
          command: async (input: never) => {
            const { sessionID, text } = input as { sessionID: string; text: string }
            if (!(await validSession(ctx, sessionID))) return { ok: false, message: "Unknown session for this project." }
            try {
              return await dispatch(sessionID, text)
            } catch (error) {
              return { ok: false, message: messageOf(error) }
            }
          },
          history: async (input: never) => {
            const { sessionID, limit } = input as { sessionID: string; limit?: number }
            return { checkpoints: (await controller.history(sessionID, limit ?? 10)) as unknown as Record<string, unknown>[] }
          },
          wake: async (input: never) => {
            const { sessionID, reason } = input as { sessionID: string; reason: string }
            const run = await controller.status(sessionID)
            if (!run) return { ok: false, message: "No persistent run for this session." }
            if (run.state !== "RESTING") return { ok: false, message: `The run is ${run.state}, not resting.` }
            const outcome = await controller.engine.wake(run.runID, reason, "")
            return { ok: outcome.action === "admitted", message: outcome.reason }
          },
        } as never)
        rpc = registration as never
        cleanups.push(() => registration.dispose())
      } catch (error) {
        log("could not register the persistent RPC", { error: messageOf(error) })
      }

      // --- recovery ----------------------------------------------------------------------

      try {
        await controller.recover()
      } catch (error) {
        log("recovery failed; runs stay paused until the user resumes them", { error: messageOf(error) })
      }
      controller.startHeartbeat()

      log(`loaded for ${ctx.location.directory} (OpenCode ${ctx.app.version})`)

      return async () => {
        await Promise.all(cleanups.map((cleanup) => Promise.resolve(cleanup())))
      }
    },
  }
}

/** Reject RPC calls that target a session outside this project, preventing cross-session leakage. */
async function validSession(ctx: Ctx, sessionID: string): Promise<boolean> {
  try {
    const session = await ctx.session.get({ sessionID: sessionID as never })
    return session.projectID === ctx.location.project.id
  } catch {
    return false
  }
}

/** Exposed for tests: the goal context a run keeps outside the conversation. */
export function goalContext(run: GoalContract): string {
  return renderGoalContext(run)
}

export { escape, INSTRUCTION_KEY }
