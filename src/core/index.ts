/**
 * Public, host-independent surface of the persistent engine.
 * Useful for embedding the controller in another harness or for tests.
 */
export * from "./types.js"
export * from "./errors.js"
export { isPathWithinDirectory } from "./paths.js"
export * from "./ports.js"
export * from "./state-machine.js"
export * from "./goal-contract.js"
export * from "./clock.js"
export * from "./lock.js"
export { PersistentController, type ControllerOptions, type CommandResult } from "./controller.js"
export { ContinuationEngine, newRuntime, INSTRUCTION_KEY, type BoundaryOutcome, type RunRuntime } from "./continuation.js"
export * from "../config.js"
export * from "../budgets/accounting.js"
export * from "../context/checkpoint.js"
export * from "../context/prompts.js"
export * from "../persistence/store.js"
export * from "../persistence/migrations.js"
export * from "../persistence/recovery.js"
export * from "../progress/stagnation.js"
export * from "../scheduling/conditions.js"
export * from "../scheduling/events.js"
export * from "../scheduling/scheduler.js"
export * from "../verification/checks.js"
export * from "../verification/reviewer.js"
export * from "../verification/improvement.js"
export * from "../goals/index.js"
export * from "../resources/retries.js"
export * from "../resources/limits.js"
export * from "../resources/tokens.js"
export * from "../agents/coordinator.js"
export * from "../agents/worktrees.js"
export * from "../security/sanitization.js"
export {
  DEFAULT_PROTECTED_PATHS,
  absoluteWithin,
  checkToolBoundary,
  isDirectoryWithin,
  isPathWithinDirectory as isPathWithinBoundary,
  isProtectedPath,
  normalizeWorkspacePath,
  safeResolve,
  toolTargets,
  worktreesConflict,
} from "../security/boundaries.js"
export * from "../security/permissions.js"
export * from "../telemetry/logger.js"
export * from "../telemetry/report.js"
export * from "../memory/compaction.js"
export * from "../memory/context.js"
export * from "../steering/feedback.js"
export * from "../steering/queue.js"
export * from "../steering/interruption.js"
