import type { GoalContract, PlanState, ReviewerVerdict, Task, TaskStatus } from "../core/types.js"
import {
  addTasks,
  blockedTasks,
  completedTasks,
  emptyPlan,
  makeTask,
  nextPlanRevision,
  normaliseTitle,
  pendingRevalidation,
  readyTasks,
  replanForRevision,
  startTask,
  type TaskInput,
} from "./task-graph.js"

export interface InitialPlanInput {
  readonly objective: string
  readonly expectedOutcome?: string
  readonly secondaryObjectives?: readonly string[]
  readonly constraints?: readonly string[]
  readonly criteria?: readonly { readonly id: string; readonly text: string }[]
  readonly tasks?: readonly {
    readonly title: string
    readonly description?: string
    readonly priority?: number
    readonly dependencies?: readonly string[]
    readonly files?: readonly string[]
  }[]
  readonly now: number
}

/**
 * Decompose an objective into a dependency graph. The plan always contains an investigation
 * step, one implementation step per required criterion (or a single implementation step for an
 * objective without criteria), a verification step and a review/refinement step.
 */
export function createInitialPlan(input: InitialPlanInput): { readonly tasks: readonly Task[]; readonly plan: PlanState } {
  const tasks: Task[] = []
  const research = makeTask(
    {
      title: `Analyze the workspace and plan for: ${short(input.objective, 100)}`,
      description: [
        input.expectedOutcome ? `Expected outcome: ${input.expectedOutcome}` : undefined,
        input.constraints && input.constraints.length > 0 ? `Constraints: ${input.constraints.join("; ")}` : undefined,
        input.secondaryObjectives && input.secondaryObjectives.length > 0
          ? `Secondary objectives: ${input.secondaryObjectives.join("; ")}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
      kind: "research",
      priority: 10,
      assignedRole: "research",
      createdBy: "system",
    },
    input.now,
  )
  tasks.push(research)

  const criteria = input.criteria ?? []
  const implementationIDs: string[] = []
  if (criteria.length > 0) {
    for (const [index, criterion] of criteria.entries()) {
      const task = makeTask(
        {
          title: `Satisfy criterion ${criterion.id}: ${short(criterion.text, 120)}`,
          kind: "implementation",
          priority: 8 + Math.max(0, 2 - index),
          dependencies: [research.id],
          requirementIDs: [criterion.id],
          assignedRole: "implementation",
          createdBy: "user",
        },
        input.now,
        tasks,
      )
      tasks.push(task)
      implementationIDs.push(task.id)
    }
  } else {
    const task = makeTask(
      {
        title: `Implement: ${short(input.objective, 140)}`,
        kind: "implementation",
        priority: 8,
        dependencies: [research.id],
        assignedRole: "implementation",
        createdBy: "system",
      },
      input.now,
      tasks,
    )
    tasks.push(task)
    implementationIDs.push(task.id)
  }

  const verification = makeTask(
    {
      title: "Verify all required criteria and checks",
      kind: "verification",
      priority: 6,
      dependencies: implementationIDs,
      requirementIDs: criteria.length > 0 ? criteria.map((criterion) => criterion.id) : undefined,
      assignedRole: "verification",
      createdBy: "system",
    },
    input.now,
    tasks,
  )
  tasks.push(verification)

  const review = makeTask(
    {
      title: "Review implementation quality and refine remaining gaps",
      kind: "review",
      priority: 5,
      dependencies: [verification.id],
      assignedRole: "reviewer",
      createdBy: "system",
    },
    input.now,
    tasks,
  )
  tasks.push(review)

  if (input.tasks && input.tasks.length > 0) {
    const added = addTasks(
      tasks,
      input.tasks.map((task) => ({
        title: task.title,
        ...(task.description ? { description: task.description } : {}),
        ...(task.priority !== undefined ? { priority: task.priority } : {}),
        dependencies: task.dependencies ?? [],
        ...(task.files ? { files: task.files } : {}),
        kind: "implementation" as const,
        createdBy: "user" as const,
      })),
      input.now,
      "user",
    )
    tasks.push(...added.tasks.slice(tasks.length))
  }

  const bounded = tasks.slice(0, 100)
  const active = readyTasks(bounded)[0]
  const plan: PlanState = {
    revision: 1,
    ...(active ? { activeTaskID: active.id } : {}),
    versions: [{ revision: 1, at: input.now, objectiveRevision: 1, reason: "initial plan", tasks: bounded }],
    updatedAt: input.now,
  }
  return { tasks: bounded, plan }
}

/**
 * Update the plan after an objective revision: completed work is kept but marked for
 * revalidation, an explicit revalidation task is added, and the plan revision is bumped.
 */
export function replanForObjectiveRevision(
  plan: PlanState,
  tasks: readonly Task[],
  objectiveRevision: number,
  now: number,
  reason = "objective revised",
): { readonly tasks: readonly Task[]; readonly plan: PlanState } {
  let nextTasks: readonly Task[] = replanForRevision(tasks, now)
  const needsRevalidation = nextTasks.length > 0 || nextTasks.some((task) => task.revalidationRequired) || completedTasks(nextTasks).length > 0
  if (needsRevalidation) {
    const title = `Revalidate completed work against objective revision ${objectiveRevision}`
    const exists = nextTasks.some((task) => task.title === title && task.status !== "completed" && task.status !== "cancelled")
    if (!exists) {
      const added = addTasks(
        nextTasks,
        [{ title, kind: "revalidation", priority: 9, dependencies: [], createdBy: "system" as const }],
        now,
        "system",
      )
      nextTasks = added.tasks
    }
  }
  const active = readyTasks(nextTasks)[0]
  const nextPlan = nextPlanRevision(plan, nextTasks, now, reason, objectiveRevision, active?.id)
  return { tasks: nextTasks, plan: nextPlan }
}

/**
 * Fold reviewer feedback into the plan: record next actions as tasks, re-open verification after
 * a regression, and choose the highest-priority ready task as the active subtask.
 */
export function updatePlanFromReview(
  plan: PlanState,
  tasks: readonly Task[],
  verdict: ReviewerVerdict | undefined,
  objectiveRevision: number,
  now: number,
  options: { readonly regression?: string } = {},
): { readonly tasks: readonly Task[]; readonly plan: PlanState; readonly added: readonly string[] } {
  let nextTasks: readonly Task[] = [...tasks]
  const addedTitles: string[] = []
  if (options.regression) {
    nextTasks = nextTasks.map((task) =>
      task.status === "completed" && (task.kind === "verification" || task.kind === "review" || task.kind === "refinement")
        ? { ...task, status: "pending" as TaskStatus, revalidationRequired: true, evidence: `regression: ${options.regression}`, updatedAt: now, completedAt: undefined }
        : task,
    )
  }
  if (verdict) {
    const proposals: TaskInput[] = []
    for (const action of verdict.nextActions.slice(0, 5)) {
      proposals.push({ title: action, kind: "implementation", priority: 7, createdBy: "model" })
    }
    for (const improvement of (verdict.improvements ?? []).slice(0, 5)) {
      proposals.push({ title: improvement, kind: "refinement", priority: 6, createdBy: "model" })
    }
    for (const proposal of verdict.tasks ?? []) {
      proposals.push({
        title: proposal.title,
        ...(proposal.priority !== undefined ? { priority: proposal.priority } : {}),
        dependencies: proposal.dependsOn ?? [],
        kind: "implementation",
        createdBy: "model",
      })
    }
    if (proposals.length > 0) {
      const result = addTasks(nextTasks, proposals, now, "model")
      nextTasks = result.tasks
      addedTitles.push(...result.added.map((task) => task.title))
    }
  }
  const active = readyTasks(nextTasks)[0]
  const changed =
    addedTitles.length > 0 || options.regression !== undefined || active?.id !== plan.activeTaskID
  if (!changed) return { tasks: nextTasks, plan, added: addedTitles }
  const nextPlan = nextPlanRevision(
    plan,
    nextTasks,
    now,
    options.regression
      ? `regression: ${options.regression}`
      : addedTitles.length > 0
        ? `reviewer proposed ${addedTitles.length} task(s)`
        : "active task updated",
    objectiveRevision,
    active?.id,
  )
  return { tasks: nextTasks, plan: nextPlan, added: addedTitles }
}

/** Mark the active task in progress and return the updated plan/tasks plus that task. */
export function activateNextTask(
  plan: PlanState,
  tasks: readonly Task[],
  now: number,
): { readonly plan: PlanState; readonly tasks: readonly Task[]; readonly active?: Task } {
  const existing = tasks.find((task) => task.id === plan.activeTaskID && task.status === "in_progress")
  if (existing) return { plan, tasks, active: existing }
  const ready = readyTasks(tasks)[0]
  if (!ready) return { plan, tasks }
  const nextTasks = startTask(tasks, ready.id, now)
  const nextPlan: PlanState = { ...plan, activeTaskID: ready.id, updatedAt: now }
  return { plan: nextPlan, tasks: nextTasks, active: nextTasks.find((task) => task.id === ready.id) }
}

export function completeActiveTask(
  plan: PlanState,
  tasks: readonly Task[],
  now: number,
  evidence: string,
  fingerprint?: string,
): { readonly plan: PlanState; readonly tasks: readonly Task[] } {
  if (!plan.activeTaskID) return { plan, tasks }
  const nextTasks = tasks.map((task) =>
    task.id === plan.activeTaskID && task.status !== "completed" && task.status !== "cancelled"
      ? {
          ...task,
          status: "completed" as const,
          evidence,
          ...(fingerprint ? { verifiedFingerprint: fingerprint } : {}),
          updatedAt: now,
          completedAt: now,
        }
      : task,
  )
  return { plan: { ...plan, activeTaskID: undefined, updatedAt: now }, tasks: nextTasks }
}

/** Complete every non-cancelled task when the host has verified completion. */
export function completeAllTasks(tasks: readonly Task[], now: number, evidence: string, fingerprint?: string): readonly Task[] {
  return tasks.map((task) =>
    task.status === "completed" || task.status === "cancelled"
      ? task
      : {
          ...task,
          status: "completed" as const,
          evidence,
          ...(fingerprint ? { verifiedFingerprint: fingerprint } : {}),
          revalidationRequired: false,
          updatedAt: now,
          completedAt: now,
        },
  )
}

export function planProgress(tasks: readonly Task[]): {
  readonly total: number
  readonly completed: number
  readonly pending: number
  readonly inProgress: number
  readonly blocked: number
  readonly remaining: number
  readonly revalidation: number
} {
  const completed = completedTasks(tasks).length
  const active = tasks.filter((task) => task.status === "in_progress").length
  const blocked = blockedTasks(tasks).length
  const pending = tasks.filter((task) => task.status === "pending").length
  const total = tasks.filter((task) => task.status !== "cancelled" && task.status !== "superseded").length
  return {
    total,
    completed,
    pending,
    inProgress: active,
    blocked,
    remaining: Math.max(0, total - completed),
    revalidation: pendingRevalidation(tasks).length,
  }
}

export function renderPlan(tasks: readonly Task[], plan: PlanState): string {
  if (tasks.length === 0) return "No plan has been created for this run."
  const progress = planProgress(tasks)
  const lines = [
    `Plan revision ${plan.revision} · ${progress.completed}/${progress.total} complete · ${progress.remaining} remaining`,
    "",
  ]
  for (const task of tasks) {
    const marker = task.id === plan.activeTaskID ? "▶" : task.status === "completed" ? "✓" : task.status === "blocked" ? "!" : "○"
    const deps = task.dependencies.length > 0 ? ` (after ${task.dependencies.join(", ")})` : ""
    const flag = task.revalidationRequired ? " [needs revalidation]" : ""
    lines.push(`${marker} ${task.id} [${task.status}] p${task.priority} ${task.title}${deps}${flag}`)
  }
  return lines.join("\n")
}

export function planSignature(plan: PlanState, tasks: readonly Task[]): string {
  return `${plan.revision}:${tasks.map((task) => `${task.id}:${task.status}:${normaliseTitle(task.title)}`).join("|")}`
}

export function taskTitleOf(contract: Pick<GoalContract, "tasks" | "plan">): string | undefined {
  const id = contract.plan.activeTaskID
  if (!id) return undefined
  return contract.tasks.find((task) => task.id === id)?.title
}

function short(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export { emptyPlan }
