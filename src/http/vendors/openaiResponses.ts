/**
 * OpenAI Responses (`POST …/responses`, also Codex's `…/codex/responses`):
 * request `{model, instructions, input: [items], tools}`; the stream sends
 * typed events (`response.output_text.delta`, `response.output_item.done`,
 * `response.completed`, …).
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

function partsText(content: JsonValue | undefined): string {
  if (typeof content === 'string') return content
  return arr(content)
    .map((p) =>
      isObject(p) && (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text')
        ? (str(p.text) ?? '')
        : isObject(p) && p.type === 'refusal'
          ? (str(p.refusal) ?? '')
          : '',
    )
    .filter((t) => t !== '')
    .join('\n')
}

function reasoningText(item: JsonObject): string {
  const summary = arr(item.summary)
    .map((s) => (isObject(s) ? (str(s.text) ?? '') : ''))
    .join('\n')
  return summary || partsText(item.content) || (item.encrypted_content ? '[encrypted reasoning]' : '')
}

function call(item: JsonObject): ToolCall {
  const args = item.arguments ?? item.input
  return {
    id: str(item.call_id) ?? str(item.id),
    name: str(item.name) ?? str(item.type) ?? '?',
    args: typeof args === 'string' ? parseArgs(args) : args,
    raw: item,
  }
}

/** Output items that are tool calls; only these carry a meaningful `name`. */
export const CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'local_shell_call',
  'web_search_call',
  'mcp_call',
])
const OUTPUT_TYPES = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'])

function tools(body: JsonObject): ToolDefinition[] {
  return arr(body.tools).flatMap((t) =>
    isObject(t)
      ? [
          {
            name: str(t.name) ?? str(t.type) ?? '?',
            description: str(t.description),
            parameters: t.parameters ?? t.format,
          },
        ]
      : [],
  )
}

function responsesUsage(u: JsonValue | undefined): ModelCall['usage'] {
  if (!isObject(u)) return undefined
  const details = isObject(u.input_tokens_details) ? u.input_tokens_details : {}
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    total: num(u.total_tokens),
    cacheRead: num(details.cached_tokens),
    cacheWrite: num(details.cache_write_tokens),
  }
}

/** Items to messages: a message item is one message; calls, outputs and reasoning join their neighbours. */
function itemsToMessages(
  items: JsonValue[],
  ctx: MessageContext,
  prefix: string,
  results: Map<string, { value: JsonValue; error: boolean }>,
) {
  const messages: TraceMessage[] = []
  let pendingAssistant: { toolCalls: ToolCall[]; events: TraceEvent[]; raws: JsonValue[] } | null = null
  const flush = (key: string) => {
    if (!pendingAssistant) return
    messages.push(
      makeMessage(ctx, key, {
        role: 'assistant',
        content: pendingAssistant.raws,
        text: '',
        toolCalls: pendingAssistant.toolCalls,
        events: pendingAssistant.events,
        raw: { items: pendingAssistant.raws },
      }),
    )
    pendingAssistant = null
  }
  items.forEach((item, i) => {
    if (typeof item === 'string') {
      flush(`${prefix}${i}a`)
      messages.push(
        makeMessage(ctx, `${prefix}${i}`, { role: 'user', content: item, text: item, raw: { input: item } }),
      )
      return
    }
    if (!isObject(item)) return
    const type = str(item.type) ?? (item.role ? 'message' : '')
    if (type === 'message') {
      const role = normaliseRole(str(item.role))
      if (role === 'assistant' && pendingAssistant) {
        // Reasoning or calls right before the assistant's text belong to it.
        const p: { toolCalls: ToolCall[]; events: TraceEvent[] } = pendingAssistant
        pendingAssistant = null
        messages.push(
          makeMessage(ctx, `${prefix}${i}`, {
            role,
            content: item.content,
            text: partsText(item.content),
            toolCalls: p.toolCalls,
            events: p.events,
            raw: item,
          }),
        )
        return
      }
      flush(`${prefix}${i}a`)
      messages.push(
        makeMessage(ctx, `${prefix}${i}`, { role, content: item.content, text: partsText(item.content), raw: item }),
      )
    } else if (CALL_TYPES.has(type) || type === 'reasoning') {
      pendingAssistant ??= { toolCalls: [], events: [], raws: [] }
      pendingAssistant.raws.push(item)
      if (type === 'reasoning') pendingAssistant.events.push(reasoningEvent(reasoningText(item), item))
      else pendingAssistant.toolCalls.push(call(item))
    } else if (OUTPUT_TYPES.has(type)) {
      flush(`${prefix}${i}a`)
      const id = str(item.call_id)
      if (id) results.set(id, { value: item.output ?? null, error: false })
      const output = item.output
      messages.push(
        makeMessage(ctx, `${prefix}${i}`, {
          role: 'tool',
          content: output ?? null,
          text: typeof output === 'string' ? output : partsText(output),
          events: [{ kind: 'tool_result', label: id ?? 'output', raw: item }],
          raw: item,
        }),
      )
    } else {
      flush(`${prefix}${i}a`)
      messages.push(makeMessage(ctx, `${prefix}${i}`, { role: 'unknown', content: item, text: '', raw: item }))
    }
  })
  flush(`${prefix}end`)
  return messages
}

export function responsesRequest(body: JsonObject, ctx: MessageContext) {
  const results = new Map<string, { value: JsonValue; error: boolean }>()
  const messages: TraceMessage[] = []
  const instructions = str(body.instructions)
  if (instructions)
    messages.push(
      makeMessage(ctx, 'system', { role: 'system', content: instructions, text: instructions, raw: { instructions } }),
    )
  const input = typeof body.input === 'string' ? [body.input] : arr(body.input)
  messages.push(...itemsToMessages(input, ctx, 'm', results))
  return { model: str(body.model), messages: chain(messages), tools: tools(body), results }
}

/** Build the reply from a final `response` object. */
function replyFromResponse(response: JsonObject, ctx: MessageContext, errors: string[] = []): Partial<ModelCall> {
  const output = arr(response.output)
  const text = output
    .filter((o) => isObject(o) && o.type === 'message')
    .map((o) => partsText((o as JsonObject).content))
    .join('\n')
  const toolCalls = output
    .filter((o): o is JsonObject => isObject(o) && CALL_TYPES.has(str(o.type) ?? ''))
    .map((o) => ({ ...call(o), status: 'pending' as const }))
  const events = output
    .filter((o): o is JsonObject => isObject(o) && o.type === 'reasoning')
    .map((o) => reasoningEvent(reasoningText(o), o))
  const tokens = responsesUsage(response.usage)
  const incomplete = isObject(response.incomplete_details) ? str(response.incomplete_details.reason) : undefined
  const stopReason = incomplete ?? (toolCalls.length > 0 ? 'tool_calls' : str(response.status))
  if (isObject(response.error)) errors.push(str(response.error.message) ?? 'error')
  const reply = makeMessage(ctx, 'reply', {
    role: 'assistant',
    content: output,
    text,
    toolCalls,
    events,
    errors,
    model: str(response.model),
    tokens,
    status: stopReason,
    raw: response,
  })
  return { reply, usage: tokens, stopReason }
}

/**
 * The reply from a stream. Items are tracked by `output_index`: an item
 * starts with `output_item.added`, grows with its deltas (text, function
 * arguments, custom tool input, reasoning summary) and is replaced by
 * `output_item.done`. A final `response` (completed, incomplete, failed)
 * wins when it has output; otherwise the accumulated items are the reply,
 * so text that arrived is never thrown away.
 */
function replyFromStream(events: SseEvent[], ctx: MessageContext): Partial<ModelCall> {
  let final: JsonObject | null = null
  const items: JsonObject[] = []
  let model: string | undefined
  const errors: string[] = []

  const itemAt = (index: number | undefined): JsonObject => {
    const i = index ?? Math.max(0, items.length - 1)
    return (items[i] ??= { type: 'message', role: 'assistant', content: [] })
  }
  /** The `content_index`-th part of a message item, created on first use. */
  const partAt = (item: JsonObject, index: number | undefined, type: string): JsonObject => {
    const content = Array.isArray(item.content) ? item.content : (item.content = [])
    const i = index ?? Math.max(0, content.length - 1)
    const part = content[i]
    if (isObject(part)) return part
    const created: JsonObject = { type, text: '' }
    content[i] = created
    return created
  }
  const append = (target: JsonObject, key: string, delta: string | undefined) => {
    if (delta) target[key] = (str(target[key]) ?? '') + delta
  }

  for (const event of events) {
    const data = eventJson(event)
    if (!isObject(data)) continue
    const type = str(data.type) ?? event.event
    const outputIndex = num(data.output_index)
    if (isObject(data.response)) model = str(data.response.model) ?? model
    switch (type) {
      case 'response.output_item.added':
        if (isObject(data.item)) items[outputIndex ?? items.length] = { ...data.item }
        break
      case 'response.output_item.done':
        if (isObject(data.item)) items[outputIndex ?? items.length] = data.item
        break
      case 'response.content_part.added':
        if (isObject(data.part)) {
          const item = itemAt(outputIndex)
          const content = Array.isArray(item.content) ? item.content : (item.content = [])
          content[num(data.content_index) ?? content.length] = { ...data.part }
        }
        break
      case 'response.output_text.delta':
        append(partAt(itemAt(outputIndex), num(data.content_index), 'output_text'), 'text', str(data.delta))
        break
      case 'response.refusal.delta':
        append(partAt(itemAt(outputIndex), num(data.content_index), 'refusal'), 'refusal', str(data.delta))
        break
      case 'response.function_call_arguments.delta':
        append(itemAt(outputIndex), 'arguments', str(data.delta))
        break
      case 'response.custom_tool_call_input.delta':
        append(itemAt(outputIndex), 'input', str(data.delta))
        break
      case 'response.reasoning_summary_text.delta': {
        const item = itemAt(outputIndex)
        const summary = Array.isArray(item.summary) ? item.summary : (item.summary = [])
        const i = num(data.summary_index) ?? Math.max(0, summary.length - 1)
        const part = isObject(summary[i])
          ? (summary[i] as JsonObject)
          : (summary[i] = { type: 'summary_text', text: '' })
        append(part, 'text', str(data.delta))
        break
      }
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed':
        if (isObject(data.response)) final = data.response
        break
      case 'error':
        errors.push(str(data.message) ?? (isObject(data.error) ? (str(data.error.message) ?? 'error') : 'error'))
        break
    }
  }
  const accumulated = items.filter(Boolean) as JsonValue[]
  if (final) {
    // Some servers send an empty `output` on completion; use the items seen.
    const response = arr(final.output).length > 0 ? final : { ...final, output: accumulated }
    return replyFromResponse(response, ctx, errors)
  }
  // Cut short: the reply is what arrived.
  const built = replyFromResponse({ model: model ?? null, output: accumulated }, ctx, errors)
  return { ...built, stopReason: undefined }
}

export function responsesReply(
  body: JsonValue | undefined,
  events: SseEvent[] | null,
  ctx: MessageContext,
): Partial<ModelCall> {
  if (events) return replyFromStream(events, ctx)
  if (isObject(body) && Array.isArray(body.output)) return replyFromResponse(body, ctx)
  const note = errorNote(body)
  return note ? { replyNote: note } : {}
}
