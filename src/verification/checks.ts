import type { CheckResult, CheckSpec } from "../core/types.js"
import type { Clock, CommandRunner, FileSystemPort, HostPort } from "../core/ports.js"
import { boundText, redact } from "../core/goal-contract.js"
import { errorMessage } from "../core/errors.js"
import { resolveWithin as resolveWithinPath } from "../core/paths.js"

export interface CheckDeps {
  readonly host: HostPort
  readonly fs: FileSystemPort
  readonly commands: CommandRunner
  readonly clock: Clock
  readonly directory: string
}

export interface RunChecksOptions {
  readonly sessionID: string
  /** Absolute deadline for the whole verification pass. */
  readonly deadline: number
  /** Commands the user already denied; never re-asked. */
  readonly denied: readonly string[]
  /** Upper bound for a single tool/check command (budget maxToolDurationMs). */
  readonly maxToolDurationMs?: number
}

export interface RunChecksResult {
  readonly results: readonly CheckResult[]
  readonly denied: readonly string[]
  readonly timedOut: boolean
}

const MAX_OUTPUT = 4_000

/** Resolve `target` inside the run directory, rejecting traversal outside it. */
export function resolveWithin(directory: string, target: string): string | undefined {
  return resolveWithinPath(directory, target)
}


async function runCommandCheck(spec: CheckSpec, deps: CheckDeps, options: RunChecksOptions): Promise<CheckResult> {
  const started = deps.clock.now()
  const command = spec.target.trim()
  if (options.denied.includes(command))
    return {
      id: spec.id,
      kind: spec.kind,
      status: "denied",
      required: spec.required,
      summary: "skipped: the user denied this command earlier in this run",
      durationMs: 0,
      at: started,
    }

  const remaining = options.deadline - started
  if (remaining <= 0)
    return { id: spec.id, kind: spec.kind, status: "timeout", required: spec.required, summary: "verification deadline reached", durationMs: 0, at: started }

  try {
    // The host's own permission system decides. This never approves anything on the user's behalf.
    await deps.host.assertPermission({
      sessionID: options.sessionID,
      action: "shell",
      resources: [command],
      metadata: { source: "opencode-persistent", check: spec.id, inferred: spec.inferred === true },
    })
  } catch (error) {
    return {
      id: spec.id,
      kind: spec.kind,
      status: "denied",
      required: spec.required,
      summary: `permission denied: ${errorMessage(error)}`,
      durationMs: deps.clock.now() - started,
      at: deps.clock.now(),
    }
  }

  const budgetCap = options.maxToolDurationMs && options.maxToolDurationMs > 0 ? options.maxToolDurationMs : Number.POSITIVE_INFINITY
  const timeoutMs = Math.max(
    1,
    Math.min(spec.timeoutMs ?? 300_000, budgetCap, Math.max(1_000, options.deadline - deps.clock.now())),
  )
  let result
  try {
    result = await deps.commands.run({ command, cwd: deps.directory, timeoutMs })
  } catch (error) {
    return {
      id: spec.id,
      kind: spec.kind,
      status: "error",
      required: spec.required,
      summary: `command could not run: ${errorMessage(error)}`,
      durationMs: deps.clock.now() - started,
      at: deps.clock.now(),
    }
  }

  const output = boundText(redact(`${result.stdout}\n${result.stderr}`.trim()), MAX_OUTPUT)
  const status: CheckResult["status"] = result.timedOut ? "timeout" : result.exitCode === 0 ? "pass" : "fail"
  return {
    id: spec.id,
    kind: spec.kind,
    status,
    required: spec.required,
    summary: result.timedOut ? `timed out after ${timeoutMs}ms` : `exit ${result.exitCode}`,
    output,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    at: deps.clock.now(),
  }
}

async function runFileCheck(spec: CheckSpec, deps: CheckDeps): Promise<CheckResult> {
  const started = deps.clock.now()
  const path = resolveWithin(deps.directory, spec.target)
  if (!path)
    return { id: spec.id, kind: spec.kind, status: "error", required: spec.required, summary: "path is outside the run directory", durationMs: 0, at: started }
  const exists = await deps.fs.exists(path)
  if (!exists)
    return { id: spec.id, kind: spec.kind, status: "fail", required: spec.required, summary: `${spec.target} does not exist`, durationMs: deps.clock.now() - started, at: deps.clock.now() }
  if (spec.kind === "file-exists")
    return { id: spec.id, kind: spec.kind, status: "pass", required: spec.required, summary: `${spec.target} exists`, durationMs: deps.clock.now() - started, at: deps.clock.now() }
  const content = (await deps.fs.readFile(path, 2_000_000)) ?? ""
  const needle = spec.contains ?? ""
  const ok = needle.length > 0 && content.includes(needle)
  return {
    id: spec.id,
    kind: spec.kind,
    status: ok ? "pass" : "fail",
    required: spec.required,
    summary: ok ? `${spec.target} contains the expected text` : `${spec.target} does not contain the expected text`,
    durationMs: deps.clock.now() - started,
    at: deps.clock.now(),
  }
}

async function runDiffCheck(spec: CheckSpec, deps: CheckDeps): Promise<CheckResult> {
  const started = deps.clock.now()
  const state = await deps.host.workspace()
  const pattern = spec.target.trim()
  const matches = pattern === "" ? state.changedFiles.length > 0 : state.changedFiles.some((file) => file.includes(pattern))
  return {
    id: spec.id,
    kind: spec.kind,
    status: matches ? "pass" : "fail",
    required: spec.required,
    summary: matches
      ? `working tree changes match ${pattern === "" ? "any file" : pattern} (${state.changedFiles.length} changed)`
      : `no working tree change matches ${pattern === "" ? "any file" : pattern}`,
    durationMs: deps.clock.now() - started,
    at: deps.clock.now(),
  }
}

/** Run every check in order, stopping at the deadline. */
export async function runChecks(specs: readonly CheckSpec[], deps: CheckDeps, options: RunChecksOptions): Promise<RunChecksResult> {
  const results: CheckResult[] = []
  const denied = [...options.denied]
  let timedOut = false

  for (const spec of specs) {
    if (deps.clock.now() >= options.deadline) {
      timedOut = true
      results.push({
        id: spec.id,
        kind: spec.kind,
        status: "skipped",
        required: spec.required,
        summary: "skipped: verification deadline reached",
        durationMs: 0,
        at: deps.clock.now(),
      })
      continue
    }
    let result: CheckResult
    if (spec.kind === "command") result = await runCommandCheck(spec, deps, options)
    else if (spec.kind === "diff") result = await runDiffCheck(spec, deps)
    else result = await runFileCheck(spec, deps)
    if (result.status === "denied" && spec.kind === "command" && !denied.includes(spec.target.trim())) denied.push(spec.target.trim())
    results.push(result)
  }

  return { results, denied, timedOut }
}

/** `true` when every required check passed. */
export function checksPassed(results: readonly CheckResult[]): boolean {
  return results.every((check) => !check.required || check.status === "pass")
}

export function failingChecks(results: readonly CheckResult[]): readonly CheckResult[] {
  return results.filter((check) => check.required && check.status !== "pass")
}

const SCRIPT_CHECKS: readonly { script: string; id: string; required: boolean }[] = [
  { script: "test", id: "test", required: true },
  { script: "test:integration", id: "test:integration", required: true },
  { script: "test:regression", id: "test:regression", required: true },
  { script: "test:unit", id: "test:unit", required: false },
  { script: "test:e2e", id: "test:e2e", required: false },
  { script: "typecheck", id: "typecheck", required: true },
  { script: "lint", id: "lint", required: true },
  { script: "build", id: "build", required: true },
]

const PLACEHOLDER_PATTERN = /\b(TODO|FIXME|XXX|HACK|NotImplementedError|not implemented|coming soon|placeholder)\b/i

/**
 * Scan changed files for explicit unfinished-code markers. Missing files are ignored because
 * the host's step event may mention a file that was later deleted or is outside the workspace.
 */
export async function detectPlaceholders(
  fs: FileSystemPort,
  directory: string,
  files: readonly string[],
): Promise<readonly string[]> {
  const findings: string[] = []
  for (const file of [...new Set(files)].slice(0, 60)) {
    if (file.startsWith(".git/") || file.includes("node_modules/")) continue
    const path = resolveWithin(directory, file)
    if (!path) continue
    const content = await fs.readFile(path, 200_000).catch(() => undefined)
    if (!content) continue
    const lines = content.split(/\r?\n/)
    for (let index = 0; index < lines.length && findings.length < 20; index++) {
      const line = lines[index]!
      if (PLACEHOLDER_PATTERN.test(line)) findings.push(`${file}:${index + 1}: unfinished marker: ${line.trim().slice(0, 160)}`)
    }
    if (findings.length >= 20) break
  }
  return findings
}

/**
 * Infer deterministic checks from the workspace. Only well-known manifests are inspected and only
 * scripts that actually exist are used; every inferred command still goes through the permission
 * system when it runs.
 */
export async function inferChecks(fs: FileSystemPort, directory: string): Promise<readonly CheckSpec[]> {
  const out: CheckSpec[] = []
  const pkgPath = resolveWithin(directory, "package.json")
  if (pkgPath && (await fs.exists(pkgPath))) {
    const raw = await fs.readFile(pkgPath, 200_000)
    try {
      const parsed = JSON.parse(raw ?? "{}") as { scripts?: Record<string, string> }
      const scripts = parsed.scripts ?? {}
      for (const candidate of SCRIPT_CHECKS) {
        if (typeof scripts[candidate.script] === "string")
          out.push({
            id: candidate.id,
            kind: "command",
            target: `npm run ${candidate.script}`,
            required: candidate.required,
            inferred: true,
            timeoutMs: 600_000,
          })
      }
    } catch {
      // A package.json we cannot parse is not a reason to fail the run.
    }
  }
  const pyproject = resolveWithin(directory, "pyproject.toml")
  if (pyproject && (await fs.exists(pyproject)))
    out.push({ id: "test", kind: "command", target: "python -m pytest -q", required: true, inferred: true, timeoutMs: 600_000 })
  const cargo = resolveWithin(directory, "Cargo.toml")
  if (cargo && (await fs.exists(cargo)))
    out.push({ id: "test", kind: "command", target: "cargo test", required: true, inferred: true, timeoutMs: 900_000 })
  const gomod = resolveWithin(directory, "go.mod")
  if (gomod && (await fs.exists(gomod)))
    out.push({ id: "test", kind: "command", target: "go test ./...", required: true, inferred: true, timeoutMs: 900_000 })

  // De-duplicate by id, keeping the first definition.
  const seen = new Set<string>()
  return out.filter((check) => {
    if (seen.has(check.id)) return false
    seen.add(check.id)
    return true
  })
}
