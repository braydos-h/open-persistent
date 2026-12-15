import type { PlanState, PlanVersion, Task, TaskStatus } from "../core/types.js"

export const MAX_TASKS = 100
export const MAX_PLAN_VERSIONS = 20

export interface TaskInput {
  readonly id?: string
  readonly title: string
  readonly description?: string
  readonly priority?: number
  readonly dependencies?: readonly string[]
  readonly kind?: Task["kind"]
  readonly requirementIDs?: readonly string[]
  readonly files?: readonly string[]
  readonly assignedRole?: Task["assignedRole"]
  readonly createdBy?: Task["createdBy"]
}

export interface TaskGraphProblem {
  readonly code: "duplicate-id" | "missing-dependency" | "cycle" | "self-dependency" | "too-many-tasks"
  readonly message: string
  readonly taskIDs: readonly string[]
}

export function nextTaskID(tasks: readonly Task[]): string {
  let max = 0
  for (const task of tasks) {
    const match = /^t(\d+)$/.exec(task.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `t${max + 1}`
}

export function makeTask(input: TaskInput, now: number, existing: readonly Task[] = []): Task {
  const id = input.id ?? nextTaskID(existing)
  return {
    id,
    title: input.title.trim(),
    ...(input.description ? { description: input.description.trim() } : {}),
    status: "pending",
    priority: input.priority ?? 5,
    dependencies: [...new Set(input.dependencies ?? [])],
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.requirementIDs && input.requirementIDs.length > 0 ? { requirementIDs: [...input.requirementIDs] } : {}),
    ...(input.files && input.files.length > 0 ? { files: [...new Set(input.files)] } : {}),
    ...(input.assignedRole ? { assignedRole: input.assignedRole } : {}),
    createdBy: input.createdBy ?? "system",
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  }
}

export function addTasks(
  tasks: readonly Task[],
  inputs: readonly TaskInput[],
  now: number,
  createdBy: Task["createdBy"] = "model",
): { readonly tasks: readonly Task[]; readonly added: readonly Task[]; readonly rejected: readonly string[] } {
  let next = [...tasks]
  const added: Task[] = []
  const rejected: string[] = []
  const titles = new Set(tasks.map((task) => normaliseTitle(task.title)))
  for (const input of inputs) {
    if (next.length >= MAX_TASKS) {
      rejected.push(`task limit (${MAX_TASKS}) reached`)
      break
    }
    const title = input.title.trim()
    if (!title) {
      rejected.push("empty task title")
      continue
    }
    if (titles.has(normaliseTitle(title))) {
      continue
    }
    // Resolve dependency references by id or by title so reviewer proposals stay readable.
    const dependencies = (input.dependencies ?? []).map((reference) => {
      const byID = next.find((task) => task.id === reference)
      if (byID) return byID.id
      const byTitle = next.find((task) => normaliseTitle(task.title) === normaliseTitle(reference))
      return byTitle?.id ?? reference
    })
    const task = makeTask({ ...input, title, dependencies, createdBy: input.createdBy ?? createdBy }, now, next)
    const problem = validateTaskGraph([...next, task]).find((item) => item.taskIDs.includes(task.id))
    if (problem) {
      rejected.push(problem.message)
      continue
    }
    next = [...next, task]
    titles.add(normaliseTitle(title))
    added.push(task)
  }
  return { tasks: next, added, rejected }
}

export function validateTaskGraph(tasks: readonly Task[]): readonly TaskGraphProblem[] {
  const problems: TaskGraphProblem[] = []
  if (tasks.length > MAX_TASKS) {
    problems.push({ code: "too-many-tasks", message: `task graph has ${tasks.length} tasks (max ${MAX_TASKS})`, taskIDs: [] })
  }
  const byID = new Map<string, Task>()
  for (const task of tasks) {
    if (byID.has(task.id)) {
      problems.push({ code: "duplicate-id", message: `duplicate task id ${task.id}`, taskIDs: [task.id] })
    }
    byID.set(task.id, task)
  }
  for (const task of tasks) {
    for (const dependency of task.dependencies) {
      if (dependency === task.id) {
        problems.push({ code: "self-dependency", message: `task ${task.id} depends on itself`, taskIDs: [task.id] })
      } else if (!byID.has(dependency)) {
        problems.push({
          code: "missing-dependency",
          message: `task ${task.id} depends on missing task ${dependency}`,
          taskIDs: [task.id, dependency],
        })
      }
    }
  }
  // Depth-first cycle detection.
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string, trail: string[]): void => {
    if (visited.has(id)) return
    if (visiting.has(id)) {
      const cycle = [...trail.slice(trail.indexOf(id)), id]
      problems.push({ code: "cycle", message: `task dependency cycle: ${cycle.join(" -> ")}`, taskIDs: cycle })
      return
    }
    visiting.add(id)
    for (const dependency of byID.get(id)?.dependencies ?? []) {
      if (byID.has(dependency)) visit(dependency, [...trail, id])
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const task of tasks) visit(task.id, [])
  return problems
}

export function topologicalOrder(tasks: readonly Task[]): readonly Task[] {
  if (validateTaskGraph(tasks).some((problem) => problem.code === "cycle")) return [...tasks]
  const byID = new Map(tasks.map((task) => [task.id, task]))
  const out: Task[] = []
  const done = new Set<string>()
  while (out.length < tasks.length) {
    const remaining = tasks.filter((task) => !done.has(task.id))
    const ready = remaining.filter((task) => task.dependencies.every((dependency) => done.has(dependency) || !byID.has(dependency)))
    if (ready.length === 0) break
    ready.sort(compareTasks)
    for (const task of ready) {
      if (done.has(task.id)) continue
      // Only emit tasks whose dependencies were emitted earlier in this pass.
      if (!task.dependencies.every((dependency) => done.has(dependency) || !byID.has(dependency))) continue
      out.push(task)
      done.add(task.id)
    }
  }
  for (const task of tasks) if (!done.has(task.id)) out.push(task)
  return out
}

export function compareTasks(a: Task, b: Task): number {
  return b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
}

/** Pending tasks whose dependencies are all finished, highest priority first. */
export function readyTasks(tasks: readonly Task[]): readonly Task[] {
  const completed = new Set(tasks.filter((task) => task.status === "completed" || task.status === "cancelled").map((task) => task.id))
  return tasks
    .filter((task) => task.status === "pending" && task.dependencies.every((dependency) => completed.has(dependency)))
    .sort(compareTasks)
}

export function pendingTasks(tasks: readonly Task[]): readonly Task[] {
  return tasks.filter((task) => task.status === "pending" || task.status === "in_progress").sort(compareTasks)
}

export function completedTasks(tasks: readonly Task[]): readonly Task[] {
  return tasks.filter((task) => task.status === "completed")
}

export function blockedTasks(tasks: readonly Task[]): readonly Task[] {
  return tasks.filter((task) => task.status === "blocked")
}

export function updateTask(tasks: readonly Task[], id: string, update: Partial<Task>, now: number): readonly Task[] {
  return tasks.map((task) =>
    task.id === id
      ? {
          ...task,
          ...update,
          updatedAt: now,
          ...(update.status === "completed" ? { completedAt: now } : {}),
        }
      : task,
  )
}

export function completeTask(
  tasks: readonly Task[],
  id: string,
  now: number,
  evidence?: string,
  fingerprint?: string,
): readonly Task[] {
  return updateTask(
    tasks,
    id,
    {
      status: "completed",
      ...(evidence ? { evidence } : {}),
      ...(fingerprint ? { verifiedFingerprint: fingerprint } : {}),
      revalidationRequired: false,
    },
    now,
  )
}

export function startTask(tasks: readonly Task[], id: string, now: number): readonly Task[] {
  return updateTask(tasks, id, { status: "in_progress", attempts: (tasks.find((task) => task.id === id)?.attempts ?? 0) + 1 }, now)
}

export function markTaskBlocked(tasks: readonly Task[], id: string, now: number, reason?: string): readonly Task[] {
  return updateTask(tasks, id, { status: "blocked", ...(reason ? { description: reason } : {}) }, now)
}

export function reopenTasks(tasks: readonly Task[], ids: readonly string[], now: number, reason?: string): readonly Task[] {
  const target = new Set(ids)
  return tasks.map((task) =>
    target.has(task.id) && task.status === "completed"
      ? {
          ...task,
          status: "pending",
          revalidationRequired: true,
          ...(reason ? { evidence: `reopened: ${reason}` } : {}),
          updatedAt: now,
          completedAt: undefined,
        }
      : task,
  )
}

/** Completed tasks that need revalidation after requirements changed or a regression was found. */
export function pendingRevalidation(tasks: readonly Task[]): readonly Task[] {
  return tasks.filter((task) => task.revalidationRequired === true)
}

export function markRevalidated(tasks: readonly Task[], id: string, now: number, fingerprint?: string): readonly Task[] {
  return updateTask(tasks, id, { revalidationRequired: false, ...(fingerprint ? { verifiedFingerprint: fingerprint } : {}) }, now)
}

/**
 * On an objective revision, completed implementation work is preserved but flagged for
 * revalidation; in-progress tasks return to pending so the new plan owns their next step.
 */
export function replanForRevision(tasks: readonly Task[], now: number): readonly Task[] {
  return tasks.map((task) => {
    if (task.status === "completed") {
      return { ...task, revalidationRequired: true, updatedAt: now }
    }
    if (task.status === "in_progress") {
      return { ...task, status: "pending" as TaskStatus, updatedAt: now }
    }
    return task
  })
}

/** When verification fails, completed verification/review tasks are reopened for remediation. */
export function reopenForRegression(tasks: readonly Task[], now: number, reason: string): readonly Task[] {
  return tasks.map((task) => {
    if (task.status === "completed" && (task.kind === "verification" || task.kind === "review" || task.kind === "refinement")) {
      return { ...task, status: "pending" as TaskStatus, revalidationRequired: true, evidence: `regression: ${reason}`, updatedAt: now, completedAt: undefined }
    }
    return task
  })
}

/** Detect tasks that claim overlapping files and could conflict if run in parallel. */
export function fileConflicts(tasks: readonly Task[]): readonly { readonly a: string; readonly b: string; readonly files: readonly string[] }[] {
  const conflicts: { a: string; b: string; files: string[] }[] = []
  const active = tasks.filter((task) => task.status === "pending" || task.status === "in_progress")
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!
      const b = active[j]!
      const overlap = (a.files ?? []).filter((file) => (b.files ?? []).some((other) => filesOverlap(file, other)))
      if (overlap.length > 0) conflicts.push({ a: a.id, b: b.id, files: overlap })
    }
  }
  return conflicts
}

export function filesOverlap(a: string, b: string): boolean {
  const left = a.replace(/\\/g, "/").replace(/^\.\//, "")
  const right = b.replace(/\\/g, "/").replace(/^\.\//, "")
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

export function boundedPlanVersions(versions: readonly PlanVersion[], keep = MAX_PLAN_VERSIONS): readonly PlanVersion[] {
  return versions.slice(-keep)
}

export function nextPlanRevision(
  plan: PlanState,
  tasks: readonly Task[],
  now: number,
  reason: string,
  objectiveRevision: number,
  activeTaskID?: string,
): PlanState {
  const revision = plan.revision + 1
  const version: PlanVersion = { revision, at: now, objectiveRevision, reason, tasks }
  return {
    revision,
    ...(activeTaskID ? { activeTaskID } : {}),
    versions: boundedPlanVersions([...plan.versions, version]),
    updatedAt: now,
  }
}

export function emptyPlan(now: number): PlanState {
  return { revision: 0, versions: [], updatedAt: now }
}

export function renderTask(task: Task): string {
  const deps = task.dependencies.length > 0 ? ` deps=${task.dependencies.join(",")}` : ""
  const files = task.files?.length ? ` files=${task.files.join(",")}` : ""
  return `${task.id} [${task.status}] p${task.priority} ${task.title}${deps}${files}`
}

export function normaliseTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ")
}
