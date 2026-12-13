import { describe, expect, it } from "vitest"
import { extractJson, parseVerdict, requestVerdict } from "../../src/verification/reviewer.js"
import { checksPassed, failingChecks, inferChecks, resolveWithin, runChecks } from "../../src/verification/checks.js"
import { createHarness } from "../../src/testing/index.js"
import { createContract } from "../../src/core/goal-contract.js"
import type { CheckResult } from "../../src/core/types.js"
import type { RoundEvidence } from "../../src/progress/stagnation.js"

const evidence: RoundEvidence = {
  toolOutcomes: [{ tool: "edit", ok: true, signature: "edit:a" }],
  checkResults: [],
  changedFiles: ["a.ts"],
  workspaceFingerprint: "ws-1",
  resolvedErrors: [],
  newFindings: [],
}

describe("reviewer parsing", () => {
  it("accepts a plain JSON verdict", () => {
    const parsed = parseVerdict('{"decision":"CONTINUE","reason":"more work","next_actions":["fix it"]}')
    expect(parsed?.decision).toBe("CONTINUE")
    expect(parsed?.nextActions).toEqual(["fix it"])
  })

  it("accepts a fenced verdict with prose around it", () => {
    const parsed = parseVerdict('Sure.\n```json\n{"decision":"BLOCKED","reason":"needs credentials"}\n```\nDone.')
    expect(parsed?.decision).toBe("BLOCKED")
  })

  it("rejects an unknown decision", () => {
    expect(parseVerdict('{"decision":"LGTM","reason":"ok"}')).toBeUndefined()
  })

  it("rejects a missing reason", () => {
    expect(parseVerdict('{"decision":"CONTINUE"}')).toBeUndefined()
  })

  it("rejects COMPLETE without cited evidence", () => {
    expect(parseVerdict('{"decision":"COMPLETE","reason":"done"}')).toBeUndefined()
    expect(parseVerdict('{"decision":"COMPLETE","reason":"done","evidence":["npm test passed"]}')?.decision).toBe("COMPLETE")
  })

  it("rejects malformed JSON and non-string arrays", () => {
    expect(parseVerdict("not json at all")).toBeUndefined()
    expect(parseVerdict('{"decision":"CONTINUE","reason":"x","evidence":[1]}')).toBeUndefined()
  })

  it("extracts the first balanced object even with braces in strings", () => {
    expect(extractJson('prefix {"a":"}"} suffix')).toBe('{"a":"}"}')
  })

  it("stamps the objective revision and workspace fingerprint on the verdict", async () => {
    const h = createHarness()
    const contract = createContract({
      runID: "run_1",
      sessionID: "ses_1",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "do it",
      owner: "boot-1",
      now: 1,
      leaseMs: 1_000,
    })
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"more","evidence":["saw a file"]}'
    const outcome = await requestVerdict(h.host, { contract, evidence, checks: [], workspaceFingerprint: "ws-9", now: 5 })
    expect(outcome.verdict?.objectiveRevision).toBe(1)
    expect(outcome.verdict?.workspaceFingerprint).toBe("ws-9")
    expect(outcome.attempts).toBe(1)
  })

  it("retries a malformed reply up to the configured limit", async () => {
    const h = createHarness()
    let calls = 0
    h.host.reviewer = () => {
      calls++
      return calls === 1 ? "nope" : '{"decision":"CONTINUE","reason":"ok"}'
    }
    const contract = createContract({
      runID: "run_1",
      sessionID: "ses_1",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "do it",
      owner: "boot-1",
      now: 1,
      leaseMs: 1_000,
      budgets: { maxReviewerRetries: 2 },
    })
    const outcome = await requestVerdict(h.host, { contract, evidence, checks: [], workspaceFingerprint: "ws", now: 5 })
    expect(outcome.verdict?.decision).toBe("CONTINUE")
    expect(outcome.attempts).toBe(2)
  })

  it("reports a bounded failure when every attempt is unusable", async () => {
    const h = createHarness()
    h.host.reviewer = () => "still not json"
    const contract = createContract({
      runID: "run_1",
      sessionID: "ses_1",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "do it",
      owner: "boot-1",
      now: 1,
      leaseMs: 1_000,
      budgets: { maxReviewerRetries: 1 },
    })
    const outcome = await requestVerdict(h.host, { contract, evidence, checks: [], workspaceFingerprint: "ws", now: 5 })
    expect(outcome.verdict).toBeUndefined()
    expect(outcome.attempts).toBe(2)
    expect(outcome.error).toMatch(/no valid verdict/)
  })

  it("uses a stateless reviewer model when one is configured", async () => {
    const h = createHarness()
    const contract = createContract({
      runID: "run_1",
      sessionID: "ses_1",
      projectID: "p",
      directory: "/w",
      workspaceCanonical: "/w",
      objective: "do it",
      owner: "boot-1",
      now: 1,
      leaseMs: 1_000,
      reviewerModel: { providerID: "openai", modelID: "gpt-reviewer" },
    })
    h.host.reviewer = () => '{"decision":"CONTINUE","reason":"ok","evidence":[]}'
    await requestVerdict(h.host, { contract, evidence, checks: [], workspaceFingerprint: "ws", now: 5 })
    expect(h.host.generateCalls[0]?.kind).toBe("stateless")
    expect(contract.reviewer.model).toEqual({ providerID: "openai", modelID: "gpt-reviewer" })
  })
})

describe("deterministic checks", () => {
  const deps = (harness: ReturnType<typeof createHarness>) => ({
    host: harness.host,
    fs: harness.fs,
    commands: harness.commands,
    clock: harness.clock,
    directory: "/workspace",
  })

  it("rejects path traversal outside the run directory", () => {
    expect(resolveWithin("/workspace", "../../etc/passwd")).toBeUndefined()
    expect(resolveWithin("/workspace", "/etc/passwd")).toBeUndefined()
    expect(resolveWithin("/workspace", "src/a.ts")).toBe("/workspace/src/a.ts")
  })

  it("passes and fails file checks", async () => {
    const h = createHarness()
    h.fs.write("/workspace/dist/out.js", "export const x = 1\n")
    const passed = await runChecks(
      [
        { id: "exists", kind: "file-exists", target: "dist/out.js", required: true },
        { id: "contains", kind: "file-contains", target: "dist/out.js", contains: "export const", required: true },
      ],
      deps(h),
      { sessionID: "ses_1", deadline: h.clock.now() + 10_000, denied: [] },
    )
    expect(checksPassed(passed.results)).toBe(true)

    const failed = await runChecks(
      [{ id: "missing", kind: "file-exists", target: "dist/nope.js", required: true }],
      deps(h),
      { sessionID: "ses_1", deadline: h.clock.now() + 10_000, denied: [] },
    )
    expect(checksPassed(failed.results)).toBe(false)
    expect(failingChecks(failed.results)[0]?.id).toBe("missing")
  })

  it("asks the host permission system before running a command", async () => {
    const h = createHarness()
    h.host.permissionBehaviour = "deny"
    const result = await runChecks(
      [{ id: "test", kind: "command", target: "npm test", required: true }],
      deps(h),
      { sessionID: "ses_1", deadline: h.clock.now() + 10_000, denied: [] },
    )
    expect(result.results[0]?.status).toBe("denied")
    expect(result.denied).toEqual(["npm test"])
    expect(h.commands.calls).toHaveLength(0)
  })

  it("never re-asks a command the user already denied", async () => {
    const h = createHarness()
    const result = await runChecks(
      [{ id: "test", kind: "command", target: "npm test", required: true }],
      deps(h),
      { sessionID: "ses_1", deadline: h.clock.now() + 10_000, denied: ["npm test"] },
    )
    expect(result.results[0]?.status).toBe("denied")
    expect(h.host.permissionCalls).toHaveLength(0)
  })

  it("reports a failing command with bounded output", async () => {
    const h = createHarness()
    h.commands.on("npm test", { exitCode: 2, stdout: "1 failing\n".repeat(2_000), stderr: "", timedOut: false, durationMs: 10 })
    const result = await runChecks(
      [{ id: "test", kind: "command", target: "npm test", required: true }],
      deps(h),
      { sessionID: "ses_1", deadline: h.clock.now() + 10_000, denied: [] },
    )
    const check = result.results[0]
    expect(check?.status).toBe("fail")
    expect(check?.exitCode).toBe(2)
    expect((check?.output ?? "").length).toBeLessThanOrEqual(4_100)
  })

  it("infers checks from the workspace without inventing them", async () => {
    const h = createHarness()
    h.fs.write("/workspace/package.json", JSON.stringify({ scripts: { test: "vitest", build: "tsc", typecheck: "tsc --noEmit" } }))
    const specs = await inferChecks(h.fs, "/workspace")
    expect(specs.map((spec) => spec.id).sort()).toEqual(["build", "test", "typecheck"])
    expect(specs.every((spec) => spec.inferred === true)).toBe(true)
    expect(await inferChecks(h.fs, "/empty")).toEqual([])
  })

  it("skips checks after the verification deadline", async () => {
    const h = createHarness()
    const results = await runChecks(
      [
        { id: "a", kind: "command", target: "true", required: true },
        { id: "b", kind: "command", target: "true", required: true },
      ],
      deps(h),
      { sessionID: "ses_1", deadline: h.clock.now() - 1, denied: [] },
    )
    expect(results.timedOut).toBe(true)
    expect(results.results.every((check) => check.status === "skipped")).toBe(true)
  })
})

describe("warning: unused type import guard", () => {
  it("keeps CheckResult exported for consumers", () => {
    const check: CheckResult = {
      id: "x",
      kind: "command",
      status: "pass",
      required: true,
      summary: "ok",
      durationMs: 0,
      at: 0,
    }
    expect(check.status).toBe("pass")
  })
})
