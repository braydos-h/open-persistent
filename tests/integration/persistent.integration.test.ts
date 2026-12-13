import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const ROOT = path.resolve(import.meta.dirname, "..", "..")

function binary(): string | undefined {
  const candidates = [
    process.env["OPENCODE_BIN"],
    path.join(ROOT, "node_modules", ".bin", "opencode"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0)
  return candidates.find((candidate) => existsSync(candidate))
}

async function version(bin: string): Promise<string> {
  const { stdout } = await run(bin, ["--version"], { timeout: 30_000 })
  // The CLI prints "opencode v2.5.1"; take the version token itself.
  const match = /(\d+\.\d+\.\d+)/.exec(stdout)
  return match?.[1] ?? stdout.trim()
}

const bin = binary()

describe("integration: real OpenCode with a deterministic mock provider", () => {
  it("runs the full harness against a supported pinned release", async () => {
    if (!bin) {
      throw new Error("No OpenCode binary found. Set OPENCODE_BIN to the pinned 2.5.x release.")
    }
    const reported = await version(bin)
    // Pinned: the harness was written and verified against 2.5.x. A newer minor is allowed only
    // when the compatibility matrix in docs/COMPATIBILITY.md lists it.
    expect(reported).toMatch(/^2\.(5|6)\./)

    const { stdout, stderr } = await run("node", [path.join(ROOT, "tests", "integration", "harness.mjs")], {
      cwd: ROOT,
      env: { ...process.env, OPENCODE_BIN: bin },
      timeout: 420_000,
      maxBuffer: 20 * 1024 * 1024,
    })
    if (stderr.trim()) console.error(stderr.slice(-4_000))
    const result = JSON.parse(stdout) as Record<string, any>
    if (result.error) throw new Error(`${result.error}\n${result.serverLog ?? ""}`)

    expect(result.completion.state).toBe("COMPLETED")
    expect(result.completion.checks.join(" ")).toMatch(/pass/)
    expect(result.completion.stop).toBe("completed")

    expect(result.resting.stateWhileResting).toBe("RESTING")
    expect(result.resting.modelCallsWhileResting).toBe(0)
    expect(result.resting.stateAfterWake).toBe("RUNNING")
    expect(result.resting.modelCallsAfterWake).toBeGreaterThan(0)

    expect(result.control.paused).toBe("PAUSED")
    expect(result.control.callsWhilePaused).toBe(0)
    expect(result.control.cancelled).toBe("CANCELLED")
    expect(result.control.callsAfterCancel).toBe(0)

    expect(result.nativeGoal.paused).toBe("PAUSED")
    expect(result.nativeGoal.refusedSecondStart).toBe(true)
    expect(result.pluginLoaded).toBe(true)

    // Disabling/removing the plugin leaves ordinary sessions fully functional.
    expect(result.withoutPlugin.messages).toBeGreaterThan(0)
    expect(result.withoutPlugin.wroteFile).toBe(true)
  }, 420_000)
})
