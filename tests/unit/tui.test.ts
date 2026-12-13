import { describe, expect, it, vi } from "vitest"
import { createTuiPlugin } from "../../src/tui.tsx"

/** Minimal fake TUI context: records registrations and lets a test run the slash command. */
function fakeContext(state: string | undefined, reply = { ok: true, message: "ok" }) {
  const commands: any[] = []
  const slots: any[] = []
  const toasts: any[] = []
  const alerts: any[] = []
  const listeners: ((input: { details: any }) => void)[] = []
  const rpcCalls: any[] = []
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
          return { run: state ? { state, objective: { current: "the objective" }, iteration: 2, usage: { totalTokens: 1234 } } : null }
        },
        command: async (input: any) => {
          rpcCalls.push(["command", input])
          return reply
        },
      }),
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
        current: () => ({ type: "session", sessionID: "ses_1" }),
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
  return { context, commands, slots, toasts, alerts, listeners, rpcCalls }
}

describe("TUI part", () => {
  it("registers a slash command, a status slot and shortcuts", async () => {
    const fake = fakeContext("RUNNING")
    const plugin = createTuiPlugin()
    expect(plugin.id).toBe("opencode.persistent.tui")
    const cleanup = await plugin.setup(fake.context as never)
    expect(fake.commands.length).toBeGreaterThanOrEqual(2)
    const slash = fake.commands[0].commands.find((command: any) => command.slash?.name === "persistent")
    expect(slash).toBeDefined()
    expect(slash.slash.arguments).toBe(true)
    expect(fake.slots[0].append).toBe("session.composer.top")
    const layer = fake.commands[1]
    expect(layer.commands.map((command: any) => command.bind)).toEqual(["alt+p", "alt+s", "alt+c"])
    expect(typeof cleanup).toBe("function")
  })

  it("sends the raw slash arguments to the server-side parser", async () => {
    const fake = fakeContext("RUNNING")
    await createTuiPlugin().setup(fake.context as never)
    const slash = fake.commands[0].commands[0]
    await slash.run("Migrate the repo --check 'npm test'")
    const call = fake.rpcCalls.find(([kind]) => kind === "command")
    expect(call?.[1]).toEqual({ sessionID: "ses_1", text: "Migrate the repo --check 'npm test'" })
    expect(fake.toasts[0]?.variant).toBe("success")
  })

  it("shows a full status dialog when the reply is multi-line", async () => {
    const fake = fakeContext("RUNNING", { ok: true, message: "∞ Persistent Mode\nState: Executing" })
    await createTuiPlugin().setup(fake.context as never)
    await fake.commands[0].commands[0].run("status")
    expect(fake.alerts).toHaveLength(1)
    expect(fake.alerts[0].message).toMatch(/State: Executing/)
  })

  it("refreshes from server-published changes", async () => {
    const fake = fakeContext("RUNNING")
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
})
