import { describe, expect, it } from "vitest"
import { isPathWithinDirectory, resolveWithin } from "../../src/core/paths.js"
import { resolveWithin as resolveWithinCheck } from "../../src/verification/checks.js"

describe("resolveWithin", () => {
  it("resolves POSIX targets inside the directory", () => {
    expect(resolveWithin("/w", "package.json")).toBe("/w/package.json")
    expect(resolveWithin("/w/", "sub/file.txt")).toBe("/w/sub/file.txt")
    expect(resolveWithin("/w", "/w/file.txt")).toBe("/w/file.txt")
  })

  it("rejects POSIX traversal outside the directory", () => {
    expect(resolveWithin("/w", "../etc/passwd")).toBeUndefined()
    expect(resolveWithin("/w", "/etc/passwd")).toBeUndefined()
    expect(resolveWithin("/w", "")).toBeUndefined()
  })

  it("handles Windows-style directories and targets", () => {
    expect(resolveWithin("C:\\proj", "package.json")).toBe("C:/proj/package.json")
    expect(resolveWithin("C:\\proj", "sub\\file.txt")).toBe("C:/proj/sub/file.txt")
    expect(resolveWithin("C:\\proj", "C:\\proj\\file.txt")).toBe("C:/proj/file.txt")
  })

  it("rejects Windows traversal and other drives", () => {
    expect(resolveWithin("C:\\proj", "..\\secret.txt")).toBeUndefined()
    expect(resolveWithin("C:\\proj", "D:\\other\\file.txt")).toBeUndefined()
    expect(resolveWithin("C:\\proj", "C:\\other\\file.txt")).toBeUndefined()
  })

  it("compares Windows-style prefixes case-insensitively", () => {
    expect(resolveWithin("c:\\Proj", "FILE.txt")).toBe("c:/Proj/FILE.txt")
  })

  it("is the same helper the verification checks use", () => {
    expect(resolveWithinCheck("C:\\proj", "package.json")).toBe(resolveWithin("C:\\proj", "package.json"))
    expect(isPathWithinDirectory("C:\\proj", "a/b.txt")).toBe(true)
    expect(isPathWithinDirectory("C:\\proj", "..\\a.txt")).toBe(false)
  })
})
