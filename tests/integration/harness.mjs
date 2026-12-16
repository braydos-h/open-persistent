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
  fileCheckCommand,
  freePort,
  killServer,
  makeProject,
  newSession,
  persistentCommand as command,
  removeProject,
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
  server = await startServer(project, port, { OPENCODE_PERSISTENT_LEASE_MS: "3000" })
  const client = server.client

  // --- Scenario A: autonomous completion -------------------------------------------------
  {
    const session = await newSession(client)
    const objective = "Create COMPLETED.txt for the user's task"
    const check = fileCheckCommand('"COMPLETED.txt"')
    await command(client, session.id, `${objective} --check ${JSON.stringify(check)} --max-iterations 8`)
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["COMPLETED", "FAILED", "PAUSED", "CANCELLED", "BLOCKED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.completion = {
      objective: run.objective.current,
      configuredChecks: run.verification.checks,
      maxIterations: run.budgets.maxIterations,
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
    await command(client, session.id, `Create CANCELLED.txt --check "${fileCheckCommand("CANCELLED.txt")}" --max-iterations 50`)
    await waitFor(async () => (await runState(client, session.id))?.state === "EXECUTING", 15_000)
    await command(client, session.id, "pause")
    const paused = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state?.state === "PAUSED" ? state : undefined
    }, 15_000)
    const afterPause = provider.count
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const stable = provider.count
    await command(client, session.id, "resume")
    await waitFor(async () => (await runState(client, session.id))?.state === "EXECUTING", 15_000)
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

  // --- Scenario C2: on/off/reset controls without restart ---------------------------------
  {
    const session = await newSession(client)
    await command(client, session.id, "Monitor the deployment --rest time:10m")
    await waitFor(async () => (await runState(client, session.id))?.state === "RESTING", 15_000)
    await command(client, session.id, "off")
    const disabled = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state?.state === "DISABLED" ? state : undefined
    }, 15_000)
    let refusedAfterOff = false
    try {
      await command(client, session.id, "another objective")
    } catch (error) {
      refusedAfterOff = /disabled|already/i.test(String(error))
    }
    await command(client, session.id, "on")
    await waitFor(async () => (await runState(client, session.id))?.state === "EXECUTING", 15_000)
    await command(client, session.id, "reset")
    const afterReset = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state === null || state === undefined ? true : undefined
    }, 15_000)
    results.extendedControls = {
      disabled: disabled.state,
      refusedAfterOff,
      resetCleared: Boolean(afterReset),
    }
  }

  // --- Scenario D: native goal conflict ---------------------------------------------------
  {
    const session = await newSession(client)
    await command(client, session.id, `Create CONFLICT.txt --check "${fileCheckCommand("CONFLICT.txt")}"`)
    await waitFor(async () => (await runState(client, session.id))?.state === "EXECUTING", 15_000)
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

  const cleanSteps = () => {
    for (const name of ["STEP1.txt", "STEP2.txt", "STEP3.txt"]) rmSync(path.join(project, name), { force: true })
  }

  // --- Scenario F: multi-iteration execution ---------------------------------------------
  {
    cleanSteps()
    const session = await newSession(client)
    await command(
      client,
      session.id,
      `Create the three step markers MOCK_MULTI --check "${fileCheckCommand("STEP3.txt")}" --max-iterations 8`,
    )
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["COMPLETED", "FAILED", "PAUSED", "CANCELLED", "BLOCKED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.multiIteration = {
      state: run.state,
      iteration: run.iteration,
      checks: run.checkpoint?.testResults ?? [],
      reviewerCalls: run.usage.reviewerCalls,
      tokens: run.usage.totalTokens,
    }
  }

  // --- Scenario G: context compaction mid-run --------------------------------------------
  {
    cleanSteps()
    const session = await newSession(client)
    await command(
      client,
      session.id,
      `Create the three step markers MOCK_MULTI MOCK_SLOW --check "${fileCheckCommand("STEP3.txt")}" --max-iterations 8`,
    )
    await waitFor(async () => {
      const state = await runState(client, session.id)
      return state?.state === "EXECUTING" && state.iteration >= 1 ? state : undefined
    }, 30_000)
    // Compact after at least one continuation, so the objective must survive a real compaction
    // between turns rather than being compacted before any work started.
    await client.session.compact({ sessionID: session.id })
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["COMPLETED", "FAILED", "PAUSED", "CANCELLED", "BLOCKED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.compaction = {
      state: run.state,
      iteration: run.iteration,
      checks: run.checkpoint?.testResults ?? [],
      stop: run.stopReason?.code ?? null,
    }
  }

  // --- Scenario H: failed verification never becomes completion --------------------------
  {
    const session = await newSession(client)
    await command(
      client,
      session.id,
      `This check must fail MOCK_FAIL_VERIFY --check "${fileCheckCommand("NEVER.txt")}" --max-iterations 8`,
    )
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["FAILED", "PAUSED", "PAUSED", "COMPLETED", "CANCELLED", "BLOCKED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.failedVerification = {
      state: run.state,
      stop: run.stopReason?.code ?? null,
      checks: run.checkpoint?.testResults ?? [],
      reviewerCalls: run.usage.reviewerCalls,
    }
  }

  // --- Scenario I: provider failure handling ---------------------------------------------
  {
    const session = await newSession(client)
    await command(client, session.id, `Fail the provider MOCK_PROVIDER_FAIL --check "${fileCheckCommand("NEVER.txt")}" --max-iterations 4`)
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["FAILED", "PAUSED", "PAUSED", "COMPLETED", "CANCELLED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.providerFailure = {
      state: run.state,
      stop: run.stopReason?.code ?? null,
      consecutiveFailures: run.consecutiveFailures,
    }
  }

  // --- Scenario J: permission denial on a verification command ---------------------------
  {
    const deniedProject = makeProject(provider.baseURL, {
      permissions: [
        { action: "edit", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    })
    const deniedPort = await freePort()
    const denied = await startServer(deniedProject, deniedPort, { OPENCODE_PERSISTENT_LEASE_MS: "3000" })
    try {
      const session = await newSession(denied.client)
      await command(
        denied.client,
        session.id,
        `Create a file but never run the shell check --check "${fileCheckCommand("ALLOWED.txt")}" --max-iterations 6`,
      )
      const run = await waitFor(async () => {
        const state = await runState(denied.client, session.id)
        return state && ["FAILED", "PAUSED", "COMPLETED", "CANCELLED", "BLOCKED", "PAUSED"].includes(state.state) ? state : undefined
      }, 90_000)
      results.permissionDenied = {
        state: run.state,
        stop: run.stopReason?.code ?? null,
        checks: run.checkpoint?.testResults ?? [],
        reviewerCalls: run.usage.reviewerCalls,
      }
    } finally {
      killServer(denied.child)
      removeProject(deniedProject)
    }
  }

  // --- Scenario K: process termination and restart recovery ------------------------------
  {
    cleanSteps()
    const session = await newSession(client)
    const beforeStart = provider.count
    await command(
      client,
      session.id,
      `Create the three step markers MOCK_MULTI --check "${fileCheckCommand("STEP3.txt")}" --auto-resume --max-iterations 8`,
    )
    await waitFor(async () => (await runState(client, session.id))?.state === "EXECUTING", 20_000)
    await waitFor(async () => provider.count > beforeStart, 20_000)
    const beforeKill = provider.count
    killServer(server.child)
    // The lease is configured at 3s for the harness; wait for it to expire before restarting.
    await new Promise((resolve) => setTimeout(resolve, 4_000))
    const restartedPort = await freePort()
    server = await startServer(project, restartedPort, { OPENCODE_PERSISTENT_LEASE_MS: "3000" })
    const restarted = server.client
    const run = await waitFor(async () => {
      const state = await runState(restarted, session.id)
      return state && ["COMPLETED", "FAILED", "PAUSED", "CANCELLED", "BLOCKED", "PAUSED"].includes(state.state) ? state : undefined
    }, 90_000)
    results.restart = {
      state: run.state,
      iteration: run.iteration,
      stop: run.stopReason?.code ?? null,
      callsBeforeKill: beforeKill,
      callsAfterRestart: provider.count - beforeKill,
      recovered:
        run.state === "COMPLETED" &&
        provider.count > beforeKill &&
        run.history.some((entry) => /restart|recover/i.test(entry.message)),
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
      killServer(plain.child)
      removeProject(plainProject)
    }
  }

  results.pluginLoaded = /Persistent Mode|persistent/.test(server.log())
} catch (error) {
  results.error = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)
  if (server) results.serverLog = server.log().slice(-6_000)
} finally {
  if (server) killServer(server.child)
  await provider.close()
  if (project) removeProject(project)
}

console.log(JSON.stringify(results, null, 2))
process.exit(results.error ? 1 : 0)
