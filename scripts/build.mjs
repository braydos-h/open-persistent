import { build } from "esbuild"

const shared = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: false,
  logLevel: "info",
  legalComments: "none",
}

// The server part is self-contained: it only uses node builtins plus types from `@opencode/plugin`,
// so the bundle has no runtime dependency on this package's own node_modules.
await build({
  ...shared,
  entryPoints: ["src/index.ts"],
  outfile: "dist/server.js",
  external: ["node:*"],
})

// The TUI part renders with the host's Solid and OpenTUI, which are provided at runtime.
await build({
  ...shared,
  entryPoints: ["src/tui.tsx"],
  outfile: "dist/tui.js",
  external: ["node:*", "solid-js", "solid-js/*", "@opencode/*", "@opentui/*"],
  jsx: "automatic",
  jsxImportSource: "@opentui/solid",
})

// The RPC contract has no dependencies at all; clients can import it on its own.
await build({
  ...shared,
  entryPoints: ["src/plugin/rpc.ts"],
  outfile: "dist/rpc.js",
  external: ["node:*"],
})

// Host-independent core and the deterministic test harness are published entry points too.
await build({
  ...shared,
  entryPoints: ["src/core/index.ts"],
  outfile: "dist/core.js",
  external: ["node:*"],
})

await build({
  ...shared,
  entryPoints: ["src/testing/index.ts"],
  outfile: "dist/testing.js",
  external: ["node:*"],
})
