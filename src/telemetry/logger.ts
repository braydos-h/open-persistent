import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname } from "node:path"
import type { LogLevel } from "../config.js"
import { LOG_LEVELS } from "../config.js"
import { redact } from "../core/goal-contract.js"

export interface LogRecord {
  readonly ts: number
  readonly level: LogLevel
  readonly event: string
  readonly message: string
  readonly runID?: string
  readonly sessionID?: string
  readonly data?: Record<string, unknown>
}

export type LogSink = (record: LogRecord) => void

export interface LoggerOptions {
  readonly level?: LogLevel
  readonly debug?: boolean
  readonly now?: () => number
  readonly sinks?: readonly LogSink[]
  readonly file?: string
  readonly maxFileBytes?: number
  readonly backups?: number
  readonly maxMemoryRecords?: number
}

function levelRank(level: LogLevel): number {
  const index = LOG_LEVELS.indexOf(level)
  return index < 0 ? 1 : index
}

function clean(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth-limit]"
  if (typeof value === "string") return redact(value).slice(0, 2_000)
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value
  if (value === undefined) return undefined
  if (value instanceof Error) return redact(value.message).slice(0, 1_000)
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => clean(item, depth + 1))
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 60)) {
      if (/secret|password|token|apikey|api_key|authorization/i.test(key) && !/tokens$/i.test(key)) {
        out[key] = "[redacted]"
      } else {
        out[key] = clean(item, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

/** Persist JSON lines to a file and rotate when the size limit is reached. */
export class RotatingLogFile {
  constructor(
    private readonly path: string,
    private readonly maxBytes: number,
    private readonly backups: number,
  ) {}

  write(line: string): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      this.rotateIfNeeded()
      appendFileSync(this.path, `${line}\n`, "utf8")
    } catch {
      // Logging must never break the plugin or the host.
    }
  }

  rotateIfNeeded(): void {
    if (!existsSync(this.path)) return
    let size = 0
    try {
      size = statSync(this.path).size
    } catch {
      return
    }
    if (size < this.maxBytes) return
    if (this.backups <= 0) {
      try {
        rmSync(this.path, { force: true })
      } catch {
        // Ignore rotation failures.
      }
      return
    }
    // Shift .N -> .N+1, dropping the oldest backup beyond the configured count.
    for (let index = this.backups - 1; index >= 1; index--) {
      const from = `${this.path}.${index}`
      const to = `${this.path}.${index + 1}`
      if (existsSync(from)) {
        try {
          if (existsSync(to)) rmSync(to, { force: true })
          renameSync(from, to)
        } catch {
          // Ignore a single failed rename; next rotation will retry.
        }
      }
    }
    try {
      const first = `${this.path}.1`
      if (existsSync(first)) rmSync(first, { force: true })
      renameSync(this.path, first)
    } catch {
      // Ignore.
    }
  }
}

/** Structured, redacted, bounded logger with level filtering and optional rotating file sink. */
export class StructuredLogger {
  private readonly level: LogLevel
  private readonly debug: boolean
  private readonly now: () => number
  private readonly sinks: LogSink[]
  private readonly records: LogRecord[] = []
  private readonly maxMemoryRecords: number
  private readonly file?: RotatingLogFile

  constructor(options: LoggerOptions = {}) {
    this.debug = options.debug === true
    this.level = this.debug ? "debug" : (options.level ?? "info")
    this.now = options.now ?? (() => Date.now())
    this.sinks = [...(options.sinks ?? [])]
    this.maxMemoryRecords = options.maxMemoryRecords ?? 500
    if (options.file) {
      this.file = new RotatingLogFile(options.file, options.maxFileBytes ?? 1_048_576, options.backups ?? 3)
    }
  }

  enabled(level: LogLevel): boolean {
    return levelRank(level) >= levelRank(this.level)
  }

  log(level: LogLevel, event: string, data?: Record<string, unknown>, message?: string): void {
    if (!this.enabled(level)) return
    const cleaned = data ? (clean(data) as Record<string, unknown>) : undefined
    const record: LogRecord = {
      ts: this.now(),
      level,
      event,
      message: redact(message ?? event).slice(0, 1_000),
      ...(typeof cleaned?.["runID"] === "string" ? { runID: cleaned["runID"] } : {}),
      ...(typeof cleaned?.["sessionID"] === "string" ? { sessionID: cleaned["sessionID"] } : {}),
      ...(cleaned ? { data: cleaned } : {}),
    }
    this.records.push(record)
    if (this.records.length > this.maxMemoryRecords) this.records.shift()
    for (const sink of this.sinks) {
      try {
        sink(record)
      } catch {
        // A failing sink never stops execution.
      }
    }
    if (this.file) {
      try {
        this.file.write(JSON.stringify(record))
      } catch {
        // Ignore I/O failures.
      }
    }
  }

  debugLog(event: string, data?: Record<string, unknown>, message?: string): void {
    this.log("debug", event, data, message)
  }

  info(event: string, data?: Record<string, unknown>, message?: string): void {
    this.log("info", event, data, message)
  }

  warn(event: string, data?: Record<string, unknown>, message?: string): void {
    this.log("warn", event, data, message)
  }

  error(event: string, data?: Record<string, unknown>, message?: string): void {
    this.log("error", event, data, message)
  }

  /** Bounded in-memory view used by reports and tests. */
  history(filter?: { runID?: string; level?: LogLevel; limit?: number }): readonly LogRecord[] {
    let records = [...this.records]
    if (filter?.runID) records = records.filter((record) => record.runID === filter.runID)
    if (filter?.level) records = records.filter((record) => levelRank(record.level) >= levelRank(filter.level!))
    if (filter?.limit !== undefined) records = records.slice(-Math.max(0, filter.limit))
    return records
  }

  /** Create a logger that automatically attaches run/session identity. */
  child(context: { runID?: string; sessionID?: string }): StructuredLogger {
    const parent = this
    const base = new StructuredLogger({ level: this.level, debug: this.debug, now: this.now, maxMemoryRecords: 100 })
    // Delegate rather than duplicate records/sinks: share the parent's record list and sinks by
    // wrapping the public methods.
    return Object.assign(base, {
      log: (level: LogLevel, event: string, data?: Record<string, unknown>, message?: string) =>
        parent.log(level, event, { ...context, ...(data ?? {}) }, message),
      history: (filter?: { runID?: string; level?: LogLevel; limit?: number }) =>
        parent.history({ ...context, ...(filter ?? {}) }),
    })
  }
}

/** Convenience adapter matching the controller's `(message, data)` log callback. */
export function controllerLogSink(logger: StructuredLogger): (message: string, data?: Record<string, unknown>) => void {
  return (message, data) => logger.info("controller", data, message)
}
