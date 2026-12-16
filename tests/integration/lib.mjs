/**
 * Shared helpers for the integration harness and the benchmark.
 * Everything here talks to a real OpenCode server over its HTTP API.
 */
import { execFileSync, spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { PersistentRpc } from "../../dist/rpc.js"

/** Kill a server child and (on Windows, where it may be a shell wrapper) its whole process tree. */
export function killServer(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === "win32" && child.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
      return
    } catch {
      // Fall through to the direct kill below.
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
}

/** Best-effort temp project removal: a just-killed server may hold files briefly on Windows. */
export function removeProject(directory) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch {
    // Leftover temp dirs are harmless; never mask real results with a cleanup failure.
  }
}

/** Cross-platform `test -f <name>` for check commands (cmd.exe has no `test` builtin). */
export function fileCheckCommand(name) {
  return process.platform === "win32" ? `if exist ${name} (exit 0) else (exit 1)` : `test -f ${name}`
}

export const PASSWORD = "integration-pass"
export const ROOT = path.resolve(import.meta.dirname, "..", "..")
export const OPENCODE_BIN = process.env.OPENCODE_BIN ?? "opencode"

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

export function makeProject(providerBaseURL, options = {}) {
  const project = mkdtempSync(path.join(tmpdir(), "opencode-persistent-it-"))
  const pluginDir = path.join(project, ".opencode", "plugins", "opencode-persistent")
  mkdirSync(pluginDir, { recursive: true })
  cpSync(path.join(ROOT, "dist"), path.join(pluginDir, "dist"), { recursive: true })
  writeFileSync(path.join(pluginDir, "index.js"), 'export { default } from "./dist/server.js"\n')
  writeFileSync(path.join(pluginDir, "tui.js"), 'export { default } from "./dist/tui.js"\n')
  writeFileSync(
    path.join(pluginDir, "package.json"),
    JSON.stringify({
      name: "opencode-persistent",
      version: "0.2.0",
      type: "module",
      exports: { ".": "./index.js", "./tui": "./tui.js", "./rpc": "./dist/rpc.js" },
    }),
  )
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: options.model ?? "mock/mock-model",
    permissions: options.permissions ?? [
      { action: "edit", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
    ],
    ...(options.plugins === false ? {} : { plugins: ["./.opencode/plugins/opencode-persistent"] }),
    ...(options.mock === false
      ? {}
      : {
          providers: {
            mock: {
              name: "Mock",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: providerBaseURL },
              models: {
                "mock-model": {
                  name: "Mock Model",
                  capabilities: { tools: true },
                  limit: { context: 128000, output: 8192 },
                },
              },
            },
          },
        }),
  }
  writeFileSync(path.join(project, "opencode.json"), JSON.stringify(config, null, 2))
  return project
}

/**
 * On Windows `opencode` on PATH is usually a .cmd/.ps1 shim that Node cannot spawn
 * directly. Resolve the real binary (node_modules/@opencode/cli/bin/opencode.exe next
 * to the shim) so the server is a direct child that can be killed cleanly; fall back
 * to the shim name (spawned through a shell) when no .exe is found.
 */
function resolveOpencodeBin() {
  if (/\.exe$/i.test(OPENCODE_BIN) || process.platform !== "win32") return OPENCODE_BIN
  const stem = path.basename(OPENCODE_BIN).replace(/\.(cmd|ps1|bat)$/i, "")
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const shimmed =
      existsSync(path.join(dir, stem)) || existsSync(path.join(dir, `${stem}.cmd`)) || existsSync(path.join(dir, `${stem}.ps1`))
    const exe = path.join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe")
    if (shimmed && existsSync(exe)) return exe
  }
  return OPENCODE_BIN
}

export async function startServer(project, port, extraEnv = {}) {
  const bin = resolveOpencodeBin()
  const needsShell = process.platform === "win32" && !/\.exe$/i.test(bin)
  const child = spawn(bin, ["serve", "--port", String(port), "--print-logs"], {
    cwd: project,
    env: { ...process.env, OPENCODE_PASSWORD: PASSWORD, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
    shell: needsShell,
  })
  let spawnError
  child.on("error", (error) => {
    spawnError = error
  })
  let log = ""
  child.stdout.on("data", (chunk) => {
    log += chunk.toString()
  })
  child.stderr.on("data", (chunk) => {
    log += chunk.toString()
  })
  const client = OpenCode.make({
    baseUrl: `http://127.0.0.1:${port}`,
    headers: { authorization: "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64") },
  })
  for (let attempt = 0; attempt < 150; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    try {
      await client.server.info()
      return { child, client, log: () => log }
    } catch {
      if (child.exitCode !== null || spawnError) break
    }
  }
  killServer(child)
  throw new Error(`OpenCode server did not start:${spawnError ? ` ${spawnError.message}` : ""}\n${log.slice(-4_000)}`)
}

export async function newSession(client, title = "integration", model = { providerID: "mock", id: "mock-model" }) {
  return client.session.create({ title, model })
}

export function waitFor(predicate, timeoutMs, intervalMs = 250) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await predicate()
        if (value) return resolve(value)
      } catch (error) {
        if (Date.now() - started > timeoutMs) return reject(error)
      }
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out"))
      setTimeout(tick, intervalMs)
    }
    void tick()
  })
}

export async function persistentCommand(client, sessionID, text) {
  await client.session.command({ sessionID, name: "persistent", text })
}

export async function runState(client, sessionID) {
  const { run } = await client.rpc(PersistentRpc).get({ sessionID })
  return run
}

export async function waitIdle(client, sessionID, timeoutMs = 120_000) {
  // The host blocks until the session is idle, including any continuation admitted by a plugin.
  let timer
  try {
    return await Promise.race([
      client.experimental.session.wait({ sessionID }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`session ${sessionID} did not go idle`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
