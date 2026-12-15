import { isPathWithinDirectory, resolveWithin } from "../core/paths.js"

export function worktreeName(runID: string, taskID: string | undefined, role: string): string {
  const safe = `${runID}-${taskID ?? role}`.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
  return `persistent/${safe}`.slice(0, 120)
}

export function isValidWorktreeDirectory(root: string, directory: string): boolean {
  return Boolean(directory) && isPathWithinDirectory(root, directory) === false && directory.length > 0
}

export function worktreeDirectoryFor(root: string, directory: string): string | undefined {
  return resolveWithin(root, directory)
}

export function describeWorktree(worktree: string | undefined): string {
  return worktree ? `worktree ${worktree}` : "shared workspace"
}
