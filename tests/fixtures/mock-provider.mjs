/**
 * Deterministic OpenAI-compatible mock provider for integration tests.
 *
 * It implements just enough of `/v1/chat/completions` (streaming and non-streaming) to drive a real
 * OpenCode server without any paid API access. Behaviour is scripted from the conversation:
 *
 * - a reviewer prompt gets a structured COMPLETE verdict,
 * - a request whose last message is a tool result gets a final text answer,
 * - anything else asks to write a file.
 *
 * Every request is recorded so a test can prove that a resting run made no model calls.
 */
import { createServer } from "node:http"

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.role !== "user") continue
    if (typeof message.content === "string") return message.content
    if (Array.isArray(message.content))
      return message.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
  }
  return ""
}

function allText(messages) {
  return messages
    .map((message) => {
      if (typeof message.content === "string") return message.content
      if (Array.isArray(message.content)) return message.content.map((part) => part?.text ?? "").join("\n")
      return ""
    })
    .join("\n")
}

function sseChunk(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function completionChunk({ id, model, delta, finish }) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  }
}

function plan(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const text = allText(messages)
  const last = messages[messages.length - 1]
  const named = /([A-Za-z0-9_.-]+\.txt)/.exec(text)
  const file = body.mockFile ?? named?.[1] ?? "MIGRATED.txt"
  const multi = /MOCK_MULTI/.test(text)
  const failVerification = /MOCK_FAIL_VERIFY/.test(text)
  const toolTurns = messages.filter((message) => message?.role === "assistant" && Array.isArray(message.tool_calls)).length

  if (/you are now the reviewer/i.test(text) || /reply with exactly one json object/i.test(text))
    return {
      kind: "text",
      text: JSON.stringify({
        decision: "COMPLETE",
        // Native Goal Mode's judge uses the `verdict` key; Persistent Mode uses `decision`.
        verdict: "done",
        reason: "the file exists and the deterministic check passed",
        evidence: [`created ${file}`, "the required check exited 0"],
        unresolved: [],
        next_actions: [],
      }),
    }
  if (/generate a title|summarize the conversation/i.test(text)) return { kind: "text", text: "Persistent migration" }

  if (failVerification) {
    if (last && last.role === "tool") return { kind: "text", text: "Done. I believe the check should pass now." }
    return {
      kind: "tool",
      name: "write",
      arguments: JSON.stringify({ path: "WRONG.txt", content: "not the expected file\n" }),
    }
  }

  if (multi) {
    // One write per turn. The boundary has to continue two more times before STEP3.txt exists, so
    // the integration test exercises real multi-iteration execution rather than one long agent turn.
    if (last && last.role === "tool") return { kind: "text", text: `Step ${toolTurns} complete.` }
    if (toolTurns < 3) {
      return {
        kind: "tool",
        name: "write",
        arguments: JSON.stringify({ path: `STEP${toolTurns + 1}.txt`, content: `step ${toolTurns + 1}\n` }),
      }
    }
    return { kind: "text", text: "All steps are complete." }
  }

  if (last && last.role === "tool")
    return { kind: "text", text: `Done. ${file} exists and the required checks pass.` }
  return {
    kind: "tool",
    name: "write",
    arguments: JSON.stringify({ path: file, content: "migrated\n" }),
  }
}

export function startMockProvider(options = {}) {
  const requests = []
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          object: "list",
          data: [{ id: options.model ?? "mock-model", object: "model", owned_by: "test", created: 0 }],
        }),
      )
      return
    }
    if (request.method !== "POST" || !request.url?.includes("/chat/completions")) {
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: "not found" } }))
      return
    }
    let raw = ""
    request.on("data", (chunk) => {
      raw += chunk
    })
    request.on("end", async () => {
      let body = {}
      try {
        body = JSON.parse(raw)
      } catch {
        body = {}
      }
      const conversation = allText(Array.isArray(body.messages) ? body.messages : [])
      if (/MOCK_SLOW/.test(conversation)) await new Promise((resolve) => setTimeout(resolve, 500))
      if (
        /MOCK_PROVIDER_FAIL/.test(conversation) &&
        /you are now the reviewer|reply with exactly one json object/i.test(conversation)
      ) {
        requests.push({ at: Date.now(), stream: body.stream === true, toolCount: 0, decision: "error", prompt: lastUserText(body.messages ?? []).slice(0, 200) })
        response.writeHead(401, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "mock provider failure (MOCK_PROVIDER_FAIL)", type: "authentication_error" } }))
        return
      }
      const decision = plan(body)
      requests.push({
        at: Date.now(),
        stream: body.stream === true,
        toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
        decision: decision.kind,
        prompt: lastUserText(body.messages ?? []).slice(0, 200),
      })
      const id = `chatcmpl_${requests.length}`
      const model = body.model ?? options.model ?? "mock-model"

      if (body.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        })
        if (decision.kind === "text") {
          response.write(sseChunk(completionChunk({ id, model, delta: { role: "assistant", content: decision.text } })))
          response.write(sseChunk(completionChunk({ id, model, delta: {}, finish: "stop" })))
        } else {
          response.write(
            sseChunk(
              completionChunk({
                id,
                model,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${requests.length}`,
                      type: "function",
                      function: { name: decision.name, arguments: decision.arguments },
                    },
                  ],
                },
              }),
            ),
          )
          response.write(sseChunk(completionChunk({ id, model, delta: {}, finish: "tool_calls" })))
        }
        // OpenAI streaming reports usage in a final chunk with no choices. The host uses it, so the
        // integration tests can assert real token accounting rather than a synthetic zero.
        response.write(
          sseChunk({
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        )
        response.write("data: [DONE]\n\n")
        response.end()
        return
      }

      const message =
        decision.kind === "text"
          ? { role: "assistant", content: decision.text }
          : {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_${requests.length}`,
                  type: "function",
                  function: { name: decision.name, arguments: decision.arguments },
                },
              ],
            }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message, finish_reason: decision.kind === "text" ? "stop" : "tool_calls" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      )
    })
  })

  return new Promise((resolve, reject) => {
    server.on("error", reject)
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      resolve({
        port,
        baseURL: `http://127.0.0.1:${port}/v1`,
        requests,
        get count() {
          return requests.length
        },
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.()
            server.close(() => done())
          }),
      })
    })
  })
}

export { lastUserText, allText, plan }
