/**
 * OpenAI Chat Completions (`POST …/chat/completions`), also spoken by
 * OpenRouter, z.ai, Fireworks, opencode and most compatible gateways.
 * Streams `chat.completion.chunk` objects with `choices[].delta`.
 */

import type { JsonObject, JsonValue, ToolCall, TraceEvent, TraceMessage } from '@/types/trace'
import { eventJson, type SseEvent } from '../sse'
import {
  arr,
  chain,
  errorNote,
  isObject,
  makeMessage,
  normaliseRole,
  num,
  parseArgs,
  reasoningEvent,
  str,
  type MessageContext,
  type ModelCall,
  type ToolDefinition,
} from './message'

function contentText(content: JsonValue | undefined): string {
  if (typeof content === 'string') return content
  return arr(content)
    .map((p) => (isObject(p) && (p.type === 'text' || p.type === 'input_text') ? (str(p.text) ?? '') : ''))
    .filter((t) => t !== '')
    .join('\n')
}

function toolCalls(value: JsonValue | undefined): ToolCall[] {
  return arr(value).flatMap((c) => {
    if (!isObject(c)) return []
    const fn = isObject(c.function) ? c.function : {}
    const args = fn.arguments
    return [
      { id: str(c.id), name: str(fn.name) ?? '?', args: typeof args === 'string' ? parseArgs(args) : args, raw: c },
    ]
  })
}

function tools(body: JsonObject): ToolDefinition[] {
  return arr(body.tools).flatMap((t) => {
    if (!isObject(t)) return []
    const fn = isObject(t.function) ? t.function : t
    return [{ name: str(fn.name) ?? '?', description: str(fn.description), parameters: fn.parameters }]
  })
}

function chatUsage(u: JsonValue | undefined): ModelCall['usage'] {
  if (!isObject(u)) return undefined
  const details = isObject(u.prompt_tokens_details) ? u.prompt_tokens_details : {}
  // Some gateways report the prompt only as cache hit + miss counts.
  const hit = num(u.prompt_cache_hit_tokens)
  const miss = num(u.prompt_cache_miss_tokens)
  return {
    input: num(u.prompt_tokens) ?? (hit !== undefined || miss !== undefined ? (hit ?? 0) + (miss ?? 0) : undefined),
    output: num(u.completion_tokens),
    total: num(u.total_tokens),
    cacheRead: num(details.cached_tokens) ?? hit,
    cacheWrite: num(details.cache_write_tokens),
  }
}

export function chatRequest(body: JsonObject, ctx: MessageContext) {
  const messages: TraceMessage[] = []
  const results = new Map<string, { value: JsonValue; error: boolean }>()
  arr(body.messages).forEach((m, i) => {
    if (!isObject(m)) return
    const role = normaliseRole(str(m.role))
    if (role === 'tool' && str(m.tool_call_id))
      results.set(str(m.tool_call_id)!, { value: m.content ?? null, error: false })
    const events: TraceEvent[] = []
    const reasoning = str(m.reasoning_content) ?? str(m.reasoning)
    if (reasoning) events.push(reasoningEvent(reasoning, m))
    messages.push(
      makeMessage(ctx, `m${i}`, {
        role,
        content: m.content ?? null,
        text: contentText(m.content),
        toolCalls: toolCalls(m.tool_calls),
        events,
        raw: m,
      }),
    )
  })
  return { model: str(body.model), messages: chain(messages), tools: tools(body), results }
}

interface ToolAccumulator {
  id?: string
  name: string
  args: string
}

function replyFromStream(events: SseEvent[], ctx: MessageContext): Partial<ModelCall> {
  let text = ''
  let reasoning = ''
  let model: string | undefined
  let stopReason: string | undefined
  let u: JsonValue | undefined
  const calls: ToolAccumulator[] = []
  const errors: string[] = []
  for (const event of events) {
    const data = eventJson(event)
    if (!isObject(data)) continue
    if (isObject(data.error)) errors.push(str(data.error.message) ?? 'stream error')
    model = str(data.model) ?? model
    if (isObject(data.usage)) u = data.usage
    for (const choice of arr(data.choices)) {
      if (!isObject(choice)) continue
      stopReason = str(choice.finish_reason) ?? stopReason
      const delta = isObject(choice.delta) ? choice.delta : {}
      text += str(delta.content) ?? ''
      reasoning += str(delta.reasoning_content) ?? str(delta.reasoning) ?? ''
      for (const tc of arr(delta.tool_calls)) {
        if (!isObject(tc)) continue
        const index = num(tc.index) ?? calls.length
        const acc = (calls[index] ??= { name: '', args: '' })
        acc.id = str(tc.id) ?? acc.id
        const fn = isObject(tc.function) ? tc.function : {}
        acc.name += str(fn.name) ?? ''
        acc.args += str(fn.arguments) ?? ''
      }
    }
  }
  const toolCallList: ToolCall[] = calls.filter(Boolean).map((c) => ({
    id: c.id,
    name: c.name || '?',
    args: parseArgs(c.args),
    status: 'pending',
    raw: { id: c.id ?? null, name: c.name, arguments: c.args },
  }))
  const tokens = chatUsage(u)
  const reply = makeMessage(ctx, 'reply', {
    role: 'assistant',
    content: text,
    text,
    toolCalls: toolCallList,
    events: reasoning ? [reasoningEvent(reasoning, { reasoning })] : [],
    errors,
    model,
    tokens,
    status: stopReason,
    raw: { content: text, finish_reason: stopReason ?? null, usage: u ?? null },
  })
  return { reply, usage: tokens, stopReason }
}

function replyFromJson(body: JsonObject, ctx: MessageContext): Partial<ModelCall> {
  const choice = arr(body.choices).find(isObject)
  const message = choice && isObject(choice.message) ? choice.message : {}
  const tokens = chatUsage(body.usage)
  const stopReason = choice ? str(choice.finish_reason) : undefined
  const reasoning = str(message.reasoning_content) ?? str(message.reasoning)
  const reply = makeMessage(ctx, 'reply', {
    role: 'assistant',
    content: message.content ?? null,
    text: contentText(message.content),
    toolCalls: toolCalls(message.tool_calls).map((c) => ({ ...c, status: 'pending' as const })),
    events: reasoning ? [reasoningEvent(reasoning, message)] : [],
    model: str(body.model),
    tokens,
    status: stopReason,
    raw: body,
  })
  return { reply, usage: tokens, stopReason }
}

export function chatReply(
  body: JsonValue | undefined,
  events: SseEvent[] | null,
  ctx: MessageContext,
): Partial<ModelCall> {
  if (events) return replyFromStream(events, ctx)
  if (isObject(body) && Array.isArray(body.choices)) return replyFromJson(body, ctx)
  const note = errorNote(body)
  return note ? { replyNote: note } : {}
}
