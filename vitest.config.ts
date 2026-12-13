import { defineConfig } from "vitest/config"
import path from "node:path"

export default defineConfig({
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "@opentui/solid",
  },
  resolve: {
    alias: {
      // The TUI part renders with the host's OpenTUI runtime. Tests only exercise the wiring, so a
      // tiny JSX stub is enough and keeps the renderer out of the test dependencies.
      "@opentui/solid/jsx-runtime": path.resolve(import.meta.dirname, "tests/fixtures/jsx-runtime.ts"),
      "@opentui/solid/jsx-dev-runtime": path.resolve(import.meta.dirname, "tests/fixtures/jsx-runtime.ts"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    reporters: ["default"],
  },
})
