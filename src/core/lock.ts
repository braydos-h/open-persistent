/**
 * A keyed async mutex.
 *
 * Persistent Mode mutates durable state from several asynchronous paths: idle boundaries,
 * lifecycle commands, lease renewals, recovery and scheduled wakes. Storage has no compare-and-set
 * primitive, so every read-modify-write must be serialised inside one process. This utility is that
 * serialisation point.
 *
 * Two scopes are used deliberately:
 *
 * - `state:<runID>` guards a read -> decide -> guarded write. It is held only for the duration of a
 *   durable mutation, never across a model call, so a user command never waits for a reviewer.
 * - `boundary:<runID>` guards the admission decision itself, so two idle hooks or a wake cannot
 *   both decide to continue the same run inside one process.
 *
 * The lock is not a distributed lock. A second server process is kept out by the durable lease and
 * the guarded write; see `docs/LIMITATIONS.md`.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  /** Run `fn` with exclusive access to `key`. Queued callers run in arrival order. */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tails.set(key, gate)
    try {
      await previous
      return await fn()
    } finally {
      release?.()
      if (this.tails.get(key) === gate) this.tails.delete(key)
    }
  }

  /** Test/observability helper: keys with a queued or running operation. */
  get size(): number {
    return this.tails.size
  }
}

/** Shared within one module instance. A plugin reload creates a new instance, so the durable
 * lease and guarded writes remain the cross-instance guarantee. */
export const PROCESS_MUTEX = new KeyedMutex()

export function stateKey(runID: string): string {
  return `state:${runID}`
}

export function boundaryKey(runID: string): string {
  return `boundary:${runID}`
}

export function sessionKey(sessionID: string): string {
  return `session:${sessionID}`
}
