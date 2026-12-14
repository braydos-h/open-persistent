import { ManualClock } from "../core/clock.js"
import { PersistentController, type ControllerOptions } from "../core/controller.js"
import { MemoryStorage, RunStore } from "../persistence/store.js"
import { FakeCommandRunner, FakeFileSystem, FakeHost } from "./fake-host.js"

export * from "./fake-host.js"

export interface Harness {
  readonly host: FakeHost
  readonly fs: FakeFileSystem
  readonly commands: FakeCommandRunner
  readonly clock: ManualClock
  readonly storage: MemoryStorage
  readonly store: RunStore
  readonly controller: PersistentController
  readonly changes: string[]
  /** Simulate the runner consuming every admitted inbox item. */
  deliver(): void
  /** Let pending promises (timers, wakes, storage writes) settle. */
  flush(): Promise<void>
  /** Simulate a full turn: deliver input, record tool activity, append an assistant message, then fire the idle hook. */
  turn(
    sessionID: string,
    options?: {
      text?: string
      tools?: { tool: string; ok: boolean; signature: string; title?: string; error?: string }[]
      files?: string[]
      background?: Parameters<PersistentController["handleIdle"]>[1]
      usage?: { input?: number; output?: number; costUsd?: number }
    },
  ): Promise<Awaited<ReturnType<PersistentController["handleIdle"]>>>
  dispose(): Promise<void>
}

export function createHarness(overrides: Partial<ControllerOptions> = {}): Harness {
  const host = (overrides.host as FakeHost | undefined) ?? new FakeHost()
  const fs = (overrides.fs as FakeFileSystem | undefined) ?? new FakeFileSystem()
  const commands = (overrides.commands as FakeCommandRunner | undefined) ?? new FakeCommandRunner()
  const clock = (overrides.clock as ManualClock | undefined) ?? new ManualClock()
  const storage = new MemoryStorage()
  const store = overrides.store ?? new RunStore(storage)
  const changes: string[] = []
  let workspaceVersion = 0

  const controller = new PersistentController({
    host,
    store,
    clock,
    fs,
    commands,
    leaseMs: 60_000,
    defaultRestIntervalMs: 60_000,
    defaultRestPolls: 5,
    dedupWindowMs: 1_000,
    maxRestMs: 600_000,
    onChange: (contract) => changes.push(`${contract.state}:${contract.iteration}`),
    ...overrides,
  })

  return {
    host,
    fs,
    commands,
    clock,
    storage,
    store,
    controller,
    changes,
    deliver() {
      for (const session of host.sessions.values()) session.pendingInput = 0
    },
    async flush() {
      for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0))
    },
    async turn(sessionID, options = {}) {
      const session = host.sessions.get(sessionID)
      if (session) session.pendingInput = 0
      for (const tool of options.tools ?? [])
        await controller.handleEvent({
          type: "tool",
          sessionID,
          tool: tool.tool,
          ok: tool.ok,
          signature: tool.signature,
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.error ? { error: tool.error } : {}),
        })
      if (options.files || options.usage)
        await controller.handleEvent({
          type: "step.ended",
          sessionID,
          usage: { source: "step", ...(options.usage ?? {}) },
          files: options.files ?? [],
        })
      if (options.files)
        // A file change moves the workspace fingerprint, exactly as a real edit would.
        host.workspaceState = {
          changedFiles: options.files,
          fingerprint: `ws-${++workspaceVersion}`,
          vcs: "git",
          fingerprintKind: "content",
        }
      host.completeTurn(sessionID, {
        ...(options.text ? { text: options.text } : {}),
        ...(options.usage
          ? {
              tokens: {
                input: options.usage.input ?? 0,
                output: options.usage.output ?? 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              ...(options.usage.costUsd === undefined ? {} : { costUsd: options.usage.costUsd }),
            }
          : {}),
      })
      return controller.handleIdle(sessionID, options.background ?? [])
    },
    async dispose() {
      await controller.dispose()
    },
  }
}
