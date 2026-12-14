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

function parseParts(parts: JsonValue | undefined): Parts {
  const out: Parts = { text: '', toolCalls: [], events: [], responses: [] }
  const texts: string[] = []
  for (const part of arr(parts)) {
    if (!isObject(part)) continue
    if (typeof part.text === 'string') {
      if (part.thought === true) out.events.push(reasoningEvent(part.text, part))
      else texts.push(part.text)
    }
    if (isObject(part.functionCall)) {
      const fc = part.functionCall
      out.toolCalls.push({ id: str(fc.id), name: str(fc.name) ?? '?', args: fc.args, raw: part })
    }
    if (isObject(part.functionResponse)) {
      const fr = part.functionResponse
      out.responses.push({ name: str(fr.name) ?? '?', id: str(fr.id), value: fr.response ?? null })
      out.events.push({ kind: 'tool_result', label: str(fr.name) ?? 'functionResponse', raw: part })
    }
  }
  out.text = texts.join('')
  return out
}

/** The model is in the URL: `…/models/gemini-2.5-pro:streamGenerateContent`. */
export function geminiModelFromUrl(path: string): string | undefined {
  return /\/models\/([^/:]+)/.exec(path)?.[1]
}

function tools(body: JsonObject): ToolDefinition[] {
  return arr(body.tools).flatMap((t) =>
    isObject(t)
      ? arr(t.functionDeclarations ?? t.function_declarations).flatMap((d) =>
          isObject(d) ? [{ name: str(d.name) ?? '?', description: str(d.description), parameters: d.parameters ?? d.parametersJsonSchema }] : [],
        )
      : [],
  )
}

function usage(u: JsonValue | undefined): ModelCall['usage'] {
  if (!isObject(u)) return undefined
  return { input: num(u.promptTokenCount), output: num(u.candidatesTokenCount), total: num(u.totalTokenCount), cacheRead: num(u.cachedContentTokenCount) }
}

export function geminiRequest(body: JsonObject, ctx: MessageContext, path: string) {
  const messages: TraceMessage[] = []
  const results = new Map<string, { value: JsonValue; error: boolean }>()
  const system = body.systemInstruction ?? body.system_instruction
  if (system !== undefined) {
    const text = isObject(system) ? parseParts(system.parts).text : typeof system === 'string' ? system : ''
    messages.push(makeMessage(ctx, 'system', { role: 'system', content: system, text, raw: { systemInstruction: system } }))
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
    if (isObject(chunk.error)) errors.push(str(chunk.error.message) ?? 'error')
    model = str(chunk.modelVersion) ?? model
    if (chunk.usageMetadata !== undefined) u = chunk.usageMetadata
    const candidate = arr(chunk.candidates).find(isObject)
    if (!candidate) continue
    stopReason = str(candidate.finishReason) ?? stopReason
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

export function geminiReply(body: JsonValue | undefined, events: SseEvent[] | null, ctx: MessageContext): Partial<ModelCall> {
  if (events) return replyFromChunks(events.map(eventJson).filter(isObject) as JsonObject[], ctx)
  // Without `alt=sse` the stream is one JSON array of responses.
  if (Array.isArray(body)) return replyFromChunks(body.filter(isObject), ctx)
  if (isObject(body) && Array.isArray(body.candidates)) return replyFromChunks([body], ctx)
  if (isObject(body) && isObject(body.error)) return { replyNote: str(body.error.message) ?? 'error' }
  return {}
}
