import type { Clock, CommandRunner, FileSystemPort, FileWatchHandle, TimerHandle, WorkspaceState } from "../core/ports.js"
import type { WaitCondition } from "../core/types.js"
import {
  backoffMs,
  dedupKey,
  isPollCondition,
  nextDueAt,
  pollCommand,
  pollsExhausted,
  validateCondition,
  type PollCondition,
} from "./conditions.js"
import { resolveWithin } from "../core/paths.js"
import { matchesEventFilter, sanitizeExternalData } from "../security/sanitization.js"

export interface WakeEvent {
  readonly runID: string
  readonly conditionID: string
  readonly kind: WaitCondition["kind"] | "rest-expired"
  readonly reason: string
  readonly detail: string
  readonly dedupKey: string
  readonly at: number
}

export interface SchedulerOptions {
  readonly clock: Clock
  readonly fs: FileSystemPort
  readonly commands?: CommandRunner
  readonly directory: string
  /** Read-only workspace snapshot for git-change monitoring. */
  readonly workspace?: () => Promise<WorkspaceState>
  /** Duplicate wake keys inside this window are dropped. */
  readonly dedupWindowMs: number
  /** File events are collapsed for this long before a wake is emitted. */
  readonly defaultDebounceMs: number
  /** Polling backoff cap. */
  readonly maxBackoffMs: number
  /** A rest longer than this emits a `rest-expired` wake so the controller can re-evaluate. */
  readonly maxRestMs: number
  /** How long an external poll command may run. */
  readonly externalTimeoutMs: number
  /** Maximum wakes accepted per run in `wakeRateWindowMs`; 0 disables the rate limit. */
  readonly wakeRateLimit?: number
  readonly wakeRateWindowMs?: number
  /** Permission gate for user-authored external poll commands. */
  readonly authorize?: (runID: string, command: string) => Promise<void>
  readonly onWake: (event: WakeEvent) => void | Promise<void>
  readonly onError?: (error: unknown, context: { runID: string; conditionID: string }) => void
}

interface Armed {
  readonly condition: WaitCondition
  readonly timers: TimerHandle[]
  readonly watchers: FileWatchHandle[]
  debounce?: TimerHandle
  pendingDetail: string
}

/**
 * Deterministic rest scheduler.
 *
 * Resting never calls a model: it arms timers, file watchers and bounded pollers, and emits a wake
 * event when one of them fires. Duplicate events are dropped, file events are debounced, polling
 * backs off, wakes are rate-limited, and every rest has a maximum duration and a cancellation path.
 */
export class RestScheduler {
  private readonly runs = new Map<string, Map<string, Armed>>()
  private readonly recent = new Map<string, number>()
  private readonly recentWakes = new Map<string, number[]>()
  private readonly restStarted = new Map<string, number>()
  private readonly expiries = new Map<string, TimerHandle>()

  constructor(private readonly options: SchedulerOptions) {}

  /** Arm every condition for a run. Replaces any conditions already armed for that run. */
  arm(runID: string, conditions: readonly WaitCondition[]): void {
    this.disarm(runID)
    if (conditions.length === 0) return
    const armed = new Map<string, Armed>()
    this.runs.set(runID, armed)
    this.restStarted.set(runID, this.options.clock.now())
    for (const condition of conditions) {
      const problem = validateCondition(condition)
      if (problem) {
        this.options.onError?.(new Error(`invalid wait condition: ${problem}`), { runID, conditionID: condition.id })
        continue
      }
      const entry: Armed = { condition, timers: [], watchers: [], pendingDetail: "" }
      armed.set(condition.id, entry)
      this.armCondition(runID, entry)
    }
    // Maximum rest duration, independent of the individual conditions. It is owned by the run, not
    // by an arbitrary condition, so invalid conditions or a consumed first condition cannot remove
    // the only bound on a rest.
    const expiry = this.options.clock.setTimeout(() => {
      void this.emit({
        runID,
        conditionID: "rest-expiry",
        kind: "rest-expired",
        reason: `rested for the maximum ${Math.round(this.options.maxRestMs / 1000)}s`,
        detail: "",
        dedupKey: `rest-expired:${runID}:${this.restStarted.get(runID) ?? 0}`,
        at: this.options.clock.now(),
      })
    }, this.options.maxRestMs)
    this.expiries.set(runID, expiry)
  }

  /** Cancel every timer and watcher for a run. Safe to call when nothing is armed. */
  disarm(runID: string): void {
    const expiry = this.expiries.get(runID)
    if (expiry) this.options.clock.clearTimeout(expiry)
    this.expiries.delete(runID)
    const armed = this.runs.get(runID)
    if (!armed) return
    for (const entry of armed.values()) {
      for (const timer of entry.timers) this.options.clock.clearTimeout(timer)
      for (const watcher of entry.watchers) watcher.close()
      if (entry.debounce) this.options.clock.clearTimeout(entry.debounce)
    }
    this.runs.delete(runID)
    this.restStarted.delete(runID)
  }

  disarmAll(): void {
    for (const runID of [...this.runs.keys()]) this.disarm(runID)
    this.recentWakes.clear()
  }

  /** Number of armed conditions for a run (tests assert that a cancelled rest leaves nothing behind). */
  armedCount(runID: string): number {
    return this.runs.get(runID)?.size ?? 0
  }

  isResting(runID: string): boolean {
    return this.runs.has(runID)
  }

  /** Update a condition in place (used after a poll advances the counter). */
  private update(runID: string, condition: WaitCondition): void {
    const armed = this.runs.get(runID)
    const entry = armed?.get(condition.id)
    if (!entry) return
    for (const timer of entry.timers) this.options.clock.clearTimeout(timer)
    for (const watcher of entry.watchers) watcher.close()
    if (entry.debounce) this.options.clock.clearTimeout(entry.debounce)
    entry.timers.length = 0
    entry.watchers.length = 0
    const next: Armed = { condition, timers: entry.timers, watchers: entry.watchers, pendingDetail: "" }
    armed!.set(condition.id, next)
    this.armCondition(runID, next)
  }

  private armCondition(runID: string, entry: Armed): void {
    const { condition } = entry
    switch (condition.kind) {
      case "time": {
        const delay = Math.max(0, condition.at - this.options.clock.now())
        entry.timers.push(
          this.options.clock.setTimeout(() => {
            void this.emit({
              runID,
              conditionID: condition.id,
              kind: "time",
              reason: condition.reason,
              detail: new Date(condition.at).toISOString(),
              dedupKey: dedupKey(condition, ""),
              at: this.options.clock.now(),
            })
          }, delay),
        )
        return
      }
      case "interval": {
        if (pollsExhausted(condition)) return
        const delay = Math.max(0, condition.nextAt - this.options.clock.now())
        entry.timers.push(
          this.options.clock.setTimeout(() => {
            const advanced = {
              ...condition,
              polls: condition.polls + 1,
              nextAt: this.options.clock.now() + condition.everyMs,
            }
            void this.emit({
              runID,
              conditionID: condition.id,
              kind: "interval",
              reason: condition.reason,
              detail: `poll ${advanced.polls}/${condition.maxPolls}`,
              dedupKey: dedupKey(advanced, ""),
              at: this.options.clock.now(),
            })
            if (!pollsExhausted(advanced)) this.update(runID, advanced)
          }, delay),
        )
        return
      }
      case "file": {
        const debounceMs = condition.debounceMs || this.options.defaultDebounceMs
        const path = resolveWithin(this.options.directory, condition.path)
        if (!path) {
          this.options.onError?.(new Error(`file condition escapes the run directory: ${condition.path}`), {
            runID,
            conditionID: condition.id,
          })
          return
        }
        const handle = this.options.fs.watch(
          path,
          { recursive: condition.recursive },
          (changed) => {
            entry.pendingDetail = changed
            if (entry.debounce) this.options.clock.clearTimeout(entry.debounce)
            const timer = this.options.clock.setTimeout(() => {
              void this.emit({
                runID,
                conditionID: condition.id,
                kind: "file",
                reason: condition.reason,
                detail: entry.pendingDetail,
                dedupKey: dedupKey(condition, entry.pendingDetail),
                at: this.options.clock.now(),
              })
            }, debounceMs)
            entry.debounce = timer
          },
        )
        entry.watchers.push(handle)
        return
      }
      case "external":
      case "git":
      case "github-issue":
      case "github-pr":
      case "ci":
      case "process": {
        if (pollsExhausted(condition)) return
        const delay = Math.max(0, condition.nextAt - this.options.clock.now())
        entry.timers.push(
          this.options.clock.setTimeout(() => {
            void this.pollCondition(runID, condition)
          }, delay),
        )
        return
      }
      case "background":
      case "user":
      case "mcp":
        // Event-driven: the controller forwards host events through `notify`.
        return
    }
  }

  private async pollCondition(runID: string, condition: Exclude<PollCondition, { kind: "interval" }>): Promise<void> {
    if (condition.kind === "git") {
      await this.pollGit(runID, condition)
      return
    }
    const command = pollCommand(condition)
    if (!command) {
      this.options.onError?.(new Error(`${condition.kind} condition has no poll command`), { runID, conditionID: condition.id })
      return
    }
    await this.pollCommand(runID, condition, command)
  }

  private async pollGit(runID: string, condition: Extract<WaitCondition, { kind: "git" }>): Promise<void> {
    if (!this.options.workspace) {
      this.options.onError?.(new Error("git wait conditions need workspace access"), { runID, conditionID: condition.id })
      return
    }
    let fingerprint: string
    try {
      const workspace = await this.options.workspace()
      const files = condition.path
        ? workspace.changedFiles.filter((file) => file === condition.path || file.startsWith(`${condition.path}/`))
        : workspace.changedFiles
      fingerprint = `${workspace.fingerprint}:${[...files].sort().join(",")}`
    } catch (error) {
      this.options.onError?.(error, { runID, conditionID: condition.id })
      return
    }
    await this.finishPoll(runID, condition, fingerprint, false)
  }

  private async pollCommand(runID: string, condition: Exclude<PollCondition, { kind: "interval" | "git" }>, command: string): Promise<void> {
    const runner = this.options.commands
    if (!runner) {
      this.options.onError?.(new Error(`${condition.kind} wait conditions need a command runner`), { runID, conditionID: condition.id })
      return
    }
    try {
      // External/monitor pollers still go through the host's permission system before anything is
      // spawned. A denial stops the poller; it is never retried unapproved.
      await this.options.authorize?.(runID, command)
    } catch (error) {
      this.options.onError?.(error, { runID, conditionID: condition.id })
      return
    }
    let fingerprint: string
    let matchesFilter = true
    try {
      const result = await runner.run({
        command,
        cwd: this.options.directory,
        timeoutMs: this.options.externalTimeoutMs,
      })
      const output = sanitizeExternalData(result.stdout.trim(), 4_000)
      fingerprint = sanitizeExternalData(`${result.exitCode}:${output}`, 4_000)
      const filter = "filter" in condition ? condition.filter : undefined
      matchesFilter = matchesEventFilter(filter, fingerprint)
    } catch (error) {
      this.options.onError?.(error, { runID, conditionID: condition.id })
      return
    }
    await this.finishPoll(runID, condition, fingerprint, !matchesFilter)
  }

  private async finishPoll(
    runID: string,
    condition: Exclude<PollCondition, { kind: "interval" }>,
    fingerprint: string,
    suppressWake: boolean,
  ): Promise<void> {
    const changed = condition.lastFingerprint !== undefined && condition.lastFingerprint !== fingerprint
    const nextInterval = backoffMs(condition.intervalMs, condition.polls, this.options.maxBackoffMs)
    const advanced = {
      ...condition,
      polls: condition.polls + 1,
      nextAt: this.options.clock.now() + nextInterval,
      lastFingerprint: fingerprint,
    }
    if (changed && !suppressWake) {
      await this.emit({
        runID,
        conditionID: condition.id,
        kind: condition.kind,
        reason: condition.reason,
        detail: sanitizeExternalData(fingerprint, 500),
        dedupKey: dedupKey(advanced, fingerprint),
        at: this.options.clock.now(),
      })
    }
    if (!pollsExhausted(advanced)) this.update(runID, advanced)
  }

  /**
   * Forward a host event to any matching condition.
   * Returns the number of conditions the event matched.
   */
  async notify(
    runID: string,
    event: { kind: "background" | "user" | "mcp"; detail: string; work?: string; server?: string; event?: string; filter?: string },
  ): Promise<number> {
    const armed = this.runs.get(runID)
    if (!armed) return 0
    let matched = 0
    for (const entry of [...armed.values()]) {
      const { condition } = entry
      if (condition.kind !== event.kind) continue
      if (condition.kind === "background" && event.work && condition.work !== event.work) continue
      if (condition.kind === "mcp" && (condition.server !== event.server || condition.event !== event.event)) continue
      const filter = condition.kind === "mcp" ? condition.filter : event.filter
      if (!matchesEventFilter(filter, event.detail)) continue
      matched++
      await this.emit({
        runID,
        conditionID: condition.id,
        kind: condition.kind,
        reason: condition.reason,
        detail: sanitizeExternalData(event.detail, 500),
        dedupKey: dedupKey(condition, event.detail),
        at: this.options.clock.now(),
      })
    }
    return matched
  }

  private async emit(event: WakeEvent): Promise<void> {
    const last = this.recent.get(event.dedupKey)
    if (last !== undefined && event.at - last < this.options.dedupWindowMs) return
    const limit = this.options.wakeRateLimit ?? 0
    if (limit > 0) {
      const windowMs = Math.max(1, this.options.wakeRateWindowMs ?? 60_000)
      const recent = (this.recentWakes.get(event.runID) ?? []).filter((at) => event.at - at < windowMs)
      if (recent.length >= limit) {
        this.recentWakes.set(event.runID, recent)
        this.options.onError?.(new Error(`wake rate limit (${limit} per ${windowMs}ms) reached`), {
          runID: event.runID,
          conditionID: event.conditionID,
        })
        return
      }
      recent.push(event.at)
      this.recentWakes.set(event.runID, recent)
    }
    this.recent.set(event.dedupKey, event.at)
    // Keep the dedup table bounded.
    if (this.recent.size > 512) {
      const cutoff = event.at - this.options.dedupWindowMs
      for (const [key, at] of this.recent) if (at < cutoff) this.recent.delete(key)
    }
    // A condition fires once: drop it before waking so a second event cannot double-execute.
    const armed = this.runs.get(event.runID)
    const entry = armed?.get(event.conditionID)
    if (entry) {
      for (const timer of entry.timers) this.options.clock.clearTimeout(timer)
      for (const watcher of entry.watchers) watcher.close()
      if (entry.debounce) this.options.clock.clearTimeout(entry.debounce)
      armed!.delete(event.conditionID)
    }
    try {
      await this.options.onWake(event)
    } catch (error) {
      this.options.onError?.(error, { runID: event.runID, conditionID: event.conditionID })
    }
  }
}

export function nextWakeAt(conditions: readonly WaitCondition[]): number | undefined {
  let earliest: number | undefined
  for (const condition of conditions) {
    if (isPollCondition(condition) && pollsExhausted(condition)) continue
    const due = nextDueAt(condition)
    if (due === undefined) continue
    if (earliest === undefined || due < earliest) earliest = due
  }
  return earliest
}
