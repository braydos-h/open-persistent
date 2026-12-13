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
export type { GoalContract } from "./core/types.js"
