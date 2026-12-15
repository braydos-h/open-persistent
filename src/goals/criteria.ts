import type { Criterion, GoalContract, StopCondition } from "../core/types.js"

export interface CriterionProgress {
  readonly required: number
  readonly met: number
  readonly unmet: number
  readonly unknown: number
}

export function criterionProgress(criteria: readonly Criterion[]): CriterionProgress {
  const required = criteria.filter((criterion) => criterion.required)
  return {
    required: required.length,
    met: required.filter((criterion) => criterion.status === "met").length,
    unmet: required.filter((criterion) => criterion.status === "unmet").length,
    unknown: required.filter((criterion) => criterion.status === "unknown").length,
  }
}

export function renderCriterion(criterion: Criterion): string {
  return `${criterion.id} [${criterion.status}${criterion.required ? ", required" : ", optional"}] ${criterion.text}`
}

/**
 * Detect direct contradictions between objective, constraints, criteria and stopping conditions.
 * The detector is intentionally conservative and transparent: it flags explicit `must X` vs
 * `must not X` / `never X` contradictions and contradictory numeric stopping limits.
 */
export function detectRequirementConflicts(input: {
  readonly objective?: string
  readonly constraints?: readonly string[]
  readonly criteria?: readonly string[]
  readonly stopConditions?: readonly StopCondition[]
}): readonly string[] {
  const conflicts: string[] = []
  const statements: { source: string; text: string }[] = []
  if (input.objective) statements.push({ source: "objective", text: input.objective })
  for (const [index, text] of (input.constraints ?? []).entries()) statements.push({ source: `constraint ${index + 1}`, text })
  for (const [index, text] of (input.criteria ?? []).entries()) statements.push({ source: `criterion ${index + 1}`, text })

  const clauses: { source: string; positive: boolean; action: string }[] = []
  for (const statement of statements) {
    for (const part of statement.text.split(/[.;\n]+/)) {
      const text = part.trim().toLowerCase()
      if (!text) continue
      const negative = /\b(must not|mustn't|never|do not|don't|forbid|forbidden|disallow|prohibit|without)\b/.exec(text)
      if (negative) {
        const action = cleanAction(text.slice(negative.index + negative[0].length))
        if (action) clauses.push({ source: statement.source, positive: false, action })
        continue
      }
      const positive = /\b(must|always|required to|shall|ensure)\b/.exec(text)
      if (positive) {
        const action = cleanAction(text.slice(positive.index + positive[0].length))
        if (action) clauses.push({ source: statement.source, positive: true, action })
      }
    }
  }
  for (let i = 0; i < clauses.length; i++) {
    for (let j = i + 1; j < clauses.length; j++) {
      const a = clauses[i]!
      const b = clauses[j]!
      if (a.positive === b.positive) continue
      if (actionsConflict(a.action, b.action)) {
        conflicts.push(`${a.source} conflicts with ${b.source}: "${a.action}" vs "${b.action}"`)
      }
    }
  }

  const stops = input.stopConditions ?? []
  const iter = stops.filter((stop): stop is Extract<StopCondition, { kind: "iterations" }> => stop.kind === "iterations")
  if (iter.length > 1) {
    const values = new Set(iter.map((stop) => stop.max))
    if (values.size > 1) conflicts.push(`multiple iteration stop limits disagree: ${[...values].join(", ")}`)
  }
  return [...new Set(conflicts)]
}

function cleanAction(text: string): string {
  return text
    .replace(/^[\s:,.-]+/, "")
    .replace(/\b(be|the|a|an|to)\b/g, " ")
    .replace(/[^a-z0-9\s_-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function actionsConflict(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  if (shorter.length >= 4 && (longer.includes(shorter) || shorter.includes(longer))) return true
  // Compare significant tokens to catch "add tests" vs "modify tests"-style contradictions.
  const aTokens = new Set(a.split(" ").filter((token) => token.length > 2 && !STOPWORDS.has(token)))
  const bTokens = new Set(b.split(" ").filter((token) => token.length > 2 && !STOPWORDS.has(token)))
  let shared = 0
  for (const token of aTokens) if (bTokens.has(token)) shared++
  return shared >= 2 && shared >= Math.min(aTokens.size, bTokens.size) - 1
}

const STOPWORDS = new Set(["files", "file", "code", "changes", "change", "work", "task", "the", "and", "for", "with", "from", "into"])

/**
 * Detect scope creep: model-created tasks or user requirement changes that are not anchored to the
 * current objective, criteria or constraints. User edits themselves are never called creep; the
 * result describes additions that should be surfaced for review.
 */
export function detectScopeCreep(
  before: { readonly objective: string; readonly criteria: readonly string[]; readonly constraints: readonly string[] },
  after: { readonly objective: string; readonly criteria: readonly string[]; readonly constraints: readonly string[]; readonly tasks?: readonly { readonly title: string; readonly createdBy: string; readonly requirementIDs?: readonly string[] }[] },
): readonly string[] {
  const findings: string[] = []
  const objectiveTokens = tokens(`${before.objective} ${before.criteria.join(" ")} ${before.constraints.join(" ")}`)
  for (const task of after.tasks ?? []) {
    if (task.createdBy !== "model") continue
    if (task.requirementIDs && task.requirementIDs.length > 0) continue
    const taskTokens = tokens(task.title)
    let overlap = 0
    for (const token of taskTokens) if (objectiveTokens.has(token)) overlap++
    if (taskTokens.size > 0 && overlap === 0) findings.push(`model task may exceed scope: ${task.title}`)
  }
  const beforeCriteria = new Set(before.criteria.map(normalize))
  for (const criterion of after.criteria) {
    if (!beforeCriteria.has(normalize(criterion))) findings.push(`criterion added outside the recorded goal: ${criterion}`)
  }
  return findings
}

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 3 && !STOPWORDS.has(token)),
  )
}

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ")
}

export function contractConflicts(contract: Pick<GoalContract, "objective" | "constraints" | "criteria" | "stopConditions">): readonly string[] {
  return detectRequirementConflicts({
    objective: contract.objective.current,
    constraints: contract.constraints,
    criteria: contract.criteria.map((criterion) => criterion.text),
    stopConditions: contract.stopConditions,
  })
}
