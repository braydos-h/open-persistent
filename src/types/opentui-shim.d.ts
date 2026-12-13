/**
 * OpenTUI / Solid JSX declarations for the TUI part.
 *
 * OpenCode provides `@opentui/solid` at runtime (an optional peer dependency of the plugin SDK), so
 * the plugin declares the small element surface it uses instead of shipping the renderer's types.
 *
 * This file is intentionally a script (no imports/exports) so `declare module` is ambient: TS then
 * resolves the JSX runtime without the package being installed in this repository.
 */
interface PersistentModeIntrinsicElements {
  box: {
    flexDirection?: "row" | "column"
    gap?: number
    padding?: number
    paddingLeft?: number
    paddingRight?: number
    paddingTop?: number
    paddingBottom?: number
    margin?: number
    border?: boolean | ("single" | "double" | "rounded" | "bold")
    borderColor?: string
    backgroundColor?: string
    width?: number | string
    height?: number | string
    flexGrow?: number
    flexShrink?: number
    alignItems?: "flex-start" | "center" | "flex-end" | "stretch"
    justifyContent?: "flex-start" | "center" | "flex-end" | "space-between"
    children?: unknown
    [key: string]: unknown
  }
  text: {
    fg?: string
    bg?: string
    bold?: boolean
    dim?: boolean
    italic?: boolean
    underline?: boolean
    wrap?: "none" | "word" | "char"
    children?: unknown
    [key: string]: unknown
  }
  span: {
    fg?: string
    bg?: string
    bold?: boolean
    dim?: boolean
    italic?: boolean
    children?: unknown
    [key: string]: unknown
  }
  b: { fg?: string; children?: unknown; [key: string]: unknown }
  i: { fg?: string; children?: unknown; [key: string]: unknown }
}

declare module "@opentui/solid/jsx-runtime" {
  export namespace JSX {
    interface Element extends Node {}
    interface IntrinsicElements extends PersistentModeIntrinsicElements {}
  }
  export const jsx: unknown
  export const jsxs: unknown
  export const Fragment: unknown
}

declare module "@opentui/solid" {
  export type { JSX } from "@opentui/solid/jsx-runtime"
}
