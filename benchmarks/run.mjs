/**
 * Reproducible benchmark: compares ordinary execution, native Goal Mode, Persistent Mode and a
 * bounded Ralph-style prompt loop on the same objective and the same deterministic mock model.
 *
 * What this measures:
 *   - model requests, wall-clock time and user prompts per strategy
 *   - whether completion is *verified* by the system or merely claimed by the model
 *   - duplicate execution (continuations admitted after the work was already done)
 *
 * What it does NOT measure: model quality or token cost. The mock provider returns fixed answers
 * and reports synthetic usage, so token figures are not meaningful. See docs/LIMITATIONS.md.
 *
 * Usage: OPENCODE_BIN=/path/to/opencode node benchmarks/run.mjs
 */
import { existsSync, rmSync } from "node:fs"
import path from "node:path"
import { startMockProvider } from "../tests/fixtures/mock-provider.mjs"
import { fileCheckCommand, freePort, killServer, makeProject, newSession, persistentCommand, removeProject, runState, startServer, waitFor, waitIdle } from "../tests/integration/lib.mjs"

const OPENCODE_BIN = process.env.OPENCODE_BIN ?? "opencode"
const results = []

async function scenario(name, fn) {
  const started = Date.now()
  try {
    const value = await fn()
    results.push({ name, ok: true, wallTimeMs: Date.now() - started, ...value })
  } catch (error) {
    results.push({ name, ok: false, wallTimeMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) })
  }
}

const provider = await startMockProvider()
const project = makeProject(provider.baseURL)
const port = await freePort()
const server = await startServer(project, port)
const client = server.client

try {
  const fileExists = () => existsSync(path.join(project, "BENCH.txt"))

  await scenario("ordinary", async () => {
    const session = await newSession(client)
    const before = provider.count
    await client.session.prompt({ sessionID: session.id, text: "Create BENCH.txt with the word done." })
    await waitIdle(client, session.id, 60_000)
    return {
      modelRequests: provider.count - before,
      userPrompts: 1,
      verified: false,
      completionClaimed: fileExists(),
      continuationsAfterDone: 0,
    }
  })

  await scenario("native-goal", async () => {
    rmSync(path.join(project, "BENCH.txt"), { force: true })
    const session = await newSession(client)
    const before = provider.count
    await client.session.command({ sessionID: session.id, name: "goal", text: "Create BENCH.txt with the word done." })
    const GoalRpc = {
      id: "opencode.goal",
      methods: {
        get: {
          input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
          output: { type: ["object", "null"] },
        },
      },
      events: {},
    }
    const goalRpc = client.rpc(GoalRpc)
    const goal = await waitFor(async () => {
      const fetched = await goalRpc.get({ sessionID: session.id })
      return fetched && fetched.status !== "active" ? fetched : undefined
    }, 90_000)
    return {
      modelRequests: provider.count - before,
      userPrompts: 1,
      verified: false,
      completionClaimed: goal.status === "complete",
      continuationsAfterDone: 0,
      note: "native goal's reviewer decides; the host runs no deterministic checks",
    }
  })

  await scenario("persistent", async () => {
    rmSync(path.join(project, "BENCH.txt"), { force: true })
    const session = await newSession(client)
    const before = provider.count
    await persistentCommand(client, session.id, `Create BENCH.txt with the word done. --check "${fileCheckCommand("BENCH.txt")}" --max-iterations 10`)
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && state.state !== "EXECUTING" ? state : undefined
    }, 90_000)
    return {
      modelRequests: provider.count - before,
      userPrompts: 1,
      verified: run.state === "COMPLETED",
      completionClaimed: run.state === "COMPLETED",
      continuationsAfterDone: Math.max(0, run.iteration - 1),
      checks: run.checkpoint?.testResults ?? [],
      reviewerCalls: run.usage.reviewerCalls,
    }
  })

  await scenario("ralph-loop", async () => {
    rmSync(path.join(project, "BENCH.txt"), { force: true })
    const session = await newSession(client)
    const before = provider.count
    let prompts = 0
    for (let turn = 0; turn < 4; turn++) {
      prompts++
      await client.session.prompt({
        sessionID: session.id,
        text: turn === 0 ? "Create BENCH.txt with the word done." : "Continue working toward the objective. Do not stop until it is done.",
      })
      await waitIdle(client, session.id, 60_000)
      if (fileExists()) break
    }
    return {
      modelRequests: provider.count - before,
      userPrompts: prompts,
      verified: false,
      completionClaimed: fileExists(),
      continuationsAfterDone: 0,
      note: "bounded loop: each iteration is a new user prompt with no verification",
    }
  })
} finally {
  killServer(server.child)
  await provider.close()
  removeProject(project)
}

console.log(JSON.stringify({ openCodeBin: OPENCODE_BIN, provider: "deterministic-mock", results }, null, 2))
console.log("")
console.log("| strategy | model requests | wall time (ms) | user prompts | verified |")
console.log("|---|---|---|---|---|")
for (const result of results)
  console.log(
    `| ${result.name} | ${result.modelRequests ?? "—"} | ${result.wallTimeMs} | ${result.userPrompts ?? "—"} | ${result.verified ? "yes" : "no"} |`,
  )
process.exit(results.every((result) => result.ok) ? 0 : 1)
