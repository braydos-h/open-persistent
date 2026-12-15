import { boundText, redact } from "../core/goal-contract.js"

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Remove control characters and bound external content before it enters logs or prompts. */
export function sanitizeExternalData(value: unknown, max = 2_000): string {
  let text: string
  if (typeof value === "string") text = value
  else {
    try {
      text = JSON.stringify(value ?? null)
    } catch {
      text = String(value)
    }
  }
  return boundText(redact(text.replace(CONTROL_CHARS, "")), max)
}

/** Wrap untrusted external content in a fenced data block that cannot close early. */
export function wrapExternalData(label: string, value: unknown, max = 2_000): string {
  const cleanLabel = label.replace(/[^a-zA-Z0-9_.:-]/g, "_")
  const text = sanitizeExternalData(value, max)
    .replaceAll("```", "` ` `")
    .replaceAll("</untrusted_external_data>", "&lt;/untrusted_external_data&gt;")
    .replaceAll("<untrusted_external_data", "&lt;untrusted_external_data")
  return [`<untrusted_external_data source="${cleanLabel}">`, "```", text, "```", "</untrusted_external_data>"].join("\n")
}

/** Match an optional substring/regex event filter without throwing on invalid user regexes. */
export function matchesEventFilter(filter: string | undefined, text: string): boolean {
  if (!filter || filter.trim() === "") return true
  const trimmed = filter.trim()
  if (trimmed.length > 500) return text.includes(trimmed.slice(0, 500))
  try {
    return new RegExp(trimmed, "i").test(text)
  } catch {
    return text.toLowerCase().includes(trimmed.toLowerCase())
  }
}

export function redactSecrets(text: string): string {
  return redact(text)
}

export function sanitizeError(error: unknown, max = 400): string {
  return boundText(redact(error instanceof Error ? error.message : String(error)), max)
}
