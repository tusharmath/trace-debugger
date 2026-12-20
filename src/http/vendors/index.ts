/**
 * Choosing a vendor adapter for an exchange: by host and path first, then
 * by the request body's shape (a gateway or custom provider can serve any
 * format from any host).
 */

import type { JsonObject } from '@/types/trace'
import type { Exchange } from '../format'
import { header, isJsonObject, parseUrl } from '../exchange'
import { isScrubbed, userIdSession } from '../session'
import { sseEvents } from '../sse'
import { anthropicReply, anthropicRequest } from './anthropic'
import { geminiReply, geminiRequest } from './gemini'
import { linkToolResults, type MessageContext, type ModelCall, type Vendor } from './message'
import { chatReply, chatRequest } from './openaiChat'
import { responsesReply, responsesRequest } from './openaiResponses'

export { VENDOR_LABELS, type ModelCall, type Vendor } from './message'

/** Endpoints that take a model but are not a conversation. */
const NOT_MODEL_CALLS =
  /\/(embeddings|moderations|messages\/count_tokens|images\/\w+|audio\/\w+)$|:(embedContent|batchEmbedContents|countTokens)$/i

function byPath(host: string, path: string): Vendor | null {
  if (/:(stream)?generatecontent$/i.test(path)) return 'gemini'
  if (/\/chat\/completions$/.test(path)) return 'openai-chat'
  if (/\/responses$/.test(path)) return 'openai-responses'
  if (/\/v1\/messages$/.test(path) || (host.includes('anthropic') && /\/messages$/.test(path))) return 'anthropic'
  return null
}

/** Roles a chat-style `messages` array holds; anything else is not a model request. */
const CHAT_ROLES = new Set(['user', 'assistant', 'system', 'developer', 'tool'])

function byShape(body: JsonObject): Vendor | null {
  if (
    Array.isArray(body.contents) &&
    body.contents.length > 0 &&
    body.contents.every((c) => isJsonObject(c) && Array.isArray(c.parts))
  )
    return 'gemini'
  if ('input' in body && ('model' in body || 'instructions' in body)) return 'openai-responses'
  if (
    Array.isArray(body.messages) &&
    body.messages.length > 0 &&
    body.messages.every((m) => isJsonObject(m) && typeof m.role === 'string' && CHAT_ROLES.has(m.role))
  ) {
    // Anthropic keeps the system prompt outside the messages and requires
    // max_tokens; it also has typed content blocks such as tool_use.
    if ('system' in body || 'anthropic_version' in body) return 'anthropic'
    const blockTypes = body.messages.flatMap((m) =>
      isJsonObject(m) && Array.isArray(m.content) ? m.content.map((b) => (isJsonObject(b) ? b.type : null)) : [],
    )
    if (blockTypes.some((t) => t === 'tool_use' || t === 'tool_result')) return 'anthropic'
    return 'openai-chat'
  }
  return null
}

/** The vendor format of an exchange, or `null` for a non-model call. */
export function detectVendor(exchange: Exchange): Vendor | null {
  if (exchange.method !== 'POST') return null
  const { host, path } = parseUrl(exchange.url)
  if (NOT_MODEL_CALLS.test(path)) return null
  const body = exchange.request.body
  const fromPath = byPath(host, path)
  if (fromPath) return isJsonObject(body) || body === undefined ? fromPath : null
  return isJsonObject(body) ? byShape(body) : null
}

/**
 * A session id the request carries, for grouping into conversations. A
 * scrubbed value (the recorder writes `[removed]` for some headers) is
 * skipped: it is the same on every call, so the next source decides.
 */
function sessionKey(exchange: Exchange): string | undefined {
  const headers = exchange.request.headers
  for (const name of ['x-claude-code-session-id', 'x-opencode-session', 'session_id', 'session-id']) {
    const value = header(headers, name)
    if (value && !isScrubbed(value)) return `${name}:${value}`
  }
  const body = exchange.request.body
  if (isJsonObject(body)) {
    if (typeof body.prompt_cache_key === 'string' && !isScrubbed(body.prompt_cache_key))
      return `prompt_cache_key:${body.prompt_cache_key}`
    const meta = body.metadata
    if (isJsonObject(meta) && typeof meta.user_id === 'string') {
      // Claude Code carries its session in metadata.user_id.
      const session = userIdSession(meta.user_id)
      if (session && !isScrubbed(session)) return `x-claude-code-session-id:${session}`
    }
  }
  return undefined
}

function isStream(exchange: Exchange): boolean {
  const type = header(exchange.response?.headers, 'content-type') ?? ''
  return type.toLowerCase().startsWith('text/event-stream')
}

/** The model call in an exchange, or `null` for a non-model call. */
export function modelCall(exchange: Exchange): ModelCall | null {
  const vendor = detectVendor(exchange)
  if (!vendor) return null
  const ctx: MessageContext = { exchangeIndex: exchange.index, line: exchange.line, timestamp: exchange.started_at }
  const body = isJsonObject(exchange.request.body) ? exchange.request.body : {}
  const { path } = parseUrl(exchange.url)
  const request =
    vendor === 'anthropic'
      ? anthropicRequest(body, ctx)
      : vendor === 'openai-chat'
        ? chatRequest(body, ctx)
        : vendor === 'openai-responses'
          ? responsesRequest(body, ctx)
          : geminiRequest(body, ctx, path)

  const response = exchange.response
  const streamed = isStream(exchange)
  let reply: Partial<ModelCall> = {}
  if (response) {
    const events = streamed && typeof response.body === 'string' ? sseEvents(response.body, response.events) : null
    const replyCtx = { ...ctx, timestamp: exchange.started_at }
    reply =
      vendor === 'anthropic'
        ? anthropicReply(response.body, events, replyCtx)
        : vendor === 'openai-chat'
          ? chatReply(response.body, events, replyCtx)
          : vendor === 'openai-responses'
            ? responsesReply(response.body, events, replyCtx)
            : geminiReply(response.body, events, replyCtx)
  }

  linkToolResults(request.messages, request.results)
  let replyNote = reply.replyNote
  if (reply.reply) {
    reply.reply.durationMs = exchange.duration_ms
    if (exchange.outcome !== 'complete') {
      reply.reply.errors.push(
        `reply ${exchange.outcome}${exchange.error ? `: ${exchange.error}` : ''} — it may be incomplete`,
      )
    }
    if (response && response.status >= 400) reply.reply.errors.push(`HTTP ${response.status}`)
    const last = request.messages[request.messages.length - 1]
    if (last) reply.reply.parentId = last.id
  } else if (!replyNote) {
    replyNote = !response
      ? `No response: ${exchange.outcome}${exchange.error ? ` (${exchange.error})` : ''}`
      : response.body_meta
        ? `The reply body was not stored (${response.body_meta.content_type || 'unknown type'}, ${response.body_meta.size} bytes).`
        : `HTTP ${response.status}: no reply could be read from the body.`
  }

  return {
    vendor,
    model: request.model ?? reply.reply?.model,
    messages: request.messages,
    tools: request.tools,
    reply: reply.reply ?? null,
    replyNote,
    usage: reply.usage,
    stopReason: reply.stopReason,
    streamed,
    sessionKey: sessionKey(exchange),
  }
}
