/** Deterministic clock helpers shared by the runtime and the tests. */

import type { Clock, TimerHandle } from "./ports.js"

export function systemClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, Math.max(0, ms))
      // Never hold a process open for a wake timer.
      if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref()
      return { cancel: () => clearTimeout(timer) }
    },
    clearTimeout: (handle) => handle.cancel(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
  }
}

interface Scheduled {
  readonly id: number
  readonly at: number
  readonly fn: () => void
}

/**
 * Controllable clock for tests: time only advances when {@link ManualClock.advance} is called, and
 * every timer fires in scheduled order. Timers scheduled for the future survive `advance` calls.
 */
export class ManualClock implements Clock {
  private current: number
  private nextId = 1
  private readonly timers = new Map<number, Scheduled>()

  constructor(start = 1_700_000_000_000) {
    this.current = start
  }

  now(): number {
    return this.current
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.nextId++
    this.timers.set(id, { id, at: this.current + Math.max(0, ms), fn })
    return {
      cancel: () => {
        this.timers.delete(id)
      },
    }
  }

  clearTimeout(handle: TimerHandle): void {
    handle.cancel()
  }

  async sleep(ms: number): Promise<void> {
    this.advance(ms)
  }

  /** Advance time, firing every timer whose deadline has passed, in order. */
  advance(ms: number): void {
    const target = this.current + Math.max(0, ms)
    for (;;) {
      const due = [...this.timers.values()].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)
      const next = due[0]
      if (!next) break
      this.timers.delete(next.id)
      this.current = Math.max(this.current, next.at)
      next.fn()
    }
    this.current = target
  }

  /** Number of armed timers, used by tests to assert that a rest was cleaned up. */
  get pending(): number {
    return this.timers.size
  }
}
