/**
 * Integration harness: runs a real OpenCode server (pinned version) with this plugin installed and
 * a deterministic OpenAI-compatible mock provider. No paid model API is used.
 *
 * Usage:
 *   OPENCODE_BIN=/path/to/opencode node tests/integration/harness.mjs
 *
 * Prints one JSON object with the results of every scenario.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { startMockProvider } from "../fixtures/mock-provider.mjs"
import {
  freePort,
  makeProject,
  newSession,
  persistentCommand as command,
  runState,
  startServer,
  waitFor,
  waitIdle,
} from "./lib.mjs"

const results = {}
const provider = await startMockProvider()
let project
let server
try {
  project = makeProject(provider.baseURL)
  const port = await freePort()
  server = await startServer(project, port)
  const client = server.client

  // --- Scenario A: autonomous completion -------------------------------------------------
  {
    const session = await newSession(client)
    await command(client, session.id, 'Create COMPLETED.txt --check "test -f COMPLETED.txt" --max-iterations 8')
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["COMPLETED", "FAILED", "BUDGET_EXHAUSTED", "CANCELLED", "BLOCKED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.completion = {
      state: run.state,
      iteration: run.iteration,
      stop: run.stopReason?.code ?? null,
      checks: run.checkpoint?.testResults ?? [],
      criteria: run.criteria.length,
      modelCalls: run.usage.modelCalls,
      reviewerCalls: run.usage.reviewerCalls,
      tokens: run.usage.totalTokens,
    }
  }

  // --- Scenario B: resting makes no model calls, a file change wakes it -------------------
  {
    const session = await newSession(client)
    const before = provider.count
    await command(client, session.id, "Wait for the build marker --rest file:WAKE.txt")
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const resting = await runState(client, session.id)
    const duringRest = provider.count
    writeFileSync(path.join(project, "WAKE.txt"), "go\n")
    const woke = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && state.state !== "RESTING" ? state : undefined
    }, 30_000)
    results.resting = {
      stateWhileResting: resting?.state ?? null,
      modelCallsWhileResting: duringRest - before,
      stateAfterWake: woke.state,
      modelCallsAfterWake: provider.count - duringRest,
    }
  }

  // --- Scenario C: pause, resume, cancel --------------------------------------------------
  {
    const session = await newSession(client)
    await command(client, session.id, 'Create CANCELLED.txt --check "test -f CANCELLED.txt" --max-iterations 50')
    await waitFor(async () => (await runState(client, session.id))?.state === "RUNNING", 15_000)
    await command(client, session.id, "pause")
    const paused = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state?.state === "PAUSED" ? state : undefined
    }, 15_000)
    const afterPause = provider.count
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const stable = provider.count
    await command(client, session.id, "resume")
    await waitFor(async () => (await runState(client, session.id))?.state === "RUNNING", 15_000)
    await command(client, session.id, "cancel")
    const cancelled = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state?.state === "CANCELLED" ? state : undefined
    }, 15_000)
    const atCancel = provider.count
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    results.control = {
      paused: paused.state,
      callsWhilePaused: stable - afterPause,
      cancelled: cancelled.state,
      stop: cancelled.stopReason?.code ?? null,
      callsAfterCancel: provider.count - atCancel,
    }
  }

  // --- Scenario D: native goal conflict ---------------------------------------------------
  {
    const session = await newSession(client)
    await command(client, session.id, 'Create CONFLICT.txt --check "test -f CONFLICT.txt"')
    await waitFor(async () => (await runState(client, session.id))?.state === "RUNNING", 15_000)
    await client.session.command({ sessionID: session.id, name: "goal", text: "native goal objective" })
    const paused = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state?.state === "PAUSED" ? state : undefined
    }, 20_000)
    // Starting a second run must be refused while the native goal holds the session.
    let refused = false
    try {
      await command(client, session.id, "another objective")
    } catch (error) {
      refused = /native|already|active/i.test(String(error))
    }
    const goal = await runState(client, session.id)
    results.nativeGoal = {
      paused: paused.state,
      stop: goal?.stopReason?.code ?? null,
      refusedSecondStart: refused,
    }
  }

  // --- Scenario E: the plugin disabled leaves ordinary sessions working -------------------
  {
    const plainProject = makeProject(provider.baseURL, { plugins: false })
    const plainPort = await freePort()
    const plain = await startServer(plainProject, plainPort)
    try {
      const session = await plain.client.session.create({ title: "plain", model: { providerID: "mock", id: "mock-model" } })
      await plain.client.session.prompt({ sessionID: session.id, text: "Create PLAIN.txt with the word done." })
      await waitIdle(plain.client, session.id, 60_000)
      const messages = await plain.client.session.context({ sessionID: session.id })
      results.withoutPlugin = {
        messages: messages.length,
        wroteFile: existsSync(path.join(plainProject, "PLAIN.txt")),
        pluginParts: (await plain.client.plugin.list({})).data?.length ?? 0,
      }
    } finally {
      plain.child.kill("SIGKILL")
      rmSync(plainProject, { recursive: true, force: true })
    }
  }

  results.pluginLoaded = /Persistent Mode|persistent/.test(server.log())
} catch (error) {
  results.error = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)
  if (server) results.serverLog = server.log().slice(-6_000)
} finally {
  if (server) server.child.kill("SIGKILL")
  await provider.close()
  if (project) rmSync(project, { recursive: true, force: true })
}

console.log(JSON.stringify(results, null, 2))
process.exit(results.error ? 1 : 0)
