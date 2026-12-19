/**
 * Gemini (`…/models/<model>:generateContent` and `:streamGenerateContent`,
 * on Google AI and Vertex): request `{systemInstruction, contents, tools}`;
 * the stream (`?alt=sse`) sends whole `GenerateContentResponse` objects,
 * each holding the next piece of the candidate's parts.
 */

import type { JsonObject, JsonValue, ToolCall, TraceEvent, TraceMessage } from '@/types/trace'
import { eventJson, type SseEvent } from '../sse'
import {
  arr,
  chain,
  errorNote,
  isObject,
  makeMessage,
  num,
  reasoningEvent,
  str,
  type MessageContext,
  type ModelCall,
  type ToolDefinition,
} from './message'

interface Parts {
  text: string
  toolCalls: ToolCall[]
  events: TraceEvent[]
  responses: { name: string; id?: string; value: JsonValue }[]
}

/**
 * Parts to text, tool calls and reasoning. Streamed parts arrive in small
 * pieces, so consecutive thought texts are joined into one reasoning event.
 * Both camelCase and snake_case part names are accepted.
 */
function parseParts(parts: JsonValue | undefined): Parts {
  const out: Parts = { text: '', toolCalls: [], events: [], responses: [] }
  const texts: string[] = []
  let thought: { text: string; raw: JsonValue[] } | null = null
  const flushThought = () => {
    if (thought) out.events.push(reasoningEvent(thought.text, thought.raw))
    thought = null
  }
  for (const part of arr(parts)) {
    if (!isObject(part)) continue
    if (typeof part.text === 'string' && part.thought === true) {
      thought ??= { text: '', raw: [] }
      thought.text += part.text
      thought.raw.push(part)
      continue
    }
    flushThought()
    if (typeof part.text === 'string') texts.push(part.text)
    const fc = part.functionCall ?? part.function_call
    if (isObject(fc)) out.toolCalls.push({ id: str(fc.id), name: str(fc.name) ?? '?', args: fc.args, raw: part })
    const fr = part.functionResponse ?? part.function_response
    if (isObject(fr)) {
      out.responses.push({ name: str(fr.name) ?? '?', id: str(fr.id), value: fr.response ?? null })
      out.events.push({ kind: 'tool_result', label: str(fr.name) ?? 'functionResponse', raw: part })
    }
  }
  flushThought()
  out.text = texts.join('')
  return out
}

/** The model is in the URL: `…/models/gemini-2.5-pro:streamGenerateContent`. */
function geminiModelFromUrl(path: string): string | undefined {
  return /\/models\/([^/:]+)/.exec(path)?.[1]
}

function tools(body: JsonObject): ToolDefinition[] {
  return arr(body.tools).flatMap((t) =>
    isObject(t)
      ? arr(t.functionDeclarations ?? t.function_declarations).flatMap((d) =>
          isObject(d)
            ? [
                {
                  name: str(d.name) ?? '?',
                  description: str(d.description),
                  parameters: d.parameters ?? d.parametersJsonSchema,
                },
              ]
            : [],
        )
      : [],
  )
}

function usage(u: JsonValue | undefined): ModelCall['usage'] {
  if (!isObject(u)) return undefined
  return {
    input: num(u.promptTokenCount ?? u.prompt_token_count),
    output: num(u.candidatesTokenCount ?? u.candidates_token_count),
    total: num(u.totalTokenCount ?? u.total_token_count),
    // Google's JSON leaves out a field whose value is zero, so no counter means nothing was read.
    cacheRead: num(u.cachedContentTokenCount ?? u.cached_content_token_count) ?? 0,
  }
}

export function geminiRequest(body: JsonObject, ctx: MessageContext, path: string) {
  const messages: TraceMessage[] = []
  const results = new Map<string, { value: JsonValue; error: boolean }>()
  const system = body.systemInstruction ?? body.system_instruction
  if (system !== undefined) {
    const text = isObject(system) ? parseParts(system.parts).text : typeof system === 'string' ? system : ''
    messages.push(
      makeMessage(ctx, 'system', { role: 'system', content: system, text, raw: { systemInstruction: system } }),
    )
  }
  // Calls without ids are matched to responses by name, in order.
  const callIds: { name: string; id: string }[] = []
  arr(body.contents).forEach((c, i) => {
    if (!isObject(c)) return
    const parsed = parseParts(c.parts)
    parsed.toolCalls.forEach((call, j) => {
      call.id ??= `x${ctx.exchangeIndex}:m${i}:call${j}`
      callIds.push({ name: call.name, id: call.id })
    })
    for (const r of parsed.responses) {
      const match = r.id ?? callIds.find((c) => c.name === r.name && !results.has(c.id))?.id
      if (match) results.set(match, { value: r.value, error: false })
    }
    const toolOnly = parsed.responses.length > 0 && parsed.text === '' && parsed.toolCalls.length === 0
    messages.push(
      makeMessage(ctx, `m${i}`, {
        role: toolOnly ? 'tool' : c.role === 'model' ? 'assistant' : 'user',
        content: c.parts ?? null,
        text: parsed.text || parsed.responses.map((r) => JSON.stringify(r.value)).join('\n'),
        toolCalls: parsed.toolCalls,
        events: parsed.events,
        raw: c,
      }),
    )
  })
  return { model: geminiModelFromUrl(path), messages: chain(messages), tools: tools(body), results }
}

function replyFromChunks(chunks: JsonObject[], ctx: MessageContext): Partial<ModelCall> {
  const parts: JsonValue[] = []
  let stopReason: string | undefined
  let u: JsonValue | undefined
  let model: string | undefined
  const errors: string[] = []
  for (const chunk of chunks) {
    const error = errorNote(chunk)
    if (error) errors.push(error)
    model = str(chunk.modelVersion) ?? str(chunk.model_version) ?? model
    const usageMetadata = chunk.usageMetadata ?? chunk.usage_metadata
    if (usageMetadata !== undefined) u = usageMetadata
    const candidate = arr(chunk.candidates).find(isObject)
    if (!candidate) continue
    stopReason = str(candidate.finishReason) ?? str(candidate.finish_reason) ?? stopReason
    if (isObject(candidate.content)) parts.push(...arr(candidate.content.parts))
  }
  const parsed = parseParts(parts)
  const tokens = usage(u)
  const reply = makeMessage(ctx, 'reply', {
    role: 'assistant',
    content: parts,
    text: parsed.text,
    toolCalls: parsed.toolCalls.map((c) => ({ ...c, status: 'pending' as const })),
    events: parsed.events,
    errors,
    model,
    tokens,
    status: stopReason,
    raw: { parts, finishReason: stopReason ?? null, usageMetadata: u ?? null },
  })
  return { reply, usage: tokens, stopReason }
}

export function geminiReply(
  body: JsonValue | undefined,
  events: SseEvent[] | null,
  ctx: MessageContext,
): Partial<ModelCall> {
  if (events) return replyFromChunks(events.map(eventJson).filter(isObject) as JsonObject[], ctx)
  const note = errorNote(body)
  // Without `alt=sse` the stream is one JSON array of responses.
  const chunks = Array.isArray(body)
    ? body.filter(isObject)
    : isObject(body) && Array.isArray(body.candidates)
      ? [body]
      : []
  if (chunks.some((c) => Array.isArray(c.candidates))) return replyFromChunks(chunks, ctx)
  return note ? { replyNote: note } : {}
}
