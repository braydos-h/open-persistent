/**
 * Shared helpers for the integration harness and the benchmark.
 * Everything here talks to a real OpenCode server over its HTTP API.
 */
import { spawn } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { PersistentRpc } from "../../dist/rpc.js"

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

export async function startServer(project, port, extraEnv = {}) {
  const child = spawn(OPENCODE_BIN, ["serve", "--port", String(port), "--print-logs"], {
    cwd: project,
    env: { ...process.env, OPENCODE_PASSWORD: PASSWORD, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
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
      if (child.exitCode !== null) break
    }
  }
  child.kill("SIGKILL")
  throw new Error(`OpenCode server did not start:\n${log.slice(-4_000)}`)
}

export async function newSession(client, title = "integration") {
  return client.session.create({ title, model: { providerID: "mock", id: "mock-model" } })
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
