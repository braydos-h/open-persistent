/**
 * Optional real-model benchmark. It is never run by `npm test` or `npm run bench`.
 *
 * It compares four strategies on the same task and the same *external* verification command:
 *
 *   ordinary OpenCode, native Goal Mode, Persistent Mode, and a bounded Ralph-style prompt loop.
 *
 * Requirements:
 *   - OPENCODE_BIN: a real OpenCode 2.5.x binary
 *   - REAL_MODEL: provider/model available through the user's OpenCode configuration, e.g. openai/gpt-5
 *
 * Usage:
 *   REAL_MODEL=openai/gpt-5 OPENCODE_BIN=/path/to/opencode npm run bench:real
 *
 * Environment:
 *   REAL_BENCH_REPEATS=1       repetitions per strategy
 *   REAL_BENCH_TIMEOUT_MS      per-scenario timeout (default 600000)
 *   REAL_BENCH_RALPH_TURNS     maximum Ralph prompts (default 5)
 *
 * This calls a paid or locally hosted model. It is deliberately opt-in; results are not published
 * as product claims. See docs/BENCHMARKS.md.
 */
import { execFileSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import path from "node:path"
import { freePort, killServer, makeProject, newSession, persistentCommand, removeProject, runState, startServer, waitFor, waitIdle } from "../tests/integration/lib.mjs"

const OPENCODE_BIN = process.env.OPENCODE_BIN ?? "opencode"
const MODEL = process.env.REAL_MODEL
const REPEATS = Math.max(1, Number(process.env.REAL_BENCH_REPEATS ?? "1") || 1)
const TIMEOUT = Math.max(30_000, Number(process.env.REAL_BENCH_TIMEOUT_MS ?? "600000") || 600_000)
const RALPH_TURNS = Math.max(1, Number(process.env.REAL_BENCH_RALPH_TURNS ?? "5") || 5)

const modelSeparator = MODEL?.indexOf("/") ?? -1
if (!MODEL || modelSeparator <= 0 || modelSeparator === MODEL.length - 1) {
  console.error("REAL_MODEL must be provider/model (for example REAL_MODEL=openai/gpt-5).")
  process.exit(2)
}
const sessionModel = { providerID: MODEL.slice(0, modelSeparator), id: MODEL.slice(modelSeparator + 1) }
if (!existsSync(OPENCODE_BIN)) {
  console.error(`OPENCODE_BIN does not exist: ${OPENCODE_BIN}`)
  process.exit(2)
}

const OBJECTIVE = "Create a file named REAL_BENCH.txt whose entire content is the single word: done"
const VERIFY = "test -f REAL_BENCH.txt && [ \"$(cat REAL_BENCH.txt)\" = done ]"
const FILE = "REAL_BENCH.txt"

function verified(project) {
  try {
    execFileSync("sh", ["-c", VERIFY], { cwd: project, timeout: 10_000, stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** Count step events per session, including child sessions. */
function stepCounter(client) {
  const counts = new Map()
  const abort = new AbortController()
  const started = Date.now()
  const total = () => [...counts.values()].reduce((sum, value) => sum + value, 0)
  const loop = (async () => {
    try {
      for await (const event of client.event.subscribe({ types: ["session.step.ended"], signal: abort.signal })) {
        const sessionID = event?.data?.sessionID
        counts.set(sessionID, (counts.get(sessionID) ?? 0) + 1)
      }
    } catch {
      // The benchmark closes the subscription with the server.
    }
  })()
  return {
    total,
    elapsed: () => Date.now() - started,
    close: () => {
      abort.abort()
      void loop
    },
  }
}

const NativeGoalRpc = {
  id: "opencode.goal",
  methods: {
    get: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: { type: ["object", "null"] },
    },
  },
  events: {},
}

const results = []
const project = makeProject(null, { model: MODEL, mock: false })
const port = await freePort()
const server = await startServer(project, port)
const client = server.client

try {
  const scenario = async (name, run) => {
    for (let repeat = 0; repeat < REPEATS; repeat++) {
      rmSync(path.join(project, "REAL_BENCH.txt"), { force: true })
      const counter = stepCounter(client)
      const started = Date.now()
      try {
        const value = await run()
        results.push({
          name,
          repeat: repeat + 1,
          ok: true,
          wallTimeMs: Date.now() - started,
          modelRequests: counter.total(),
          externallyVerified: verified(project),
          ...value,
        })
      } catch (error) {
        results.push({
          name,
          repeat: repeat + 1,
          ok: false,
          wallTimeMs: Date.now() - started,
          modelRequests: counter.total(),
          externallyVerified: verified(project),
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        counter.close()
      }
    }
  }

  await scenario("ordinary", async () => {
    const session = await newSession(client, "real benchmark", sessionModel)
    await client.session.prompt({
      sessionID: session.id,
      text: `${OBJECTIVE}. Verify it yourself before you finish.`,
    })
    await waitIdle(client, session.id, TIMEOUT)
    return { userPrompts: 1, completionClaimed: existsSync(path.join(project, FILE)) }
  })

  await scenario("native-goal", async () => {
    const session = await newSession(client, "real benchmark", sessionModel)
    await client.session.command({ sessionID: session.id, name: "goal", text: OBJECTIVE })
    const goalRpc = client.rpc(NativeGoalRpc)
    const goal = await waitFor(async () => {
      const current = await goalRpc.get({ sessionID: session.id })
      return current && current.status !== "active" ? current : undefined
    }, TIMEOUT)
    return { userPrompts: 1, completionClaimed: goal.status === "complete", nativeStatus: goal.status }
  })

  await scenario("persistent", async () => {
    const session = await newSession(client, "real benchmark", sessionModel)
    await persistentCommand(client, session.id, `${OBJECTIVE}. --check ${JSON.stringify(VERIFY)} --max-iterations 12`)
    const run = await waitFor(async () => {
      const state = await runState(client, session.id)
      return state && ["COMPLETED", "FAILED", "PAUSED", "CANCELLED", "BLOCKED", "PAUSED"].includes(state.state)
        ? state
        : undefined
    }, TIMEOUT)
    return {
      userPrompts: 1,
      completionClaimed: run.state === "COMPLETED",
      persistentState: run.state,
      checks: run.checkpoint?.testResults ?? [],
      reviewerCalls: run.usage.reviewerCalls,
    }
  })

  await scenario("ralph-loop", async () => {
    const session = await newSession(client, "real benchmark", sessionModel)
    let prompts = 0
    for (let turn = 0; turn < RALPH_TURNS; turn++) {
      prompts++
      await client.session.prompt({
        sessionID: session.id,
        text:
          turn === 0
            ? `${OBJECTIVE}. Verify it yourself before you finish.`
            : `Continue working toward this objective. Run the verification yourself, then stop only if it passes:\n${OBJECTIVE}\nVerification: ${VERIFY}`,
      })
      await waitIdle(client, session.id, TIMEOUT)
      if (verified(project)) break
    }
    return { userPrompts: prompts, completionClaimed: verified(project), boundedTurns: RALPH_TURNS }
  })
} finally {
  killServer(server.child)
  removeProject(project)
}

console.log(JSON.stringify({ openCodeBin: OPENCODE_BIN, model: MODEL, repeats: REPEATS, results }, null, 2))
console.log("")
console.log("| strategy | model requests | wall time (ms) | user prompts | claimed | externally verified |")
console.log("|---|---|---|---|---|---|")
for (const result of results)
  console.log(
    `| ${result.name} | ${result.modelRequests ?? "—"} | ${result.wallTimeMs} | ${result.userPrompts ?? "—"} | ${result.completionClaimed ? "yes" : "no"} | ${result.externallyVerified ? "yes" : "no"} |`,
  )
process.exit(results.every((result) => result.ok) ? 0 : 1)
