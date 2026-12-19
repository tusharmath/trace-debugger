/** Building the debugger's message model from vendor payloads. */

import { extractText } from '@/lib/text'
import type { JsonObject, JsonValue, MessageRole, TokenUsage, ToolCall, TraceEvent, TraceMessage } from '@/types/trace'

export type Vendor = 'anthropic' | 'openai-responses' | 'openai-chat' | 'gemini'

export const VENDOR_LABELS: Record<Vendor, string> = {
  anthropic: 'Anthropic Messages',
  'openai-responses': 'OpenAI Responses',
  'openai-chat': 'OpenAI Chat Completions',
  gemini: 'Gemini',
}

export interface ToolDefinition {
  name: string
  description?: string
  parameters?: JsonValue
}

/** A model call: what was sent and what came back, in the message model. */
export interface ModelCall {
  vendor: Vendor
  model?: string
  /** The request's history: system prompt first, then the messages. */
  messages: TraceMessage[]
  tools: ToolDefinition[]
  /** The assistant reply, reassembled from the stream or the JSON body. */
  reply: TraceMessage | null
  /** Why there is no reply, when there is none. */
  replyNote?: string
  usage?: TokenUsage & { cacheRead?: number; cacheWrite?: number }
  stopReason?: string
  streamed: boolean
  /** Session id for grouping, when the request carries one. */
  sessionKey?: string
}

interface MessageSeed {
  role: MessageRole
  content?: JsonValue
  text?: string
  toolCalls?: ToolCall[]
  events?: TraceEvent[]
  errors?: string[]
  model?: string
  tokens?: TokenUsage
  status?: string
  durationMs?: number
  timestamp?: string
  raw?: JsonValue
}

/** Context for the ids and lines of the messages built for one exchange. */
export interface MessageContext {
  exchangeIndex: number
  line: number
  timestamp?: string
}

export function makeMessage(ctx: MessageContext, key: string, seed: MessageSeed): TraceMessage {
  const content = seed.content
  const contentText = seed.text ?? (content === undefined ? '' : (extractText(content) ?? ''))
  const raw: JsonObject = seed.raw !== undefined && isObject(seed.raw) ? seed.raw : { value: seed.raw ?? null }
  return {
    id: `x${ctx.exchangeIndex}:${key}`,
    parentId: null,
    conversationId: `x${ctx.exchangeIndex}`,
    role: seed.role,
    line: ctx.line,
    timestamp: seed.timestamp ?? ctx.timestamp,
    model: seed.model,
    content,
    contentText,
    toolCalls: seed.toolCalls ?? [],
    events: seed.events ?? [],
    fileChanges: [],
    commands: [],
    stateChanges: [],
    errors: seed.errors ?? [],
    durationMs: seed.durationMs,
    tokens: seed.tokens,
    status: seed.status,
    raw: [{ line: ctx.line, data: raw }],
    syntheticId: true,
  }
}

/** Chain messages in order so the conversation tree renders them linearly. */
export function chain(messages: TraceMessage[]): TraceMessage[] {
  for (let i = 1; i < messages.length; i++) messages[i].parentId = messages[i - 1].id
  return messages
}

/**
 * Attach tool results to the tool calls that asked for them, by id. Calls
 * left without a result in a request are marked pending.
 */
export function linkToolResults(messages: TraceMessage[], results: Map<string, { value: JsonValue; error: boolean }>) {
  for (const m of messages) {
    for (const call of m.toolCalls) {
      if (call.id === undefined) continue
      const result = results.get(call.id)
      if (result) {
        call.result = result.value
        call.status = result.error ? 'error' : 'ok'
      } else if (call.status === undefined) {
        call.status = 'pending'
      }
    }
  }
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function str(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function num(value: JsonValue | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function arr(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : []
}

/** Parse a JSON string of tool arguments, keeping the text if it is not JSON. */
export function parseArgs(text: string): JsonValue {
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text) as JsonValue
  } catch {
    return text
  }
}

export function normaliseRole(role: string | undefined): MessageRole {
  switch (role) {
    case 'user':
      return 'user'
    case 'assistant':
    case 'model':
      return 'assistant'
    case 'system':
    case 'developer':
      return 'system'
    case 'tool':
    case 'function':
      return 'tool'
    default:
      return 'unknown'
  }
}

export function reasoningEvent(text: string, raw: JsonValue): TraceEvent {
  return { kind: 'reasoning', label: 'reasoning', detail: text, raw }
}

/**
 * A readable note for an error body: `{error: {type, message}}`,
 * `{error: "text"}`, `{message}`, or any of those wrapped in an array
 * (Gemini's streaming endpoint without `alt=sse`). `null` when the body is
 * not an error.
 */
export function errorNote(body: JsonValue | undefined): string | null {
  if (Array.isArray(body)) {
    for (const item of body) {
      const note = errorNote(item)
      if (note) return note
    }
    return null
  }
  if (!isObject(body)) return null
  const error = body.error
  if (typeof error === 'string') return error
  if (isObject(error)) {
    const kind =
      str(error.type) ??
      str(error.status) ??
      str(error.code) ??
      (typeof error.code === 'number' ? String(error.code) : undefined)
    const message = str(error.message) ?? ''
    return kind ? `${kind}: ${message}` : message || 'error'
  }
  if (body.type === 'error' && str(body.message)) return str(body.message)!
  // FastAPI-style `{"detail": "…"}` (the ChatGPT Codex backend answers this way).
  if (str(body.detail)) return str(body.detail)!
  return null
}
