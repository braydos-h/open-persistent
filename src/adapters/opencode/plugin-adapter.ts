import type { Plugin } from "@opencode/plugin"
import type {
  AdmitInput,
  DelegateInput,
  DelegateResult,
  GenerateResult,
  HostCapabilities,
  HostEvent,
  HostPort,
  ModelCapabilityInfo,
  NativeGoalState,
  SessionInfo,
  WorkspaceState,
} from "../../core/ports.js"
import { hash } from "../../progress/stagnation.js"
import { errorMessage } from "../../core/errors.js"

type PluginContext = Parameters<Plugin.Plugin["setup"]>[0]

/**
 * Minimal local definition of the native `/goal` plugin's RPC.
 *
 * The client validates nothing on the way out, so a permissive schema is enough to call the real
 * implementation. Defining it here keeps this package free of a hard dependency on
 * `@opencode/schema`, whose shape may change between OpenCode releases.
 */
export const NativeGoalRpc = {
  id: "opencode.goal",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: ["object", "null"] },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, goal: { type: ["object", "null"] } },
        required: ["sessionID", "goal"],
        additionalProperties: true,
      },
    },
  },
} as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** Shape of a raw server event as plugins receive it. */
export interface RawEvent {
  readonly type: string
  readonly data?: unknown
}

export interface WorkspaceStatusEntry {
  readonly file: string
  readonly status: string
  readonly additions: number
  readonly deletions: number
}

export interface WorkspaceDiffEntry {
  readonly file: string
  readonly patch?: string
  readonly additions: number
  readonly deletions: number
  readonly status: string
}

/**
 * Content-aware workspace fingerprint.
 *
 * Git status alone (path + status + line counts) cannot distinguish `enabled = true` from
 * `enabled = false`, so a cached reviewer verdict could survive a real change. The patch text is
 * hashed into the fingerprint; only the hash is retained.
 *
 * `contentAware` is false when the host could not provide patches. Callers must then re-verify
 * instead of reusing a cached verdict.
 */
export function workspaceFingerprint(
  status: readonly WorkspaceStatusEntry[],
  diffs: readonly WorkspaceDiffEntry[] | undefined,
): { fingerprint: string; contentAware: boolean } {
  if (diffs !== undefined) {
    const statusParts = status
      .map((entry) => `${entry.file}:${entry.status}:${entry.additions}:${entry.deletions}`)
      .sort()
    const diffParts = diffs
      .map((entry) => `${entry.file}:${entry.status}:${entry.additions}:${entry.deletions}:${hash(entry.patch ?? "")}`)
      .sort()
    // A clean tree with no status entries is still content-aware: absence of changes is meaningful.
    return {
      fingerprint: hash(`content|${statusParts.join("|")}|${diffParts.join("|")}`),
      contentAware: true,
    }
  }
  const metadata = status
    .map((entry) => `${entry.file}:${entry.status}:${entry.additions}:${entry.deletions}`)
    .sort()
    .join("|")
  return { fingerprint: hash(`metadata|${metadata}`), contentAware: false }
}

export function tokenUsage(raw: unknown): GenerateResult["tokens"] {
  const value = asRecord(raw)
  if (!value) return undefined
  const cache = asRecord(value["cache"]) ?? {}
  return {
    input: asNumber(value["input"]) ?? 0,
    output: asNumber(value["output"]) ?? 0,
    reasoning: asNumber(value["reasoning"]) ?? 0,
    cacheRead: asNumber(cache["read"]) ?? 0,
    cacheWrite: asNumber(cache["write"]) ?? 0,
  }
}

/**
 * Map a raw OpenCode event onto the controller's vocabulary.
 * Unknown event types are ignored rather than guessed at.
 */
export function mapEvent(raw: RawEvent): HostEvent | undefined {
  const data = asRecord(raw.data) ?? {}
  const sessionID = asString(data["sessionID"])
  switch (raw.type) {
    case "session.execution.started":
      return sessionID ? { type: "execution.started", sessionID } : undefined
    case "session.execution.succeeded":
      return sessionID ? { type: "execution.succeeded", sessionID } : undefined
    case "session.execution.failed": {
      if (!sessionID) return undefined
      const error = asRecord(data["error"])
      return { type: "execution.failed", sessionID, error: asString(error?.["message"]) ?? "execution failed" }
    }
    case "session.execution.interrupted":
      return sessionID ? { type: "execution.interrupted", sessionID, reason: asString(data["reason"]) ?? "unknown" } : undefined
    case "session.step.ended": {
      if (!sessionID) return undefined
      const tokens = tokenUsage(data["tokens"])
      const costUsd = asNumber(data["cost"])
      return {
        type: "step.ended",
        sessionID,
        usage: {
          source: "step",
          ...(tokens
            ? { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite }
            : {}),
          ...(costUsd === undefined ? {} : { costUsd }),
        },
        files: Array.isArray(data["files"]) ? data["files"].filter((file): file is string => typeof file === "string") : [],
      }
    }
    case "session.usage.recorded": {
      if (!sessionID) return undefined
      const tokens = tokenUsage(data["tokens"])
      const costUsd = asNumber(data["cost"])
      const source = asString(data["source"])
      return {
        type: "usage",
        sessionID,
        usage: {
          source: source === "title" || source === "compaction" || source === "generate" ? source : "generate",
          ...(tokens
            ? { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite }
            : {}),
          ...(costUsd === undefined ? {} : { costUsd }),
        },
      }
    }
    case "session.usage.updated":
      // This event carries cumulative session totals, not a delta. Treating it as a delta inflates
      // every counter on each emission. Usage is reconciled from `session.get` cumulative fields and
      // the durable per-call events instead.
      return undefined
    case "permission.asked":
      return sessionID
        ? {
            type: "permission.asked",
            sessionID,
            requestID: asString(data["id"]) ?? "unknown",
            action: asString(data["action"]) ?? "unknown",
            resources: Array.isArray(data["resources"]) ? data["resources"].filter((item): item is string => typeof item === "string") : [],
          }
        : undefined
    case "permission.replied":
      return sessionID
        ? { type: "permission.replied", sessionID, requestID: asString(data["requestID"]) ?? "unknown", reply: asString(data["reply"]) ?? "unknown" }
        : undefined
    case "session.deleted":
      return sessionID ? { type: "session.deleted", sessionID } : undefined
    case "session.created":
      return sessionID ? { type: "session.created", sessionID, ...(asString(data["parentID"]) ? { parentID: asString(data["parentID"])! } : {}) } : undefined
    case "session.compaction.ended":
      return sessionID ? { type: "compaction.ended", sessionID } : undefined
    case "session.retry.scheduled": {
      if (!sessionID) return undefined
      const error = asRecord(data["error"])
      return {
        type: "retry.scheduled",
        sessionID,
        attempt: asNumber(data["attempt"]) ?? 0,
        at: asNumber(data["at"]) ?? 0,
        error: asString(error?.["message"]) ?? errorMessage(data["error"]),
      }
    }
    case "session.inbox.enqueued": {
      if (!sessionID) return undefined
      const item = asRecord(data["item"])
      return {
        type: "inbox.enqueued",
        sessionID,
        inboxID: asString(data["inboxID"]) ?? "unknown",
        kind: asString(item?.["type"]) ?? "unknown",
        ...(asRecord(item?.["payload"])?.["metadata"] ? { metadata: asRecord(asRecord(item?.["payload"])?.["metadata"]) } : {}),
      }
    }
    case "session.inbox.delivered":
      return sessionID ? { type: "inbox.delivered", sessionID, inboxID: asString(data["inboxID"]) ?? "unknown" } : undefined
    case "session.inbox.cancelled":
      return sessionID ? { type: "inbox.delivered", sessionID, inboxID: asString(data["inboxID"]) ?? "unknown" } : undefined
    case "experimental.mcp.event": {
      const server = asString(data["server"])
      const name = asString(data["name"])
      if (!server || !name) return undefined
      return { type: "mcp.event", server, event: name, data: data["data"] }
    }
    case "rpc.opencode.goal.changed": {
      if (!sessionID) return undefined
      const goal = asRecord(data["goal"])
      return { type: "native.goal", sessionID, status: goal ? (asString(goal["status"]) ?? null) : null }
    }
    default:
      return undefined
  }
}

/**
 * HostPort over a real OpenCode plugin context.
 *
 * Every call here uses a documented plugin API. Nothing in this file can approve a permission,
 * widen a sandbox or bypass a rule: `assertPermission` delegates to OpenCode's own evaluator.
 */
export class OpenCodePluginAdapter implements HostPort {
  readonly capabilities: HostCapabilities
  readonly owner: string
  readonly directory: string
  readonly projectID: string
  readonly workspaceCanonical: string

  private readonly pendingInbox = new Map<string, Set<string>>()
  private instructionsEntrySupported = true

  constructor(
    private readonly ctx: PluginContext,
    private readonly log: (message: string, data?: Record<string, unknown>) => void = () => {},
  ) {
    this.owner = `boot_${crypto.randomUUID()}`
    this.directory = ctx.location.directory
    this.projectID = ctx.location.project.id
    this.workspaceCanonical = ctx.location.project.canonical
    const hooks: string[] = []
    if (typeof (ctx.session as unknown as { hook?: unknown }).hook === "function") {
      for (const name of [
        "experimental.idle",
        "prompt",
        "context",
        "compaction",
        "retry",
        "model.request",
        "experimental.model.resolve",
      ]) hooks.push(name)
    }
    this.capabilities = {
      instructionsEntry: typeof ctx.session.instructions?.entry?.put === "function",
      automation: typeof ctx.experimental?.automation?.create === "function",
      nativeGoal: typeof ctx.rpc === "function",
      version: ctx.app.version,
      sameTurnContinuation: hooks.includes("experimental.idle"),
      crossTurnFallback: typeof ctx.event?.subscribe === "function",
      hooks,
      subagents: typeof (ctx.session as unknown as { create?: unknown }).create === "function",
      worktrees: typeof (ctx.worktree as unknown as { create?: unknown })?.create === "function",
      toolHooks: typeof (ctx.tool as unknown as { hook?: unknown })?.hook === "function",
    }
  }

  /** Track inbox items so the controller can refuse to admit while input is already pending. */
  noteInbox(sessionID: string, inboxID: string, state: "enqueued" | "settled"): void {
    const set = this.pendingInbox.get(sessionID) ?? new Set<string>()
    if (state === "enqueued") set.add(inboxID)
    else set.delete(inboxID)
    this.pendingInbox.set(sessionID, set)
  }

  async sessionInfo(sessionID: string): Promise<SessionInfo | undefined> {
    try {
      const session = await this.ctx.session.get({ sessionID: sessionID as never })
      const tokens = session.tokens
      const costUsd = typeof session.cost === "number" && Number.isFinite(session.cost) ? session.cost : undefined
      const model = asRecord(session.model)
      const modelID = asString(model?.["id"]) ?? asString(model?.["modelID"])
      const providerID = asString(model?.["providerID"])
      return {
        id: session.id,
        ...(session.parentID ? { parentID: session.parentID } : {}),
        ...(session.title ? { title: session.title } : {}),
        ...(session.projectID ? { projectID: session.projectID } : {}),
        ...(providerID && modelID
          ? { model: { providerID, modelID, ...(asString(model?.["variant"]) ? { variant: asString(model?.["variant"]) } : {}) } }
          : {}),
        archived: session.time?.archived !== undefined,
        ...(tokens
          ? {
              tokens: {
                input: tokens.input,
                output: tokens.output,
                reasoning: tokens.reasoning,
                cacheRead: tokens.cache.read,
                cacheWrite: tokens.cache.write,
              },
            }
          : {}),
        ...(costUsd === undefined ? {} : { costUsd }),
      }
    } catch {
      return undefined
    }
  }

  async pendingInput(sessionID: string): Promise<number> {
    const tracked = this.pendingInbox.get(sessionID)?.size ?? 0
    // The inbox is authoritative when the host exposes it. The V2 plugin `SessionDomain` type does
    // not include it yet, so feature-detect at runtime and fall back to tracked enqueue/delivery
    // events when it is absent.
    const inbox = (this.ctx.session as unknown as {
      inbox?: { list?: (input: { sessionID: string }) => Promise<readonly { id: string }[]> }
    }).inbox
    if (typeof inbox?.list === "function") {
      try {
        const items = await inbox.list({ sessionID })
        return Math.max(tracked, items.length)
      } catch {
        return tracked
      }
    }
    return tracked
  }

  async pendingPermissions(sessionID: string) {
    try {
      const requests = await this.ctx.permission.list({ sessionID: sessionID as never })
      return requests.map((request) => ({ requestID: request.id, action: request.action, resources: request.resources ?? [] }))
    } catch {
      return []
    }
  }

  async pendingForms(sessionID: string): Promise<number> {
    try {
      const forms = await this.ctx.session.form.list({ sessionID: sessionID as never })
      return forms.filter((form) => (form as { status?: string }).status !== "cancelled").length
    } catch {
      return 0
    }
  }

  async sessionMessages(sessionID: string) {
    try {
      const messages = await this.ctx.session.context({ sessionID: sessionID as never })
      return messages.map((message) => {
        const record = message as unknown as Record<string, unknown>
        const type = asString(record["type"]) ?? "unknown"
        const tokens = tokenUsage(record["tokens"])
        const costUsd = asNumber(record["cost"])
        return {
          id: asString(record["id"]) ?? "unknown",
          type,
          ...(tokens ? { tokens } : {}),
          ...(costUsd === undefined ? {} : { costUsd }),
        }
      })
    } catch {
      return []
    }
  }

  async lastAssistantText(sessionID: string): Promise<string | undefined> {
    try {
      const messages = await this.ctx.session.context({ sessionID: sessionID as never })
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index] as unknown as Record<string, unknown>
        if (message["type"] !== "assistant") continue
        const content = message["content"]
        if (!Array.isArray(content)) continue
        const text = content
          .filter((part): part is { type: string; text: string } => asRecord(part)?.["type"] === "text" && typeof (part as { text?: unknown }).text === "string")
          .map((part) => part.text)
          .join("\n")
        if (text.trim().length > 0) return text
      }
      return undefined
    } catch {
      return undefined
    }
  }

  async admit(input: AdmitInput): Promise<{ inboxID?: string }> {
    const result = await this.ctx.session.synthetic({
      sessionID: input.sessionID as never,
      ...(input.id ? { id: input.id } : {}),
      text: input.text,
      ...(input.description ? { description: input.description } : {}),
      metadata: input.metadata as never,
      delivery: input.delivery ?? "steer",
    })
    const inboxID = (result as { id?: string }).id
    if (inboxID) this.noteInbox(input.sessionID, inboxID, "enqueued")
    return inboxID ? { inboxID } : {}
  }

  async cancelAdmission(sessionID: string, inboxID: string): Promise<void> {
    const inbox = (this.ctx.session as unknown as {
      inbox?: { cancel?: (input: { sessionID: string; inboxID: string }) => Promise<void> }
    }).inbox
    if (typeof inbox?.cancel !== "function") {
      // The V2 plugin SessionDomain type does not expose inbox cancellation yet. Interrupting the
      // session is the next-best way to stop a prompt that has not started; the durable fence still
      // prevents any further admission.
      await this.ctx.session.interrupt({ sessionID: sessionID as never, resume: false })
      return
    }
    try {
      await inbox.cancel({ sessionID, inboxID })
      this.noteInbox(sessionID, inboxID, "settled")
    } catch (error) {
      this.log("could not cancel a queued admission", { sessionID, inboxID, error: errorMessage(error) })
      throw error
    }
  }

  async interrupt(sessionID: string, resume: boolean): Promise<void> {
    await this.ctx.session.interrupt({ sessionID: sessionID as never, resume })
  }

  async compact(sessionID: string): Promise<void> {
    await this.ctx.session.compact({ sessionID: sessionID as never })
  }

  async putInstructionEntry(sessionID: string, key: string, value: string): Promise<void> {
    if (!this.capabilities.instructionsEntry || !this.instructionsEntrySupported) return
    try {
      await this.ctx.session.instructions.entry.put({ sessionID: sessionID as never, key, value })
    } catch (error) {
      // Older hosts do not expose instruction entries; the context hook keeps the objective alive.
      this.instructionsEntrySupported = false
      this.log("instruction entries are unavailable; falling back to the context hook", { error: errorMessage(error) })
    }
  }

  async removeInstructionEntry(sessionID: string, key: string): Promise<void> {
    if (!this.capabilities.instructionsEntry || !this.instructionsEntrySupported) return
    try {
      await this.ctx.session.instructions.entry.remove({ sessionID: sessionID as never, key })
    } catch {
      this.instructionsEntrySupported = false
    }
  }

  async generateInSession(sessionID: string, prompt: string): Promise<GenerateResult> {
    const result = await this.ctx.session.generate({ sessionID: sessionID as never, prompt })
    const tokens = tokenUsage((result as unknown as Record<string, unknown>)["tokens"])
    const costUsd = asNumber((result as unknown as Record<string, unknown>)["cost"])
    return { text: result.text, ...(tokens ? { tokens } : {}), ...(costUsd === undefined ? {} : { costUsd }) }
  }

  async generateStateless(input: { model: { providerID: string; modelID: string }; system?: string; prompt: string }): Promise<GenerateResult> {
    // The stateless API takes no system prompt, so the reviewer's role is prepended to the prompt.
    const prompt = input.system ? `${input.system}\n\n${input.prompt}` : input.prompt
    const result = await this.ctx.experimental.generate.text({
      model: { providerID: input.model.providerID, id: input.model.modelID },
      prompt,
    })
    return { text: result.text }
  }

  async assertPermission(input: { sessionID: string; action: string; resources: readonly string[]; metadata?: Record<string, unknown> }): Promise<void> {
    await this.ctx.permission.assert({
      sessionID: input.sessionID as never,
      action: input.action,
      resources: [...input.resources],
      ...(input.metadata ? { metadata: input.metadata } : {}),
    })
  }

  async workspace(): Promise<WorkspaceState> {
    try {
      const status = await this.ctx.vcs.status()
      const files = status.data ?? []
      const changedFiles = files.map((file) => file.file)
      let diffs: readonly WorkspaceDiffEntry[] | undefined
      try {
        const result = await this.ctx.vcs.diff({ mode: "working", context: 0, untracked: "files" })
        diffs = result.data ?? []
      } catch (error) {
        // Some VCS providers expose status but not diff output. Fall back to metadata, and let the
        // controller treat every cached verdict as stale.
        this.log("workspace diff is unavailable; falling back to a metadata fingerprint", { error: errorMessage(error) })
        diffs = undefined
      }
      const { fingerprint, contentAware } = workspaceFingerprint(files, diffs)
      return { changedFiles, fingerprint, vcs: "git", fingerprintKind: contentAware ? "content" : "metadata" }
    } catch {
      return { changedFiles: [], fingerprint: "no-vcs", vcs: "none", fingerprintKind: "none" }
    }
  }

  async nativeGoal(sessionID: string): Promise<NativeGoalState | undefined> {
    try {
      const client = this.ctx.rpc(NativeGoalRpc as never) as unknown as { get: (input: { sessionID: string }) => Promise<unknown> }
      const goal = asRecord(await client.get({ sessionID }))
      if (!goal) return undefined
      const status = asString(goal["status"])
      if (status !== "active" && status !== "paused" && status !== "complete") return undefined
      return { id: asString(goal["id"]) ?? "unknown", status, objective: asString(goal["objective"]) ?? "" }
    } catch (error) {
      // The native goal plugin is not loaded on this host.
      this.log("native goal state is unavailable", { error: errorMessage(error) })
      return undefined
    }
  }

  async pauseNativeGoal(sessionID: string): Promise<boolean> {
    try {
      await this.ctx.session.command({ sessionID: sessionID as never, name: "goal", text: "pause" })
      return true
    } catch (error) {
      this.log("could not pause the native goal", { error: errorMessage(error) })
      return false
    }
  }

  async modelCapabilities(sessionID: string, reasoningEffort?: string): Promise<ModelCapabilityInfo | undefined> {
    try {
      const session = await this.ctx.session.get({ sessionID: sessionID as never })
      const ref = asRecord(session.model)
      const modelID = asString(ref?.["id"]) ?? asString(ref?.["modelID"])
      const providerID = asString(ref?.["providerID"])
      let models: unknown = undefined
      try {
        models = await this.ctx.model.list()
      } catch {
        models = undefined
      }
      const list = Array.isArray(models) ? models : Array.isArray(asRecord(models)?.["data"]) ? (asRecord(models)!["data"] as unknown[]) : []
      const found = list.map(asRecord).find((item) => item && asString(item["id"]) === modelID && (!providerID || asString(item["providerID"]) === providerID))
      if (!found) {
        // Unknown custom providers/models are allowed; only clearly incompatible models are rejected.
        return {
          ...(providerID ? { providerID } : {}),
          ...(modelID ? { modelID } : {}),
          variants: [],
          reasoningEfforts: [],
          tools: true,
          compatible: true,
        }
      }
      const variants = Array.isArray(found["variants"])
        ? found["variants"]
            .map((item) => (typeof item === "string" ? item : asString(asRecord(item)?.["id"])))
            .filter((item): item is string => Boolean(item))
        : []
      const capabilities = asRecord(found["capabilities"]) ?? {}
      const tools = typeof capabilities["tools"] === "boolean" ? capabilities["tools"] : true
      const reasoning = asRecord(capabilities["reasoning"])
      const efforts = Array.isArray(reasoning?.["effort"])
        ? reasoning["effort"].filter((item): item is string => typeof item === "string")
        : []
      const limit = asRecord(found["limit"])
      const supports =
        reasoningEffort === undefined ||
        efforts.includes(reasoningEffort) ||
        variants.includes(reasoningEffort)
      return {
        ...(providerID ? { providerID } : {}),
        ...(modelID ? { modelID } : {}),
        variants,
        reasoningEfforts: efforts,
        tools,
        ...(asNumber(limit?.["context"]) !== undefined ? { context: asNumber(limit?.["context"]) } : {}),
        ...(asNumber(limit?.["output"]) !== undefined ? { output: asNumber(limit?.["output"]) } : {}),
        compatible: tools && supports,
        ...(!tools
          ? { reason: "the selected model does not support tools, which autonomous execution requires" }
          : !supports
            ? { reason: `the selected model does not support reasoning effort "${reasoningEffort}"` }
            : {}),
      }
    } catch (error) {
      this.log("could not inspect model capabilities", { error: errorMessage(error) })
      return undefined
    }
  }

  async delegate(input: DelegateInput): Promise<DelegateResult> {
    let agent: string | undefined = input.agent
    if (!agent) {
      try {
        const agents = await this.ctx.agent.list()
        const list = Array.isArray(agents) ? agents : Array.isArray(asRecord(agents)?.["data"]) ? (asRecord(agents)!["data"] as unknown[]) : []
        const matches = (id: string) => list.some((item) => asString(asRecord(item)?.["id"]) === id)
        const candidate = input.role === "planner" ? ["plan", "planner"] : input.role === "reviewer" ? ["reviewer", "plan"] : ["general", "build", input.role]
        agent = candidate.find(matches)
      } catch {
        agent = undefined
      }
    }
    const created = await this.ctx.session.create({
      parentID: input.parentSessionID as never,
      title: input.title,
      ...(agent ? { agent: agent as never } : {}),
      ...(input.model ? { model: { providerID: input.model.providerID, id: input.model.modelID } as never } : {}),
    })
    const sessionID = String(created.id)
    await this.ctx.session.prompt({
      sessionID: sessionID as never,
      text: input.prompt,
      delivery: "queue",
      metadata: { source: "opencode-persistent", runID: input.runID, role: input.role, ...(input.taskID ? { taskID: input.taskID } : {}) },
    })
    return { sessionID, ...(input.directory ? { directory: input.directory, worktree: input.directory } : {}) }
  }

  async cancelSession(sessionID: string): Promise<void> {
    try {
      await this.ctx.session.interrupt({ sessionID: sessionID as never, resume: false })
    } catch (error) {
      this.log("could not cancel child session", { sessionID, error: errorMessage(error) })
    }
  }

  async createWorktree(input: { name: string; branch?: string }): Promise<{ directory: string } | undefined> {
    const worktree = this.ctx.worktree as unknown as {
      create?: (input: { projectID: string; name?: string; branch?: string }) => Promise<{ directory?: string }>
    }
    if (typeof worktree.create !== "function") return undefined
    const created = await worktree.create({
      projectID: this.ctx.location.project.id,
      name: input.name,
      ...(input.branch ? { branch: input.branch } : {}),
    })
    const directory = asString(created?.directory)
    return directory ? { directory } : undefined
  }

  async removeWorktree(input: { directory: string; force?: boolean }): Promise<void> {
    const worktree = this.ctx.worktree as unknown as {
      remove?: (input: { projectID: string; directory: string; force: boolean }) => Promise<void>
    }
    if (typeof worktree.remove !== "function") return
    await worktree.remove({ projectID: this.ctx.location.project.id, directory: input.directory, force: input.force ?? true })
  }
}
