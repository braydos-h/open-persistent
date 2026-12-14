/**
 * Public, host-independent surface of the persistent engine.
 * Useful for embedding the controller in another harness or for tests.
 */
export * from "./types.js"
export * from "./ports.js"
export * from "./state-machine.js"
export * from "./goal-contract.js"
export * from "./clock.js"
export * from "./lock.js"
export { PersistentController, type ControllerOptions, type CommandResult } from "./controller.js"
export { ContinuationEngine, newRuntime, INSTRUCTION_KEY, type BoundaryOutcome, type RunRuntime } from "./continuation.js"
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
