import { describe, expect, it } from "vitest"
import { parseCommand, parseDuration, tokenize, HELP } from "../../src/plugin/command.js"

const now = 1_700_000_000_000
const context = { now }

describe("command parser", () => {
  it("parses management subcommands", () => {
    expect(parseCommand("", context).kind).toBe("status")
    expect(parseCommand("status", context).kind).toBe("status")
    expect(parseCommand("pause", context).kind).toBe("pause")
    expect(parseCommand("resume", context).kind).toBe("resume")
    expect(parseCommand("cancel", context).kind).toBe("cancel")
    expect(parseCommand("stop", context).kind).toBe("cancel")
    expect(parseCommand("help", context).kind).toBe("help")
    expect(parseCommand("checkpoint", context).kind).toBe("checkpoint")
  })

  it("parses an objective with flags and quoted values", () => {
    const parsed = parseCommand(
      'Migrate the repo to TypeScript --constraint "keep the public API" --criterion "all tests pass" --check "npm test" --max-iterations 25 --max-tokens 1000000 --max-wall 2h --takeover --auto-resume',
      context,
    )
    expect(parsed.kind).toBe("start")
    if (parsed.kind !== "start") return
    expect(parsed.options.objective).toBe("Migrate the repo to TypeScript")
    expect(parsed.options.constraints).toEqual(["keep the public API"])
    expect(parsed.options.criteria).toEqual(["all tests pass"])
    expect(parsed.options.checks).toEqual([{ id: "check1", kind: "command", target: "npm test", required: true, timeoutMs: 600_000 }])
    expect(parsed.options.budgets).toMatchObject({ maxIterations: 25, maxTotalTokens: 1_000_000, maxWallTimeMs: 7_200_000 })
    expect(parsed.options.takeover).toBe(true)
    expect(parsed.options.autoResumeAfterRestart).toBe(true)
  })

  it("parses rest conditions", () => {
    const parsed = parseCommand("wait for the build --rest file:build/status.json", context)
    expect(parsed.kind).toBe("start")
    if (parsed.kind !== "start") return
    expect(parsed.options.restUntil?.[0]?.kind).toBe("file")

    const interval = parseCommand("watch --rest interval:5m", context)
    if (interval.kind !== "start") throw new Error("expected start")
    expect(interval.options.restUntil?.[0]).toMatchObject({ kind: "interval", everyMs: 300_000 })

    const external = parseCommand('watch --rest "external:gh run list@2m"', context)
    if (external.kind !== "start") throw new Error("expected start")
    expect(external.options.restUntil?.[0]).toMatchObject({ kind: "external", command: "gh run list", intervalMs: 120_000 })

    const time = parseCommand("wait --rest time:10m", context)
    if (time.kind !== "start") throw new Error("expected start")
    expect(time.options.restUntil?.[0]).toMatchObject({ kind: "time", at: now + 600_000 })
  })

  it("rejects traversal in a file wake condition", () => {
    const parsed = parseCommand("watch --rest file:../../etc/passwd", context)
    if (parsed.kind !== "start") throw new Error("expected start")
    expect(parsed.options.restUntil).toBeUndefined()
  })

  it("treats a control word followed by text as an objective, not a command", () => {
    const paused = parseCommand("pause the CI pipeline when it is flaky", context)
    expect(paused.kind).toBe("start")
    if (paused.kind === "start") expect(paused.options.objective).toBe("pause the CI pipeline when it is flaky")
    const status = parseCommand("status of the repository", context)
    expect(status.kind).toBe("start")
    expect(parseCommand("cancel", context).kind).toBe("cancel")
  })

  it("parses budget changes and ignores unknown keys", () => {
    const parsed = parseCommand("budget maxIterations=200 maxTotalTokens=900000 nope=1", context)
    expect(parsed.kind).toBe("budget")
    if (parsed.kind !== "budget") return
    expect(parsed.values).toEqual({ maxIterations: 200, maxTotalTokens: 900_000 })
    const duration = parseCommand("budget maxWallTimeMs=2h", context)
    expect(duration.kind).toBe("budget")
    if (duration.kind === "budget") expect(duration.values.maxWallTimeMs).toBe(7_200_000)
  })

  it("parses edit and steer text", () => {
    const edit = parseCommand("edit migrate everything to Rust", context)
    expect(edit).toEqual({ kind: "edit", text: "migrate everything to Rust" })
    const steer = parseCommand("steer prefer smaller diffs", context)
    expect(steer).toEqual({ kind: "steer", text: "prefer smaller diffs" })
  })

  it("clamps the history limit", () => {
    const parsed = parseCommand("history 5000", context)
    expect(parsed.kind).toBe("history")
    if (parsed.kind !== "history") return
    expect(parsed.limit).toBe(100)
  })

  it("parses durations and timestamps", () => {
    expect(parseDuration("90s")).toBe(90_000)
    expect(parseDuration("2h")).toBe(7_200_000)
    expect(parseDuration("1.5m")).toBe(90_000)
    expect(parseDuration("2026-12-13T10:00:00Z")).toBe(Date.parse("2026-12-13T10:00:00Z"))
    expect(parseDuration("nope")).toBeUndefined()
  })

  it("tokenizes quotes", () => {
    expect(tokenize('a "b c" d')).toEqual(["a", "b c", "d"])
  })

  it("documents every command in help", () => {
    for (const command of ["status", "pause", "resume", "cancel", "edit", "steer", "budget", "history", "checkpoint", "help"])
      expect(HELP).toContain(command)
  })
})
