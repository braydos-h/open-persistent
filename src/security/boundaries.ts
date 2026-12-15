import { dirname, relative, resolve } from "node:path"
import { isPathWithinDirectory, resolveWithin } from "../core/paths.js"
import { filesOverlap } from "../goals/task-graph.js"

export { isPathWithinDirectory, resolveWithin }

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ".opencode/persistent.json",
  ".opencode/plugins/opencode-persistent",
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
]

/**
 * Paths an autonomous agent may not modify while a persistent run is active. These contain the
 * plugin's own configuration, permission policy and hooks; changing them would let the agent
 * widen its own authority.
 */
export function isProtectedPath(target: string, protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS): boolean {
  if (!target) return false
  const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "")
  return protectedPaths.some((protectedPath) => {
    const rule = protectedPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
    return (
      normalized === rule ||
      normalized.startsWith(`${rule}/`) ||
      normalized.includes(`/${rule}/`) ||
      normalized.endsWith(`/${rule}`)
    )
  })
}

export function normalizeWorkspacePath(directory: string, target: string): string | undefined {
  const resolved = resolveWithin(directory, target)
  if (!resolved) return undefined
  const rel = relative(resolve(directory), resolve(resolved)).replace(/\\/g, "/")
  return rel === "" ? "." : rel
}

export function toolTargets(input: unknown): readonly string[] {
  if (typeof input !== "object" || input === null) return []
  const record = input as Record<string, unknown>
  const out: string[] = []
  for (const key of ["path", "file", "filePath", "filename", "target", "directory"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) out.push(value)
  }
  if (Array.isArray(record["paths"])) {
    for (const value of record["paths"]) if (typeof value === "string" && value.trim()) out.push(value)
  }
  return out
}

/** Reject writes outside the workspace or into protected policy files. */
export function checkToolBoundary(
  directory: string,
  tool: string,
  input: unknown,
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
): { readonly allowed: boolean; readonly reason?: string } {
  const mutating = /write|edit|patch|delete|remove|move|rename|create/i.test(tool)
  if (!mutating) return { allowed: true }
  for (const target of toolTargets(input)) {
    const relativePath = normalizeWorkspacePath(directory, target)
    if (relativePath === undefined) {
      return { allowed: false, reason: `tool ${tool} targets a path outside the workspace: ${target}` }
    }
    if (isProtectedPath(relativePath, protectedPaths)) {
      return { allowed: false, reason: `tool ${tool} may not modify protected persistent-mode policy: ${relativePath}` }
    }
  }
  return { allowed: true }
}

export function worktreesConflict(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  return filesOverlap(a, b)
}

export function isDirectoryWithin(directory: string, candidate: string): boolean {
  return isPathWithinDirectory(directory, candidate)
}

export function safeResolve(directory: string, target: string): string | undefined {
  return resolveWithin(directory, target)
}

export function absoluteWithin(directory: string, target: string): string | undefined {
  const result = resolveWithin(directory, target)
  return result ? resolve(result) : undefined
}

export { dirname }
