/**
 * Permission guarantees for Persistent Mode.
 *
 * The plugin never approves a request, never widens a rule and never turns a denial into an
 * allowance. These pure helpers document and test those invariants; the actual decision always
 * belongs to the host's `permission.assert` and permission event stream.
 */

export interface PermissionRuleLike {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

export interface PermissionDiff {
  readonly widened: readonly { readonly action: string; readonly resource: string; readonly from?: string; readonly to: string }[]
  readonly narrowed: readonly { readonly action: string; readonly resource: string; readonly from: string; readonly to?: string }[]
}

function rank(effect: string | undefined): number {
  if (effect === "allow") return 3
  if (effect === "ask") return 2
  if (effect === "deny") return 1
  return 0
}

/** Compare rule sets before/after a transformation and report any widening (which is forbidden). */
export function diffPermissionRules(
  before: readonly PermissionRuleLike[],
  after: readonly PermissionRuleLike[],
): PermissionDiff {
  const key = (rule: PermissionRuleLike) => `${rule.action}\u0000${rule.resource}`
  const beforeMap = new Map(before.map((rule) => [key(rule), rule.effect]))
  const afterMap = new Map(after.map((rule) => [key(rule), rule.effect]))
  const widened: { action: string; resource: string; from?: string; to: string }[] = []
  const narrowed: { action: string; resource: string; from: string; to?: string }[] = []
  for (const [complexKey, effect] of afterMap) {
    const [action = "", resource = ""] = complexKey.split("\u0000")
    const previous = beforeMap.get(complexKey)
    if (rank(effect) > rank(previous)) widened.push({ action, resource, ...(previous ? { from: previous } : {}), to: effect })
    if (rank(effect) < rank(previous) && previous) narrowed.push({ action, resource, from: previous, to: effect })
  }
  for (const [complexKey, effect] of beforeMap) {
    const [action = "", resource = ""] = complexKey.split("\u0000")
    if (!afterMap.has(complexKey) && (effect === "deny" || effect === "ask")) {
      widened.push({ action, resource, from: effect, to: "unset" })
    }
  }
  return { widened, narrowed }
}

export function hasPermissionEscalation(before: readonly PermissionRuleLike[], after: readonly PermissionRuleLike[]): boolean {
  return diffPermissionRules(before, after).widened.length > 0
}

/** Persistent Mode never auto-approves; a host denial is final for that run. */
export function mayAutoApprove(): false {
  return false
}

/** Commands denied by the user are remembered so the run never asks again. */
export function isCommandDenied(denied: readonly string[], command: string): boolean {
  return denied.includes(command.trim())
}

export function permissionRequestSummary(request: {
  readonly requestID: string
  readonly action: string
  readonly resources: readonly string[]
}): string {
  return `${request.action}: ${request.resources.join(", ")} (request ${request.requestID})`
}
