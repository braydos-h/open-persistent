import type { Plugin } from "@opencode/plugin"
import { createPlugin } from "./plugin/server.js"
import { PersistentRpc } from "./plugin/rpc.js"

const plugin: Plugin.Plugin = {
  id: "opencode.persistent",
  setup: (ctx) => createPlugin().setup(ctx),
}

export default plugin
export { PersistentRpc }
export { createPlugin }
export { parseCommand, HELP } from "./plugin/command.js"
export { loadConfig, loadPersistentConfig, DEFAULT_CONFIG } from "./config.js"
export type { PersistentConfig } from "./config.js"
export type { GoalContract, PersistentState } from "./core/types.js"
