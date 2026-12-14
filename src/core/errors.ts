/**
 * Formatting for unknown thrown values.
 *
 * Host and RPC errors are not always `Error` instances: the OpenCode promise
 * client's RPC layer, for example, throws plain `{ type, message }` objects.
 * `String(error)` on those yields "[object Object]", which is useless in a
 * toast, a check summary or a log line. `errorMessage` extracts the human
 * readable message when one exists and never returns "[object Object]".
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || "unknown error"
  if (typeof error === "string") return error.trim() || "unknown error"
  if (error !== null && typeof error === "object") {
    const value = error as Record<string, unknown>
    const message = value["message"]
    if (typeof message === "string" && message.trim()) return message
    const data = value["data"]
    if (data !== null && typeof data === "object") {
      const nested = (data as Record<string, unknown>)["message"]
      if (typeof nested === "string" && nested.trim()) return nested
    }
    try {
      const json = JSON.stringify(error)
      if (json && json !== "{}") return json.length > 300 ? `${json.slice(0, 300)}…` : json
    } catch {
      // Fall through to the generic message below.
    }
    const tag = value["_tag"] ?? value["type"]
    if (typeof tag === "string" && tag.trim()) return tag
    return "unknown error"
  }
  if (error === null || error === undefined) return "unknown error"
  return String(error)
}

/**
 * True when an RPC call failed because the plugin's server part has not
 * finished registering its RPC port yet (`rpc.unavailable`). That happens for
 * a short window after a session/location boots the plugin, and the call is
 * safe to retry: the handler never ran.
 */
export function isRpcUnavailable(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false
  const value = error as Record<string, unknown>
  if (value["type"] === "rpc.unavailable") return true
  const message = typeof value["message"] === "string" ? value["message"] : ""
  return /rpc\.unavailable|RPC is unavailable/i.test(message) || /RPC is unavailable/i.test(errorMessage(error))
}
