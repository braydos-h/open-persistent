/**
 * Separator-agnostic path containment helpers.
 *
 * Run directories come from the host and use the platform separator (`\` on
 * Windows), while condition and check targets are usually written with `/`.
 * Splitting on only one separator makes every Windows path look like a single
 * segment, so containment checks always fail there. These helpers treat both
 * `/` and `\` as separators everywhere, fold `.`/`..` segments, and compare
 * Windows-style paths case-insensitively. They are pure string operations, so
 * they behave identically on every platform (and in tests).
 */

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:([\\/]|$)/.test(path)
}

function looksWindowsStyle(path: string): boolean {
  return path.includes("\\") || /^[A-Za-z]:([\\/]|$)/.test(path)
}

/** Fold `.` and `..` segments. Returns undefined when `..` would escape the root. */
function foldSegments(path: string): string[] | undefined {
  const parts: string[] = []
  for (const segment of path.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (parts.length === 0) return undefined
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return parts
}

function stripTrailingSeparators(path: string): string {
  let end = path.length
  while (end > 1 && (path[end - 1] === "/" || path[end - 1] === "\\")) end--
  return path.slice(0, end)
}

/**
 * Resolve `target` inside `directory`, rejecting anything that escapes it.
 * Returns a `/`-joined absolute path (Node's fs accepts `/` on Windows too),
 * or undefined when the target is empty or outside the directory.
 */
export function resolveWithin(directory: string, target: string): string | undefined {
  if (target.trim() === "") return undefined
  const joined = isAbsolutePath(target) ? target : `${stripTrailingSeparators(directory)}/${target}`
  const directorySegments = foldSegments(directory)
  const targetSegments = foldSegments(joined)
  if (directorySegments === undefined || targetSegments === undefined) return undefined
  if (targetSegments.length < directorySegments.length) return undefined
  const windows = looksWindowsStyle(directory) || looksWindowsStyle(target)
  for (let index = 0; index < directorySegments.length; index++) {
    const expected = directorySegments[index]!
    const actual = targetSegments[index]!
    if (windows ? actual.toLowerCase() !== expected.toLowerCase() : actual !== expected) return undefined
  }
  const first = targetSegments[0]
  const prefix = first !== undefined && /^[A-Za-z]:$/.test(first) ? "" : "/"
  return `${prefix}${targetSegments.join("/")}`
}

/** True when `path` (absolute, or relative to `directory`) stays inside `directory`. */
export function isPathWithinDirectory(directory: string, path: string): boolean {
  return resolveWithin(directory, path) !== undefined
}
