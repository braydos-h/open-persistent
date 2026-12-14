import { describe, expect, it } from "vitest"
import { errorMessage, isRpcUnavailable } from "../../src/core/errors.js"

describe("errorMessage", () => {
  it("uses the message of an Error", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom")
  })

  it("extracts the message from plain-object RPC errors", () => {
    const rpcError = { type: "rpc.unavailable", message: "RPC is unavailable: opencode.persistent" }
    expect(errorMessage(rpcError)).toBe("RPC is unavailable: opencode.persistent")
    expect(errorMessage(rpcError)).not.toBe("[object Object]")
  })

  it("finds a nested data message", () => {
    expect(errorMessage({ data: { message: "inner reason" } })).toBe("inner reason")
  })

  it("never returns [object Object]", () => {
    for (const value of [{}, { code: 42 }, [], null, undefined, "", { type: "x" }]) {
      expect(errorMessage(value)).not.toBe("[object Object]")
      expect(errorMessage(value)).toBeTypeOf("string")
      expect(errorMessage(value).length).toBeGreaterThan(0)
    }
    expect(errorMessage("plain string")).toBe("plain string")
  })
})

describe("isRpcUnavailable", () => {
  it("recognises the rpc.unavailable failure shape", () => {
    expect(isRpcUnavailable({ type: "rpc.unavailable", message: "RPC is unavailable: opencode.persistent" })).toBe(true)
    expect(isRpcUnavailable({ message: "RPC is unavailable: opencode.persistent" })).toBe(true)
    expect(isRpcUnavailable(new Error("RPC is unavailable: opencode.persistent"))).toBe(true)
  })

  it("rejects unrelated errors", () => {
    expect(isRpcUnavailable(new Error("boom"))).toBe(false)
    expect(isRpcUnavailable({ type: "rpc.internal", message: "boom" })).toBe(false)
    expect(isRpcUnavailable(null)).toBe(false)
    expect(isRpcUnavailable("rpc.unavailable")).toBe(false)
  })
})
