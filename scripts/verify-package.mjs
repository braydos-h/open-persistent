#!/usr/bin/env node
/**
 * Verify the published package shape and install it into a clean, dependency-free directory.
 *
 *   npm run verify:package
 *
 * It never publishes. It fails if a runtime export points at a file that is missing from the
 * tarball, if the bundle needs a dev dependency at runtime, or if test/benchmark files leak in.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "dist/server.js",
  "dist/tui.js",
  "dist/rpc.js",
  "dist/core.js",
  "dist/testing.js",
  "src/index.ts",
  "src/core/index.ts",
  "src/plugin/rpc.ts",
  "src/tui.tsx",
  "scripts/build.mjs",
  "scripts/verify-package.mjs",
  "benchmarks/run.mjs",
  "benchmarks/real-model.mjs",
  "docs/ARCHITECTURE.md",
  "docs/LIMITATIONS.md",
]
const FORBIDDEN = [/^tests\//, /^node_modules\//, /\.test\.ts$/, /^dist\/.*\.map$/]

function fail(message) {
  console.error(`package verification failed: ${message}`)
  process.exit(1)
}

/** Run npm without a shell shim lookup, which fails on Windows (`spawnSync npm ENOENT`). */
function runNpm(args, options) {
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
  if (existsSync(cli)) return execFileSync(process.execPath, [cli, ...args], options)
  return execFileSync("npm", args, { ...options, shell: process.platform === "win32" })
}

runNpm(["run", "build"], { cwd: ROOT, stdio: "inherit" })
const raw = runNpm(["pack", "--json", "--ignore-scripts"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 20 * 1024 * 1024,
})
const [pack] = JSON.parse(raw)
if (!pack?.filename) fail(`npm pack returned no filename: ${raw.slice(0, 500)}`)

const files = new Set((pack.files ?? []).map((entry) => entry.path))
for (const required of REQUIRED) if (!files.has(required)) fail(`missing from the tarball: ${required}`)
for (const file of files) {
  for (const pattern of FORBIDDEN) if (pattern.test(file)) fail(`unexpected file in the tarball: ${file}`)
}

const manifest = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
if (manifest.version !== pack.version) fail(`tarball version ${pack.version} does not match package.json ${manifest.version}`)
for (const [name, target] of Object.entries(manifest.exports ?? {})) {
  if (typeof target !== "object") continue
  const file = target.import?.replace(/^\.\//, "")
  if (file && !files.has(file)) fail(`export ${name} points at ${file}, which is not published`)
}

const temp = mkdtempSync(path.join(tmpdir(), "opencode-persistent-install-"))
const tarball = path.join(ROOT, pack.filename)
try {
  writeFileSync(path.join(temp, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }, null, 2))
  runNpm(["install", "--omit=dev", "--no-audit", "--no-fund", tarball], {
    cwd: temp,
    stdio: "inherit",
  })
  writeFileSync(
    path.join(temp, "check.mjs"),
    `
import plugin from "opencode-persistent"
import { PersistentRpc } from "opencode-persistent/rpc"
import { PersistentController, createContract, KeyedMutex } from "opencode-persistent/core"
import { createHarness } from "opencode-persistent/testing"

const problems = []
if (plugin?.id !== "opencode.persistent") problems.push("default export is not the plugin")
if (typeof plugin?.setup !== "function") problems.push("plugin setup is not callable")
if (PersistentRpc?.id !== "opencode.persistent") problems.push("RPC contract is missing")
if (typeof PersistentController !== "function") problems.push("core does not export PersistentController")
if (typeof createContract !== "function") problems.push("core does not export createContract")
if (typeof KeyedMutex !== "function") problems.push("core does not export KeyedMutex")
if (typeof createHarness !== "function") problems.push("testing does not export createHarness")
if (problems.length > 0) {
  console.error(problems.join("\\n"))
  process.exit(1)
}
console.log("clean install imports the plugin, RPC, core and testing entry points")
`,
  )
  execFileSync(process.execPath, ["check.mjs"], { cwd: temp, stdio: "inherit" })
} finally {
  rmSync(temp, { recursive: true, force: true })
  rmSync(tarball, { force: true })
}

console.log(`package verified: ${pack.filename} (${files.size} files)`)
