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
import { HELP, parseCommand } from "./command.js"
import { PersistentRpc, renderHistory, renderStatus } from "./rpc.js"
import { configForReport, loadPersistentConfig } from "../config.js"
import { StructuredLogger } from "../telemetry/logger.js"
import { renderPlan } from "../goals/planner.js"
import { AGENT_ROLES, ROLE_PROFILES } from "../agents/coordinator.js"
import { hash } from "../progress/stagnation.js"
import { circuitBlocks, classifyFailure, refreshCircuit, retryDelayMs } from "../resources/retries.js"
import { isExplicitCancellation } from "../steering/feedback.js"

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

function renderInspect(contract: GoalContract, filter: "pending" | "completed" | "blocked" | "all"): string {
  const tasks =
    filter === "all"
      ? contract.tasks
      : filter === "pending"
        ? contract.tasks.filter((task) => task.status === "pending" || task.status === "in_progress")
        : contract.tasks.filter((task) => task.status === filter)
  if (tasks.length === 0) return `No ${filter === "all" ? "" : `${filter} `}tasks.`
  const lines = [`${filter === "all" ? "All" : filter[0]!.toUpperCase() + filter.slice(1)} tasks (${tasks.length}):`, ""]
  for (const task of tasks) {
    const deps = task.dependencies.length > 0 ? ` (after ${task.dependencies.join(", ")})` : ""
    lines.push(`- ${task.id} [${task.status}] p${task.priority} ${task.title}${deps}`)
  }
  return lines.join("\n")
}

function isInformational(message: string): boolean {
  // Multi-line output (status/help/plan/history/report/logs/settings) and "nothing to show"
  // replies are surfaced as a notice; short action confirmations (start/pause/resume/on/off/...)
  // leave the command successful.
  return (
    message.startsWith("∞") ||
    message.startsWith("No persistent run") ||
    message.startsWith("No saved execution state") ||
    message.startsWith("This session already") ||
    message.startsWith("Usage:") ||
    message.includes("\n")
  )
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

      const loadedConfig = loadPersistentConfig({
        directory: ctx.location.directory,
        env: process.env,
        explicit: ctx.options,
      })
      for (const warning of loadedConfig.warnings) log(warning)
      const config = loadedConfig.config
      const clock = systemClock()
      const telemetry = new StructuredLogger({
        level: config.logging.level,
        debug: config.logging.debug,
        file: config.logging.file,
        maxFileBytes: config.logging.maxBytes,
        backups: config.logging.backups,
        now: () => clock.now(),
        sinks: [
          (record) => {
            console.error(`[persistent] ${record.level} ${record.event}: ${record.message}`, record.data ?? {})
          },
        ],
      })
      const pluginLog = (message: string, data?: Record<string, unknown>) => telemetry.info("plugin", data, message)
      const host = new OpenCodePluginAdapter(ctx, pluginLog)
      const store = new RunStore(ctx.storage as never)
      const commands = new NodeCommandRunner(undefined, log)
      const fs = new NodeFileSystem()
      const configuredLease = Number(process.env["OPENCODE_PERSISTENT_LEASE_MS"])
      const leaseMs = Number.isFinite(configuredLease) && configuredLease >= 1_000 ? configuredLease : undefined
      const cleanups: Cleanup[] = []
      let rpc: { events: { emit: (...args: never[]) => Promise<void> } } | undefined
      let idleHookAvailable = true

      let controller: PersistentController
      try {
        controller = new PersistentController({
          host,
          store,
          clock,
          fs,
          commands,
          ...(leaseMs === undefined ? {} : { leaseMs }),
          config,
          telemetry,
          onChange: (contract) => {
            void rpc?.events
              .emit("changed" as never, { sessionID: contract.sessionID, run: contract } as never)
              .catch((error: unknown) => pluginLog("could not publish a status change", { error: messageOf(error) }))
          },
        })
      } catch (error) {
        pluginLog("could not create the persistent controller", { error: messageOf(error) })
        return () => {}
      }
      cleanups.push(() => controller.dispose())
      pluginLog("plugin initialized", {
        version: ctx.app.version,
        configSources: loadedConfig.sources,
        hooks: host.capabilities.hooks,
        config: configForReport(config),
      })

      // --- hooks -------------------------------------------------------------------------

      try {
        const registration = await ctx.session.hook("experimental.idle", async (event) => {
          try {
            const outcome = await controller.handleIdle(event.sessionID, backgroundWork(event.background))
            if (outcome.action !== "none") pluginLog("idle boundary", { sessionID: event.sessionID, action: outcome.action, reason: outcome.reason })
          } catch (error) {
            pluginLog("idle boundary failed", { sessionID: event.sessionID, error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch (error) {
        idleHookAvailable = false
        pluginLog("experimental.idle hook is unavailable; falling back to cross-turn continuation via execution events", {
          error: messageOf(error),
        })
      }

      try {
        const registration = await ctx.session.hook("prompt", async (event) => {
          try {
            const run = await controller.status(event.sessionID)
            if (!run || run.state === "CANCELLED" || run.state === "COMPLETED" || run.state === "DISABLED") return
            const text = event.prompt.text ?? ""
            // Explicit cancellation requests take effect immediately; ordinary messages never cancel.
            if (isExplicitCancellation(text)) {
              await controller.cancel(event.sessionID, text.trim())
              return
            }
            // A message the user sends while a run is active steers it.
            await controller.steer(event.sessionID, text, event.messageID)
            event.delivery = "steer"
          } catch (error) {
            pluginLog("could not record steering", { error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch (error) {
        pluginLog("prompt hook unavailable; steering will fall back to inbox events", { error: messageOf(error) })
      }

      // Re-introduce the goal after compaction when instruction entries are not available.
      try {
        const registration = await ctx.session.hook("context", async (event) => {
          try {
            const run = await controller.status(event.sessionID)
            if (!run || !["EXECUTING", "VERIFYING", "REVIEWING", "REFINING", "RETRYING", "PLANNING"].includes(run.state)) return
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
            pluginLog("could not re-introduce the goal", { error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch {
        // Context hooks are best-effort; the instruction entry is the primary mechanism.
      }

      // Re-assert durable instructions during compaction as well as on the ended event.
      try {
        const registration = await ctx.session.hook("compaction", async (event) => {
          try {
            const run = await controller.status(event.sessionID)
            if (!run || run.state === "CANCELLED") return
            await host.putInstructionEntry(event.sessionID, INSTRUCTION_KEY, renderGoalContext(run))
          } catch (error) {
            pluginLog("could not refresh goal instructions during compaction", { error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch {
        // Older hosts may not expose the compaction hook.
      }

      // Bounded management of provider retries for active runs.
      try {
        const registration = await ctx.session.hook("retry", async (event) => {
          try {
            const run = await controller.status(event.sessionID)
            if (!run || !["EXECUTING", "VERIFYING", "REVIEWING", "REFINING", "RETRYING", "PLANNING"].includes(run.state)) return
            const now = clock.now()
            const circuit = refreshCircuit(run.circuit, now)
            if (circuitBlocks(circuit, now)) {
              event.decision = { retry: false }
              return
            }
            const classification = classifyFailure(event.error)
            if (classification.kind === "permanent" || event.attempt > Math.max(1, run.budgets.maxRetries)) {
              event.decision = { retry: false }
              return
            }
            event.decision = {
              retry: true,
              delay: retryDelayMs(event.attempt - 1, run.budgets.retryBaseMs, run.budgets.retryMaxMs, classification.retryAfterMs),
            }
          } catch (error) {
            pluginLog("could not manage provider retry", { error: messageOf(error) })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch {
        // Retry hook is optional.
      }

      // Fix reasoning effort while a persistent run is active, where the model supports variants.
      const applyReasoningEffort = async (event: { readonly sessionID?: unknown; readonly kind?: string; model?: { variant?: string } }) => {
        try {
          if (event.kind && event.kind !== "primary") return
          const sessionID = typeof event.sessionID === "string" ? event.sessionID : undefined
          if (!sessionID || !event.model) return
          const run = await controller.status(sessionID)
          if (!run || run.state === "CANCELLED" || run.state === "COMPLETED" || run.state === "DISABLED") return
          if (run.reasoningEffort) event.model.variant = run.reasoningEffort
        } catch (error) {
          pluginLog("could not apply reasoning effort", { error: messageOf(error) })
        }
      }
      for (const hookName of ["experimental.model.resolve", "model.request"] as const) {
        try {
          const registration = await ctx.session.hook(hookName, applyReasoningEffort as never)
          cleanups.push(() => registration.dispose())
        } catch {
          // Model hooks are feature-detected and optional.
        }
      }

      // Audit and workspace-boundary guard for every autonomous tool call.
      try {
        const toolHooks = ctx.tool as unknown as {
          hook?: (name: string, callback: (event: Record<string, unknown>) => Promise<void> | void) => Promise<{ dispose(): Promise<void> | void }>
        }
        if (typeof toolHooks?.hook === "function") {
          const before = await toolHooks.hook("execute.before", async (event) => {
            const sessionID = typeof event["sessionID"] === "string" ? event["sessionID"] : undefined
            const tool = typeof event["tool"] === "string" ? event["tool"] : "unknown"
            if (!sessionID) return
            const check = await controller.checkToolAllowed(sessionID, tool, event["input"])
            if (!check.allowed) {
              await controller.recordToolEvent(sessionID, { tool, ok: false, detail: check.reason ?? "blocked by boundary policy", ...(typeof event["id"] === "string" ? { callID: event["id"] } : {}) })
              throw new Error(check.reason ?? "tool call blocked by persistent-mode boundary policy")
            }
            if (typeof event["id"] === "string") await controller.beginToolOperation(sessionID, { tool, callID: event["id"] })
          })
          cleanups.push(() => before.dispose())
          const after = await toolHooks.hook("execute.after", async (event) => {
            const sessionID = typeof event["sessionID"] === "string" ? event["sessionID"] : undefined
            const tool = typeof event["tool"] === "string" ? event["tool"] : "unknown"
            if (!sessionID) return
            const ok = event["status"] === "completed"
            const error = event["status"] === "error" ? messageOf(event["error"]) : undefined
            const signature = hash(`${tool}:${JSON.stringify(event["input"] ?? "").slice(0, 2_000)}`)
            await controller.handleEvent({
              type: "tool",
              sessionID,
              tool,
              ok,
              signature,
              ...(error ? { error, title: error } : { title: `${tool} completed` }),
              ...(typeof event["id"] === "string" ? { callID: event["id"] } : {}),
            })
          })
          cleanups.push(() => after.dispose())
        }
      } catch (error) {
        pluginLog("tool hooks unavailable; tool audit falls back to execution events", { error: messageOf(error) })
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
        "session.retry.scheduled",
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
                // Cross-turn fallback when experimental.idle is not exposed by this host.
                if (!idleHookAvailable && mapped.type === "execution.succeeded") {
                  await controller.handleIdle(mapped.sessionID, [])
                }
              } catch (error) {
                pluginLog("event handling failed", { type: raw.type, error: messageOf(error) })
              }
            }
          } catch (error) {
            if (abort.signal.aborted) return
            pluginLog("event stream ended; reconnecting", { error: messageOf(error) })
          }
          if (abort.signal.aborted) return
          attempt++
          await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 500 * 2 ** attempt)))
        }
      }
      void listen()

      // --- tools -------------------------------------------------------------------------

      try {
        if (typeof ctx.tool?.transform === "function") {
          const registration = await ctx.tool.transform((editor) => {
            const add = (tool: Record<string, unknown>) => {
              try {
                editor.add(tool as never)
              } catch (error) {
                pluginLog("could not register persistent tool", { tool: String(tool["name"]), error: messageOf(error) })
              }
            }
            const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
              type: "object",
              properties,
              ...(required.length > 0 ? { required } : {}),
              additionalProperties: false,
            })
            add({
              name: "persistent_status",
              description: "Show the active persistent run status, plan, tasks, budgets and verification progress.",
              input: objectSchema({}),
              execute: async (_input: unknown, context: { sessionID: string }) => {
                const run = await controller.status(context.sessionID)
                if (!run) return { content: "No persistent run for this session." }
                return { content: renderStatus(run, clock.now()), metadata: { state: run.state, iteration: run.iteration } }
              },
            })
            add({
              name: "persistent_plan",
              description: "Show the persistent run plan and task dependency graph.",
              input: objectSchema({}),
              execute: async (_input: unknown, context: { sessionID: string }) => {
                const run = await controller.status(context.sessionID)
                if (!run) return { content: "No persistent run for this session." }
                return { content: renderPlan(run.tasks, run.plan) }
              },
            })
            add({
              name: "persistent_record",
              description: "Record an assumption, decision, failed approach or blocker for the persistent run. Cannot change criteria, permissions or budgets.",
              input: objectSchema(
                {
                  kind: { type: "string", enum: ["assumption", "decision", "failed-approach", "blocker"] },
                  text: { type: "string" },
                },
                ["kind", "text"],
              ),
              execute: async (input: { kind: string; text: string }, context: { sessionID: string }) => {
                const kind = input.kind as "assumption" | "decision" | "failed-approach" | "blocker"
                if (!["assumption", "decision", "failed-approach", "blocker"].includes(kind)) {
                  throw new Error("kind must be assumption, decision, failed-approach or blocker")
                }
                const result = await controller.recordNote(context.sessionID, kind, String(input.text ?? ""))
                if (!result.ok) throw new Error(result.message)
                return { content: result.message }
              },
            })
            add({
              name: "persistent_delegate",
              description: "Delegate an independent subtask to a tracked child agent session (planner, implementation, research, reviewer or verification).",
              input: objectSchema(
                {
                  role: { type: "string", enum: [...AGENT_ROLES] },
                  task_id: { type: "string" },
                  title: { type: "string" },
                  prompt: { type: "string" },
                  files: { type: "array", items: { type: "string" } },
                  isolate: { type: "boolean" },
                },
                ["role"],
              ),
              execute: async (input: { role?: string; task_id?: string; title?: string; prompt?: string; files?: string[]; isolate?: boolean }, context: { sessionID: string }) => {
                const role = AGENT_ROLES.includes(input.role as never) ? (input.role as (typeof AGENT_ROLES)[number]) : undefined
                if (!role) throw new Error(`role must be one of ${AGENT_ROLES.join(", ")}`)
                const result = await controller.delegate(context.sessionID, {
                  role,
                  ...(input.task_id ? { taskID: input.task_id } : {}),
                  ...(input.title ? { title: input.title } : {}),
                  ...(input.prompt ? { prompt: input.prompt } : {}),
                  ...(input.files ? { files: input.files } : {}),
                  ...(input.isolate !== undefined ? { isolate: input.isolate } : {}),
                })
                if (!result.ok) throw new Error(result.message)
                return { content: result.message, metadata: { sessionID: result.sessionID ?? null, subagentID: result.subagentID ?? null } }
              },
            })
          })
          cleanups.push(() => registration.dispose())
        }
      } catch (error) {
        pluginLog("could not register persistent tools", { error: messageOf(error) })
      }

      // --- agents ------------------------------------------------------------------------

      try {
        if (typeof ctx.agent?.transform === "function" && config.subagents.defaultRoles) {
          const registration = await ctx.agent.transform((editor) => {
            for (const agent of editor.list()) {
              const role = AGENT_ROLES.find((candidate) => candidate === agent.id || ROLE_PROFILES[candidate].title === agent.name)
              if (!role) continue
              const profile = ROLE_PROFILES[role]
              editor.update(agent.id, (target) => {
                target.description = profile.description
                ;(target as unknown as { instructions?: string }).instructions = profile.instructions
              })
            }
          })
          cleanups.push(() => registration.dispose())
        }
      } catch (error) {
        pluginLog("could not register persistent agent roles", { error: messageOf(error) })
      }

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
          case "on":
            return controller.enable(sessionID)
          case "off":
            return controller.disable(sessionID)
          case "restart":
            return controller.restart(sessionID)
          case "verify":
            return controller.verify(sessionID)
          case "plan": {
            const run = await controller.status(sessionID)
            if (!run) return { ok: false, message: "No persistent run for this session." }
            return { ok: true, message: renderPlan(run.tasks, run.plan) }
          }
          case "clear":
            return controller.clear(sessionID)
          case "reset":
            return controller.reset(sessionID)
          case "export":
            return { ok: true, message: await controller.exportReport(sessionID) }
          case "logs": {
            const logs = await controller.logs(sessionID, parsed.limit)
            if (logs.length === 0) return { ok: true, message: "No structured logs for this session." }
            return {
              ok: true,
              message: `Logs (${logs.length}):\n${logs
                .map((record) => `${new Date(record.ts).toISOString()} [${record.level}] ${record.event}: ${record.message}`)
                .join("\n")}`,
            }
          }
          case "notifications": {
            if (parsed.acknowledge) await controller.acknowledge(sessionID)
            const run = await controller.status(sessionID)
            const notifications = run?.notifications.filter((item) => !item.acknowledged) ?? []
            if (notifications.length === 0) return { ok: true, message: "No unacknowledged notifications." }
            return {
              ok: true,
              message: `Notifications:\n${notifications.map((item) => `- [${item.kind}] ${item.message}`).join("\n")}`,
            }
          }
          case "inspect": {
            const run = await controller.status(sessionID)
            if (!run) return { ok: false, message: "No persistent run for this session." }
            return { ok: true, message: renderInspect(run, parsed.filter) }
          }
          case "edit":
            if (!parsed.text) return { ok: false, message: "Usage: /persistent edit <objective>" }
            return controller.edit(sessionID, parsed.text)
          case "steer":
            if (!parsed.text) return { ok: false, message: "Usage: /persistent steer <instruction>" }
            return controller.steer(sessionID, parsed.text, undefined, {
              ...(parsed.priority ? { priority: parsed.priority } : {}),
              ...(parsed.queue ? { queue: parsed.queue } : {}),
            })
          case "budget": {
            if (Object.keys(parsed.values).length === 0) {
              const run = await controller.status(sessionID)
              if (!run) return { ok: false, message: "No persistent run for this session." }
              const usage = run.usage
              const budgets = run.budgets
              return {
                ok: true,
                message: [
                  "∞ Resource usage",
                  "",
                  `Tokens: ${usage.totalTokens} total (input ${usage.inputTokens}, output ${usage.outputTokens}, reasoning ${usage.reasoningTokens}, cached ${usage.cacheReadTokens + usage.cacheWriteTokens})`,
                  `Estimated cost: ${usage.costKnown ? `$${usage.costUsd.toFixed(4)}` : "unknown"}`,
                  `Elapsed: ${Math.round(usage.wallTimeMs / 1000)}s (active ${Math.round(usage.activeTimeMs / 1000)}s)`,
                  `Iterations: ${run.iteration}/${budgets.maxIterations}`,
                  `Limits: tokens ${budgets.maxTotalTokens || "unlimited"}, cost ${budgets.maxCostUsd || "unlimited"}, wall ${budgets.maxWallTimeMs || "unlimited"}ms, failures ${budgets.maxConsecutiveFailures}, retries ${budgets.maxRetries}, subagents ${budgets.maxConcurrentSubagents}`,
                ].join("\n"),
              }
            }
            return controller.budget(sessionID, parsed.values as never)
          }
          case "settings": {
            const run = await controller.status(sessionID)
            return {
              ok: true,
              message: [
                "∞ Persistent settings",
                "",
                `Mode: ${run?.enabled ? "enabled" : "disabled (starts on demand)"}`,
                `Reasoning effort: ${run?.reasoningEffort ?? config.defaults.reasoningEffort ?? "model default"}`,
                `Max rest: ${Math.round(config.rest.maxRestMs / 1000)}s`,
                `Logging: ${config.logging.level}${config.logging.debug ? " (debug)" : ""}`,
                `Subagents: ${config.subagents.enabled ? `${config.defaults.budgets.maxConcurrentSubagents} max, depth ${config.defaults.budgets.maxSubagentDepth}` : "disabled"}`,
                `Worktrees: ${config.subagents.worktrees ? "enabled" : "disabled"}`,
                `Config sources: ${loadedConfig.sources.length > 0 ? loadedConfig.sources.join(", ") : "defaults"}`,
                "",
                "Edit ~/.config/opencode/persistent.json (global) or .opencode/persistent.json (project), or use /persistent budget.",
              ].join("\n"),
            }
          }
          case "history": {
            const checkpoints = renderHistory(await controller.history(sessionID, parsed.limit))
            const entries = await controller.executionHistory(sessionID, Math.min(50, parsed.limit * 3))
            if (entries.length === 0) return { ok: true, message: checkpoints }
            const activity = entries
              .map((entry) => `${new Date(entry.at).toISOString()} [${entry.kind}/${entry.state}] ${entry.message}`)
              .join("\n")
            return { ok: true, message: `${checkpoints}\n\nRecent execution history:\n${activity}` }
          }
          case "checkpoint": {
            const result = await controller.checkpoint(sessionID)
            return { ok: result.ok, message: result.message }
          }
          case "start": {
            if (!parsed.options.objective) return { ok: false, message: HELP }
            return controller.start(sessionID, parsed.options)
          }
        }
      }

      try {
        // `/goal` is the persistent-mode alias, but OpenCode also ships a native `/goal` command.
        // Never overwrite the native command: when the host has one, the TUI alias and the RPC
        // command surface still provide `/goal <objective>` for Persistent Mode.
        let nativeGoalCommand = false
        try {
          const commandDomain = ctx.command as unknown as { list?: () => Promise<unknown> }
          if (typeof commandDomain.list === "function") {
            const listed = await commandDomain.list()
            const items = Array.isArray(listed)
              ? listed
              : Array.isArray((listed as { data?: unknown[] } | undefined)?.data)
                ? (listed as { data: unknown[] }).data
                : []
            nativeGoalCommand = items.some((item) => {
              const record = item as { name?: unknown; id?: unknown } | undefined
              return record?.name === "goal" || record?.id === "goal"
            })
          }
        } catch {
          nativeGoalCommand = false
        }
        const commandNames: readonly string[] = nativeGoalCommand ? ["persistent"] : ["persistent", "goal"]
        const registration = await ctx.command.transform((editor) => {
          for (const name of commandNames) {
            editor.add({
              name,
              description: `${name === "goal" ? "Alias for /persistent: " : ""}keep working toward an objective until it is verified [status|on|off|pause|resume|stop|restart|plan|verify|edit|steer|budget|history|logs|export|reset]`,
              execute: async (input) => {
                const result = await dispatch(input.sessionID, input.prompt.text ?? "").catch((error: unknown) => ({
                  ok: false,
                  message: messageOf(error),
                }))
                // Successful starts, pauses and cancellations are silent (the kickoff or the status
                // change is visible in the session); informational replies are surfaced as a notice,
                // which costs no model call.
                if (!result.ok) throw new Error(result.message)
                if (isInformational(result.message)) throw new Error(result.message)
              },
            })
          }
        })
        cleanups.push(() => registration.dispose())
      } catch (error) {
        pluginLog("could not register the /persistent commands", { error: messageOf(error) })
      }

      // --- rpc ---------------------------------------------------------------------------

      try {
        const registration = await ctx.rpc.register(PersistentRpc as never, {
          get: async (input: never) => {
            const { sessionID } = input as { sessionID: string }
            const run = (await validSession(ctx, sessionID)) ? await controller.status(sessionID) : undefined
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
            if (!(await validSession(ctx, sessionID))) return { checkpoints: [] }
            return { checkpoints: (await controller.history(sessionID, limit ?? 10)) as unknown as Record<string, unknown>[] }
          },
          wake: async (input: never) => {
            const { sessionID, reason } = input as { sessionID: string; reason: string }
            if (!(await validSession(ctx, sessionID))) return { ok: false, message: "Unknown session for this project." }
            const run = await controller.status(sessionID)
            if (!run) return { ok: false, message: "No persistent run for this session." }
            if (run.state !== "RESTING") return { ok: false, message: `The run is ${run.state}, not resting.` }
            const outcome = await controller.engine.wake(run.runID, reason, "")
            return { ok: outcome.action === "admitted", message: outcome.reason }
          },
          report: async (input: never) => {
            const { sessionID } = input as { sessionID: string }
            if (!(await validSession(ctx, sessionID))) return { report: "Unknown session for this project." }
            return { report: await controller.exportReport(sessionID) }
          },
        } as never)
        rpc = registration as never
        cleanups.push(() => registration.dispose())
      } catch (error) {
        pluginLog("could not register the persistent RPC", { error: messageOf(error) })
      }

      // --- recovery ----------------------------------------------------------------------

      try {
        await controller.recover()
      } catch (error) {
        pluginLog("recovery failed; runs stay paused until the user resumes them", { error: messageOf(error) })
      }
      controller.startHeartbeat()

      pluginLog(`loaded for ${ctx.location.directory} (OpenCode ${ctx.app.version})`)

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
