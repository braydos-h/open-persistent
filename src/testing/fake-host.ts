import type {
  AdmitInput,
  BackgroundWork,
  CommandResult,
  CommandRunner,
  DelegateInput,
  DelegateResult,
  FileSystemPort,
  FileWatchHandle,
  GenerateResult,
  HostCapabilities,
  HostEvent,
  HostPort,
  ModelCapabilityInfo,
  NativeGoalState,
  SessionInfo,
  WorkspaceState,
} from "../core/ports.js"
import type { UsageDelta } from "../budgets/accounting.js"

export interface FakeMessage {
  readonly id: string
  readonly type: "user" | "assistant" | "synthetic" | "tool"
  readonly text?: string
  readonly tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
  readonly costUsd?: number
}

export interface FakeSession {
  id: string
  parentID?: string
  messages: FakeMessage[]
  pendingInput: number
  permissions: { requestID: string; action: string; resources: string[] }[]
  forms: number
  archived?: boolean
}

export interface FakeHostOptions {
  readonly owner?: string
  readonly directory?: string
  readonly projectID?: string
  readonly capabilities?: Partial<HostCapabilities>
}

/**
 * Deterministic in-memory host.
 *
 * Every model interaction is observable: `generateCalls` counts reviewer/auxiliary generations and
 * `admitted` records every prompt the controller put into the session inbox. A test can assert
 * that a resting run made no model calls at all.
 */
export class FakeHost implements HostPort {
  readonly owner: string
  readonly directory: string
  readonly projectID: string
  readonly workspaceCanonical: string
  readonly capabilities: HostCapabilities

  readonly sessions = new Map<string, FakeSession>()
  readonly admitted: AdmitInput[] = []
  readonly generateCalls: { kind: "session" | "stateless"; prompt: string }[] = []
  readonly permissionCalls: { action: string; resources: readonly string[] }[] = []
  readonly instructionEntries = new Map<string, Map<string, string>>()
  readonly interrupts: { sessionID: string; resume: boolean }[] = []
  readonly compactions: string[] = []
  readonly delegated: DelegateInput[] = []
  readonly cancelledSessions: string[] = []
  readonly worktrees: { name: string; directory: string; removed?: boolean }[] = []
  readonly prompts = new Map<string, string[]>()

  workspaceState: WorkspaceState = { changedFiles: [], fingerprint: "ws-0", vcs: "git", fingerprintKind: "content" }
  nativeGoalState: NativeGoalState | undefined
  permissionBehaviour: "allow" | "deny" | "throw" = "allow"
  /** Model compatibility returned by `modelCapabilities`. */
  modelSupport: Partial<ModelCapabilityInfo> = {}
  delegationError?: Error
  /** Reviewer replies, consumed in order. A function receives the prompt. */
  reviewer: (prompt: string) => string | GenerateResult = () => '{"decision":"CONTINUE","reason":"keep going"}'
  generateError?: Error
  /** Test hooks: deterministic barriers, never sleeps. */
  beforeAdmit?: () => Promise<void>
  beforeGenerate?: () => Promise<void>
  afterAdmit?: (inboxID: string | undefined) => Promise<void>
  cancelledAdmissions: string[] = []

  private nextInbox = 1
  private nextMessage = 1

  constructor(options: FakeHostOptions = {}) {
    this.owner = options.owner ?? "boot-1"
    this.directory = options.directory ?? "/workspace"
    this.projectID = options.projectID ?? "proj-1"
    this.workspaceCanonical = `${this.directory}`
    this.capabilities = {
      instructionsEntry: true,
      automation: false,
      nativeGoal: true,
      version: "2.5.1-fake",
      sameTurnContinuation: true,
      crossTurnFallback: true,
      hooks: ["experimental.idle", "prompt", "context", "compaction", "retry", "model.request"],
      subagents: true,
      worktrees: true,
      toolHooks: true,
      ...(options.capabilities ?? {}),
    }
  }

  /** Number of model interactions: every admitted prompt plus every generation. */
  get modelCalls(): number {
    return this.admitted.length + this.generateCalls.length
  }

  createSession(id: string, parentID?: string): FakeSession {
    const session: FakeSession = { id, messages: [], pendingInput: 0, permissions: [], forms: 0, ...(parentID ? { parentID } : {}) }
    this.sessions.set(id, session)
    return session
  }

  /** Simulate the model finishing a turn: append an assistant message and deliver pending input. */
  completeTurn(sessionID: string, options: { text?: string; tokens?: FakeMessage["tokens"]; costUsd?: number } = {}): void {
    const session = this.sessions.get(sessionID)
    if (!session) throw new Error(`unknown session ${sessionID}`)
    session.messages.push({
      id: `msg_${this.nextMessage++}`,
      type: "assistant",
      ...(options.text ? { text: options.text } : {}),
      ...(options.tokens ? { tokens: options.tokens } : {}),
      ...(options.costUsd === undefined ? {} : { costUsd: options.costUsd }),
    })
    session.pendingInput = 0
  }

  /** Append a message that represents tool activity, used for usage reconciliation. */
  recordUsage(sessionID: string, delta: UsageDelta): void {
    const session = this.sessions.get(sessionID)
    if (!session) throw new Error(`unknown session ${sessionID}`)
    session.messages.push({
      id: `msg_${this.nextMessage++}`,
      type: "assistant",
      tokens: {
        input: delta.input ?? 0,
        output: delta.output ?? 0,
        reasoning: delta.reasoning ?? 0,
        cacheRead: delta.cacheRead ?? 0,
        cacheWrite: delta.cacheWrite ?? 0,
      },
      ...(delta.costUsd === undefined ? {} : { costUsd: delta.costUsd }),
    })
  }

  async sessionInfo(sessionID: string): Promise<SessionInfo | undefined> {
    const session = this.sessions.get(sessionID)
    if (!session) return undefined
    const tokens = session.messages.reduce(
      (sum, message) => ({
        input: sum.input + (message.tokens?.input ?? 0),
        output: sum.output + (message.tokens?.output ?? 0),
        reasoning: sum.reasoning + (message.tokens?.reasoning ?? 0),
        cacheRead: sum.cacheRead + (message.tokens?.cacheRead ?? 0),
        cacheWrite: sum.cacheWrite + (message.tokens?.cacheWrite ?? 0),
      }),
      { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    )
    const costUsd = session.messages.reduce((sum, message) => sum + (message.costUsd ?? 0), 0)
    return {
      id: session.id,
      ...(session.parentID ? { parentID: session.parentID } : {}),
      directory: this.directory,
      ...(session.archived === undefined ? {} : { archived: session.archived }),
      projectID: this.projectID,
      model: { providerID: "mock", modelID: "mock-model" },
      tokens,
      costUsd,
    }
  }

  async pendingInput(sessionID: string): Promise<number> {
    return this.sessions.get(sessionID)?.pendingInput ?? 0
  }

  async pendingPermissions(sessionID: string) {
    return this.sessions.get(sessionID)?.permissions ?? []
  }

  async pendingForms(sessionID: string): Promise<number> {
    return this.sessions.get(sessionID)?.forms ?? 0
  }

  async sessionMessages(sessionID: string) {
    return (this.sessions.get(sessionID)?.messages ?? []).map((message) => ({
      id: message.id,
      type: message.type,
      ...(message.tokens ? { tokens: message.tokens } : {}),
      ...(message.costUsd === undefined ? {} : { costUsd: message.costUsd }),
    }))
  }

  async lastAssistantText(sessionID: string): Promise<string | undefined> {
    const messages = this.sessions.get(sessionID)?.messages ?? []
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message?.type === "assistant" && message.text) return message.text
    }
    return undefined
  }

  async admit(input: AdmitInput): Promise<{ inboxID?: string }> {
    await this.beforeAdmit?.()
    // A deterministic id makes a crash-retry idempotent, exactly like the real inbox.
    if (input.id && this.admitted.some((item) => item.id === input.id)) {
      const existing = this.admitted.find((item) => item.id === input.id)!
      return existing.metadata?.["inboxID"] ? { inboxID: String(existing.metadata["inboxID"]) } : {}
    }
    const inboxID = `ibx_${this.nextInbox++}`
    this.admitted.push({ ...input, metadata: { ...input.metadata, inboxID } })
    const session = this.sessions.get(input.sessionID)
    if (session) session.pendingInput += 1
    await this.afterAdmit?.(inboxID)
    return { inboxID }
  }

  async cancelAdmission(_sessionID: string, inboxID: string): Promise<void> {
    this.cancelledAdmissions.push(inboxID)
    for (const session of this.sessions.values()) {
      const admitted = this.admitted.filter((item) => item.metadata?.["inboxID"] === inboxID)
      if (admitted.length > 0) session.pendingInput = Math.max(0, session.pendingInput - admitted.length)
    }
  }

  async interrupt(sessionID: string, resume: boolean): Promise<void> {
    this.interrupts.push({ sessionID, resume })
    const session = this.sessions.get(sessionID)
    if (session) session.pendingInput = 0
  }

  async compact(sessionID: string): Promise<void> {
    this.compactions.push(sessionID)
  }

  async putInstructionEntry(sessionID: string, key: string, value: string): Promise<void> {
    const entries = this.instructionEntries.get(sessionID) ?? new Map<string, string>()
    entries.set(key, value)
    this.instructionEntries.set(sessionID, entries)
  }

  async removeInstructionEntry(sessionID: string, key: string): Promise<void> {
    this.instructionEntries.get(sessionID)?.delete(key)
  }

  async generateInSession(_sessionID: string, prompt: string): Promise<GenerateResult> {
    await this.beforeGenerate?.()
    this.generateCalls.push({ kind: "session", prompt })
    if (this.generateError) throw this.generateError
    const reply = this.reviewer(prompt)
    return typeof reply === "string" ? { text: reply } : reply
  }

  async generateStateless(input: { model: { providerID: string; modelID: string }; system?: string; prompt: string }): Promise<GenerateResult> {
    await this.beforeGenerate?.()
    this.generateCalls.push({ kind: "stateless", prompt: input.prompt })
    if (this.generateError) throw this.generateError
    const reply = this.reviewer(input.prompt)
    return typeof reply === "string" ? { text: reply } : reply
  }

  async assertPermission(input: { sessionID: string; action: string; resources: readonly string[] }): Promise<void> {
    this.permissionCalls.push({ action: input.action, resources: input.resources })
    if (this.permissionBehaviour === "deny") throw new Error("permission denied by the user")
    if (this.permissionBehaviour === "throw") throw new Error("permission request failed")
  }

  async workspace(): Promise<WorkspaceState> {
    return this.workspaceState
  }

  async nativeGoal(_sessionID: string): Promise<NativeGoalState | undefined> {
    return this.nativeGoalState
  }

  async pauseNativeGoal(_sessionID: string): Promise<boolean> {
    if (!this.nativeGoalState) return false
    this.nativeGoalState = { ...this.nativeGoalState, status: "paused" }
    return true
  }

  async modelCapabilities(_sessionID: string, reasoningEffort?: string): Promise<ModelCapabilityInfo | undefined> {
    const efforts = [...(this.modelSupport.reasoningEfforts ?? ["low", "medium", "high", "xhigh", "max"])]
    const variants = [...(this.modelSupport.variants ?? efforts)]
    const requestedOk = reasoningEffort === undefined || efforts.includes(reasoningEffort) || variants.includes(reasoningEffort)
    const baseCompatible = this.modelSupport.compatible ?? true
    return {
      providerID: this.modelSupport.providerID ?? "mock",
      modelID: this.modelSupport.modelID ?? "mock-model",
      variants,
      reasoningEfforts: efforts,
      tools: this.modelSupport.tools ?? true,
      ...(this.modelSupport.context !== undefined ? { context: this.modelSupport.context } : {}),
      ...(this.modelSupport.output !== undefined ? { output: this.modelSupport.output } : {}),
      compatible: baseCompatible && requestedOk,
      ...(this.modelSupport.reason ? { reason: this.modelSupport.reason } : !requestedOk ? { reason: `reasoning effort ${reasoningEffort} is not supported by this model` } : {}),
    }
  }

  async delegate(input: DelegateInput): Promise<DelegateResult> {
    this.delegated.push(input)
    if (this.delegationError) throw this.delegationError
    const sessionID = `ses_child_${this.delegated.length}`
    const session = this.createSession(sessionID, input.parentSessionID)
    if (input.directory) (session as { directory?: string }).directory = input.directory
    this.prompts.set(sessionID, [input.prompt])
    return { sessionID, ...(input.directory ? { directory: input.directory, worktree: input.directory } : {}) }
  }

  async cancelSession(sessionID: string): Promise<void> {
    this.cancelledSessions.push(sessionID)
    const session = this.sessions.get(sessionID)
    if (session) session.pendingInput = 0
  }

  async createWorktree(input: { name: string; branch?: string }): Promise<{ directory: string } | undefined> {
    const directory = `${this.directory}/.worktrees/${input.name.replace(/[^a-zA-Z0-9._/-]+/g, "-")}`
    this.worktrees.push({ name: input.name, directory })
    return { directory }
  }

  async removeWorktree(input: { directory: string; force?: boolean }): Promise<void> {
    const found = this.worktrees.find((item) => item.directory === input.directory)
    if (found) found.removed = true
  }

  /** Emit a host event through a controller. */
  event(event: HostEvent): HostEvent {
    return event
  }

  /** Helper for tests: background work list for an idle boundary. */
  background(...work: BackgroundWork[]): readonly BackgroundWork[] {
    return work
  }
}

export class FakeFileSystem implements FileSystemPort {
  readonly files = new Map<string, string>()
  private readonly watchers = new Map<number, { path: string; onChange: (path: string) => void }>()
  private nextId = 1

  write(path: string, content: string): void {
    this.files.set(path, content)
  }

  remove(path: string): void {
    this.files.delete(path)
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path)
  }

  async readFile(path: string, maxBytes: number): Promise<string | undefined> {
    const content = this.files.get(path)
    if (content === undefined) return undefined
    return content.slice(0, maxBytes)
  }

  watch(path: string, _options: { recursive: boolean }, onChange: (path: string) => void): FileWatchHandle {
    const id = this.nextId++
    this.watchers.set(id, { path, onChange })
    return {
      close: () => {
        this.watchers.delete(id)
      },
    }
  }

  /** Fire a change event for every watcher whose path matches. */
  emit(path: string): void {
    for (const watcher of [...this.watchers.values()]) {
      if (watcher.path === path || path.startsWith(`${watcher.path}/`)) watcher.onChange(path)
    }
  }

  get watcherCount(): number {
    return this.watchers.size
  }
}

export class FakeCommandRunner implements CommandRunner {
  readonly calls: { command: string; cwd: string; timeoutMs: number }[] = []
  private readonly handlers = new Map<string, CommandResult | ((command: string) => CommandResult)>()
  defaultResult: CommandResult = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, durationMs: 1 }

  on(command: string, result: CommandResult | ((command: string) => CommandResult)): void {
    this.handlers.set(command, result)
  }

  async run(input: { command: string; cwd: string; timeoutMs: number }): Promise<CommandResult> {
    this.calls.push(input)
    const handler = this.handlers.get(input.command)
    if (!handler) return this.defaultResult
    return typeof handler === "function" ? handler(input.command) : handler
  }
}

export function usage(input: number, output: number, costUsd?: number): UsageDelta {
  return { input, output, ...(costUsd === undefined ? {} : { costUsd }) }
}
