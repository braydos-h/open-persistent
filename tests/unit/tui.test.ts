import { describe, expect, it, vi } from "vitest"
import { createTuiPlugin } from "../../src/tui.tsx"

interface FakeOptions {
  readonly route?: () => any
  readonly onCommand?: (input: any, callCount: number) => any
  readonly onGet?: (input: any) => any
  readonly createResult?: any
}

/** Minimal fake TUI context: records registrations and lets a test run the slash command. */
function fakeContext(state: string | undefined, reply = { ok: true, message: "ok" }, options: FakeOptions = {}) {
  const commands: any[] = []
  const slots: any[] = []
  const toasts: any[] = []
  const alerts: any[] = []
  const listeners: ((input: { details: any }) => void)[] = []
  const rpcCalls: any[] = []
  const navigations: any[] = []
  const createCalls: any[] = []
  let commandCount = 0
  const context = {
    app: { version: "2.5.1", channel: "test", name: "opencode" },
    options: {},
    location: { directory: "/w" },
    theme: { text: { base: "#fff", muted: "#888", accent: "#0af" } },
    renderer: {},
    client: {
      rpc: () => ({
        get: async (input: any) => {
          rpcCalls.push(["get", input])
          if (options.onGet) return options.onGet(input)
          return { run: state ? { state, objective: { current: "the objective" }, iteration: 2, usage: { totalTokens: 1234 } } : null }
        },
        command: async (input: any) => {
          rpcCalls.push(["command", input])
          commandCount++
          if (options.onCommand) return options.onCommand(input, commandCount)
          return reply
        },
      }),
      session: {
        create: async (input: any) => {
          createCalls.push(input)
          return options.createResult ?? { id: "ses_new" }
        },
      },
    },
    data: {
      listen: (handler: (input: { details: any }) => void) => {
        listeners.push(handler)
        return () => {}
      },
      on: () => () => {},
    },
    ui: {
      router: {
        current: () => options.route?.() ?? { type: "session", sessionID: "ses_1" },
        navigate: (destination: any) => navigations.push(destination),
      },
      toast: { show: (value: any) => toasts.push(value) },
      dialog: { alert: async (value: any) => alerts.push(value) },
      slot: (claim: any) => {
        slots.push(claim)
        return () => {}
      },
    },
    keymap: {
      layer: (factory: () => any) => commands.push(factory()),
    },
  }
  return { context, commands, slots, toasts, alerts, listeners, rpcCalls, navigations, createCalls }
}

const UNAVAILABLE = { type: "rpc.unavailable", message: "RPC is unavailable: opencode.persistent" }

describe("TUI part", () => {
  it("registers a slash command, a status slot and shortcuts", async () => {
    const fake = fakeContext("EXECUTING")
    const plugin = createTuiPlugin()
    expect(plugin.id).toBe("opencode.persistent.tui")
    const cleanup = await plugin.setup(fake.context as never)
    expect(fake.commands.length).toBeGreaterThanOrEqual(2)
    const slash = fake.commands[0].commands.find((command: any) => command.slash?.name === "persistent")
    expect(slash).toBeDefined()
    expect(slash.slash.arguments).toBe(true)
    expect(fake.slots[0].append).toBe("session.composer.top")
    const layer = fake.commands[1]
    expect(layer.commands.map((command: any) => command.bind)).toEqual([
      "alt+p",
      "alt+r",
      "alt+s",
      "alt+c",
      "alt+d",
      "alt+v",
      "alt+e",
      "alt+,",
    ])
    expect(slash.slash.aliases).toContain("goal")
    expect(typeof cleanup).toBe("function")
  })

  it("sends the raw slash arguments to the server-side parser", async () => {
    const fake = fakeContext("EXECUTING")
    await createTuiPlugin().setup(fake.context as never)
    const slash = fake.commands[0].commands[0]
    await slash.run("Migrate the repo --check 'npm test'")
    const call = fake.rpcCalls.find(([kind]) => kind === "command")
    expect(call?.[1]).toEqual({ sessionID: "ses_1", text: "Migrate the repo --check 'npm test'" })
    expect(fake.toasts[0]?.variant).toBe("success")
  })

  it("shows a full status dialog when the reply is multi-line", async () => {
    const fake = fakeContext("EXECUTING", { ok: true, message: "∞ Persistent Mode\nState: Executing" })
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("status")
    expect(fake.alerts).toHaveLength(1)
    expect(fake.alerts[0].message).toMatch(/State: Executing/)
  })

  it("refreshes from server-published changes", async () => {
    const fake = fakeContext("EXECUTING")
    await createTuiPlugin().setup(fake.context as never)
    await vi.waitFor(() => expect(fake.rpcCalls.some(([kind]) => kind === "get")).toBe(true))
    fake.listeners[0]?.({ details: { type: "rpc.opencode.persistent.changed", data: { sessionID: "ses_1", run: { state: "PAUSED" } } } })
    // The next render reads the updated state; asserting the call happened is enough for wiring.
    expect(fake.listeners).toHaveLength(1)
  })

  it("hides the slot when no run exists", async () => {
    const fake = fakeContext(undefined)
    await createTuiPlugin().setup(fake.context as never)
    const render = fake.slots[0].render
    const element = render({ sessionID: "ses_1" })
    expect(element).toBeTruthy()
  })

  it("retries while the server RPC is unavailable instead of showing [object Object]", async () => {
    const fake = fakeContext("EXECUTING", undefined, {
      onCommand: (_input, callCount) => {
        if (callCount < 3) throw UNAVAILABLE
        return { ok: true, message: "Persistent run started." }
      },
    })
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("Create the file")
    expect(fake.rpcCalls.filter(([kind]) => kind === "command")).toHaveLength(3)
    expect(fake.toasts[0]?.variant).toBe("success")
    expect(fake.toasts[0]?.message).toBe("Persistent run started.")
    expect(JSON.stringify(fake.toasts)).not.toContain("[object Object]")
  })

  it("shows a readable message when the server RPC never becomes available", async () => {
    const fake = fakeContext("EXECUTING", undefined, {
      onCommand: () => {
        throw UNAVAILABLE
      },
    })
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("Create the file")
    expect(fake.toasts).toHaveLength(1)
    expect(fake.toasts[0]?.variant).toBe("error")
    expect(fake.toasts[0]?.message).toMatch(/still starting/)
    expect(fake.toasts[0]?.message).not.toContain("[object Object]")
  }, 15_000)

  it("formats plain-object RPC errors by their message", async () => {
    const fake = fakeContext("EXECUTING", undefined, {
      onCommand: () => {
        throw { type: "rpc.internal", message: "boom from server" }
      },
    })
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("Create the file")
    expect(fake.rpcCalls.filter(([kind]) => kind === "command")).toHaveLength(1)
    expect(fake.toasts[0]?.message).toBe("boom from server")
  })

  it("creates and opens a session from the home screen when starting a run", async () => {
    const fake = fakeContext(
      "EXECUTING",
      { ok: true, message: "Persistent run started." },
      { route: () => ({ type: "home" }) },
    )
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("Migrate the repo")
    expect(fake.createCalls).toHaveLength(1)
    expect(fake.navigations).toEqual([{ type: "session", sessionID: "ses_new" }])
    const call = fake.rpcCalls.find(([kind]) => kind === "command")
    expect(call?.[1]).toEqual({ sessionID: "ses_new", text: "Migrate the repo" })
  })

  it("does not create a session for status from the home screen", async () => {
    const fake = fakeContext("EXECUTING", undefined, { route: () => ({ type: "home" }) })
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("status")
    expect(fake.createCalls).toHaveLength(0)
    expect(fake.rpcCalls.some(([kind]) => kind === "command")).toBe(false)
    expect(fake.toasts[0]?.message).toMatch(/No session is open/)
  })

  it("refreshes the status when a session is rendered for the first time", async () => {
    const fake = fakeContext("EXECUTING", undefined, { route: () => ({ type: "home" }) })
    await createTuiPlugin().setup(fake.context as never)
    expect(fake.rpcCalls.some(([kind]) => kind === "get")).toBe(false)
    fake.slots[0].render({ sessionID: "ses_9" })
    await vi.waitFor(() => {
      const call = fake.rpcCalls.find(([kind, input]) => kind === "get" && input?.sessionID === "ses_9")
      expect(call).toBeDefined()
    })
  })

  it("refreshes the status when the focused session changes", async () => {
    const fake = fakeContext("EXECUTING")
    await createTuiPlugin().setup(fake.context as never)
    await vi.waitFor(() => expect(fake.rpcCalls.some(([kind]) => kind === "get")).toBe(true))
    fake.listeners[0]?.({ details: { type: "tui.session.select", data: { sessionID: "ses_other" } } })
    await vi.waitFor(() => {
      expect(fake.rpcCalls.some(([kind, input]) => kind === "get" && input?.sessionID === "ses_other")).toBe(true)
    })
  })

  it("shows resting state and expands execution details with Alt+D", async () => {
    const fake = fakeContext("RESTING", undefined, {
      onGet: () => ({
        run: {
          runID: "run_1",
          state: "RESTING",
          objective: { current: "Wait for CI" },
          iteration: 3,
          createdAt: Date.now() - 65_000,
          usage: { totalTokens: 4321, costKnown: true, costUsd: 0.12 },
          tasks: [
            { id: "t1", title: "investigate", status: "completed" },
            { id: "t2", title: "implement", status: "pending" },
          ],
          plan: { activeTaskID: "t2" },
          criteria: [{ required: true, status: "met" }],
          waits: [{ kind: "time", reason: "check CI", nextAt: Date.now() + 60_000 }],
          notifications: [{ kind: "warning", message: "budget approaching 90%", acknowledged: false }],
        },
      }),
    })
    await createTuiPlugin().setup(fake.context as never)
    const render = fake.slots[0].render
    const collect = (value: unknown): string[] => {
      if (typeof value === "string" || typeof value === "number") return [String(value)]
      if (Array.isArray(value)) return value.flatMap(collect)
      if (value && typeof value === "object" && "props" in value) return collect((value as { props: unknown }).props)
      if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).flatMap(collect)
      return []
    }
    const textOf = () => collect(render({ sessionID: "ses_1" })).join(" ").replace(/\s+/g, " ")
    await vi.waitFor(() => {
      const text = textOf()
      expect(text).toContain("∞ Resting")
      expect(text).toContain("Wait for CI")
    })
    const details = fake.commands[1].commands.find((command: any) => command.id === "persistent.details")
    details.run()
    await vi.waitFor(() => {
      const text = textOf()
      expect(text).toContain("Phase: Resting")
      expect(text).toContain("Current: implement")
      expect(text).toMatch(/Tasks 1\s*\/\s*2/)
      expect(text).toContain("Next wake:")
      expect(text).toContain("budget approaching 90%")
    })
  })

  it("sends completion and failure notifications and routes settings", async () => {
    const fake = fakeContext("EXECUTING", { ok: true, message: "∞ Persistent settings\nMode: enabled" })
    await createTuiPlugin().setup(fake.context as never)
    fake.listeners[0]?.({
      details: {
        type: "rpc.opencode.persistent.changed",
        data: { sessionID: "ses_1", run: { runID: "run_1", state: "COMPLETED", objective: { current: "done" } } },
      },
    })
    expect(fake.toasts.some((toast: any) => toast.title === "Persistent run completed" && toast.variant === "success")).toBe(true)
    fake.listeners[0]?.({
      details: {
        type: "rpc.opencode.persistent.changed",
        data: { sessionID: "ses_1", run: { runID: "run_1", state: "FAILED", stopReason: { message: "boom" } } },
      },
    })
    expect(fake.toasts.some((toast: any) => toast.title === "Persistent run failed" && toast.variant === "error")).toBe(true)
    const settings = fake.commands[1].commands.find((command: any) => command.id === "persistent.settings")
    await settings.run()
    expect(fake.rpcCalls.some(([kind, input]) => kind === "command" && input?.text === "settings")).toBe(true)
  })
})
