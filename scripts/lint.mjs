#!/usr/bin/env node
/**
 * Lightweight repository lint: enforce the architectural invariants that TypeScript cannot express.
 * - Host-independent modules (core, goals, scheduling, persistence, etc.) must not import OpenCode.
 * - The engine must not contain TODO/FIXME placeholders.
 * - Tests must not contain skipped/focused tests (`.only`) or committed debugger statements.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const HOST_INDEPENDENT = [
  "src/core",
  "src/goals",
  "src/resources",
  "src/agents",
  "src/security",
  "src/telemetry",
  "src/memory",
  "src/steering",
  "src/budgets",
  "src/context",
  "src/persistence",
  "src/progress",
  "src/scheduling",
  "src/verification",
  "src/config.ts",
]

function walk(pathname) {
  const out = []
  const stat = statSync(pathname)
  if (stat.isDirectory()) {
    for (const entry of readdirSync(pathname)) out.push(...walk(path.join(pathname, entry)))
  } else if (/\.(ts|tsx)$/.test(pathname)) {
    out.push(pathname)
  }
  return out
}

const problems = []
for (const relative of HOST_INDEPENDENT) {
  const absolute = path.join(ROOT, relative)
  let files = []
  try {
    files = walk(absolute)
  } catch {
    continue
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8")
    if (/from\s+["']@opencode\//.test(text)) problems.push(`${path.relative(ROOT, file)}: host-independent module imports @opencode`)
    if (/from\s+["']@opentui\//.test(text)) problems.push(`${path.relative(ROOT, file)}: host-independent module imports @opentui`)
  }
}

for (const file of [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "tests"))]) {
  const text = readFileSync(file, "utf8")
  const relative = path.relative(ROOT, file)
  const isTest = relative.startsWith("tests/")
  if (isTest && /\b(?:it|test|describe)\.only\(/.test(text)) problems.push(`${relative}: focused test (.only)`)
  if (isTest && /\bdebugger\b/.test(text)) problems.push(`${relative}: debugger statement in tests`)
  if (!isTest && /(?:\/\/|\/\*)\s*(?:TODO|FIXME)\b/.test(text)) problems.push(`${relative}: TODO/FIXME marker in source`)
}

if (problems.length > 0) {
  console.error(`lint failed:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`)
  process.exit(1)
}
console.log("lint passed: host-independent boundaries and source hygiene checks")
