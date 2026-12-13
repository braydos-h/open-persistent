import { spawn } from "node:child_process"
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs"
import type { CommandResult, CommandRunner, FileSystemPort, FileWatchHandle } from "../../core/ports.js"

/**
 * Process and filesystem adapters for the OpenCode server.
 *
 * Shell commands are only ever started after the controller has asked OpenCode's own permission
 * system (`ctx.permission.assert`), exactly like automations do. They run in the project directory
 * with a hard timeout and are killed on expiry; nothing is detached or backgrounded.
 */
export class NodeCommandRunner implements CommandRunner {
  constructor(
    private readonly shell: string = process.platform === "win32" ? "cmd.exe" : "/bin/sh",
    private readonly log: (message: string, data?: Record<string, unknown>) => void = () => {},
  ) {}

  run(input: { command: string; cwd: string; timeoutMs: number; env?: Record<string, string> }): Promise<CommandResult> {
    const started = Date.now()
    const args = process.platform === "win32" ? ["/d", "/s", "/c", input.command] : ["-c", input.command]
    return new Promise((resolve) => {
      let stdout = ""
      let stderr = ""
      let timedOut = false
      const child = spawn(this.shell, args, {
        cwd: input.cwd,
        env: { ...process.env, ...(input.env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      const limit = 2_000_000
      const timer = setTimeout(() => {
        timedOut = true
        child.kill("SIGKILL")
      }, Math.max(1_000, input.timeoutMs))
      if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref()
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < limit) stdout += chunk.toString("utf8")
      })
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < limit) stderr += chunk.toString("utf8")
      })
      child.on("error", (error) => {
        clearTimeout(timer)
        resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${error.message}`, timedOut: false, durationMs: Date.now() - started })
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        this.log("check command finished", { command: input.command, exitCode: code, timedOut })
        resolve({ exitCode: code ?? -1, stdout, stderr, timedOut, durationMs: Date.now() - started })
      })
    })
  }
}

export class NodeFileSystem implements FileSystemPort {
  async exists(path: string): Promise<boolean> {
    return existsSync(path)
  }

  async readFile(path: string, maxBytes: number): Promise<string | undefined> {
    try {
      return readFileSync(path, "utf8").slice(0, maxBytes)
    } catch {
      return undefined
    }
  }

  watch(path: string, options: { recursive: boolean }, onChange: (path: string) => void): FileWatchHandle {
    let watcher: FSWatcher | undefined
    let directoryWatcher: FSWatcher | undefined
    const name = path.split("/").pop() ?? path
    try {
      watcher = watch(path, { recursive: options.recursive, persistent: false }, (_event, filename) => {
        onChange(filename ? String(filename) : path)
      })
      watcher.on("error", () => {
        watcher?.close()
      })
    } catch {
      // The target does not exist yet (a CI status file, for example). Watch its directory and
      // filter for the target so creating the file still wakes the run.
      watcher = undefined
      const parent = path.slice(0, Math.max(0, path.lastIndexOf("/"))) || "/"
      try {
        directoryWatcher = watch(parent, { persistent: false }, (_event, filename) => {
          if (!filename || String(filename).split("/").pop() === name) onChange(String(filename ?? path))
        })
      } catch {
        directoryWatcher = undefined
      }
    }
    return {
      close: () => {
        watcher?.close()
        directoryWatcher?.close()
        watcher = undefined
        directoryWatcher = undefined
      },
    }
  }
}
