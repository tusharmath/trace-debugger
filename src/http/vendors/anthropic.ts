/**
 * Anthropic Messages (`POST /v1/messages`): request `{model, system,
 * messages, tools}`; reply as JSON or as an SSE stream of
 * `message_start`, `content_block_start/delta/stop`, `message_delta`,
 * `message_stop`.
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
  parseArgs,
  reasoningEvent,
  str,
  type MessageContext,
  type ModelCall,
  type ToolDefinition,
} from './message'

/** Text of an Anthropic content value: a string or an array of blocks. */
function contentText(content: JsonValue | undefined): string {
  if (typeof content === 'string') return content
  return arr(content)
    .map((b) => (isObject(b) && b.type === 'text' ? (str(b.text) ?? '') : ''))
    .filter((t) => t !== '')
    .join('\n')
}

/** Blocks whose `input` streams as `input_json_delta` fragments. */
const TOOL_BLOCKS = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use'])

interface Parsed {
  text: string
  toolCalls: ToolCall[]
  events: TraceEvent[]
  results: Map<string, { value: JsonValue; error: boolean }>
  /** Only tool_result blocks, no text: shown as a tool message. */
  toolOnly: boolean
}

function parseBlocks(content: JsonValue | undefined): Parsed {
  const out: Parsed = { text: contentText(content), toolCalls: [], events: [], results: new Map(), toolOnly: false }
  const blocks = arr(content)
  let resultCount = 0
  for (const block of blocks) {
    if (!isObject(block)) continue
    switch (block.type) {
      case 'tool_use':
      case 'server_tool_use':
      case 'mcp_tool_use':
        out.toolCalls.push({ id: str(block.id), name: str(block.name) ?? '?', args: block.input, raw: block })
        break
      case 'tool_result': {
        resultCount++
        const id = str(block.tool_use_id)
        if (id) out.results.set(id, { value: block.content ?? null, error: block.is_error === true })
        out.events.push({
          kind: 'tool_result',
          label: id ?? 'tool_result',
          detail: contentText(block.content),
          raw: block,
        })
        break
      }
      case 'thinking':
        out.events.push(reasoningEvent(str(block.thinking) ?? '', block))
        break
      case 'redacted_thinking':
        out.events.push(reasoningEvent('[redacted thinking]', block))
        break
    }
  }
  out.toolOnly = resultCount > 0 && resultCount === blocks.length
  return out
}

function tools(body: JsonObject): ToolDefinition[] {
  return arr(body.tools).flatMap((t) =>
    isObject(t)
      ? [{ name: str(t.name) ?? str(t.type) ?? '?', description: str(t.description), parameters: t.input_schema }]
      : [],
  )
}

function usage(u: JsonValue | undefined): ModelCall['usage'] {
  if (!isObject(u)) return undefined
  const input = num(u.input_tokens)
  const output = num(u.output_tokens)
  const cacheRead = num(u.cache_read_input_tokens)
  const cacheWrite = num(u.cache_creation_input_tokens)
  const parts = [input, output, cacheRead, cacheWrite].filter((n): n is number => n !== undefined)
  // `input_tokens` excludes cached tokens, so the total adds them back.
  return {
    input,
    output,
    total: parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : undefined,
    cacheRead,
    cacheWrite,
  }
}

export function anthropicRequest(
  body: JsonObject,
  ctx: MessageContext,
): Pick<ModelCall, 'model' | 'messages' | 'tools'> & {
  results: Map<string, { value: JsonValue; error: boolean }>
} {
  const messages: TraceMessage[] = []
  const results = new Map<string, { value: JsonValue; error: boolean }>()
  if (body.system !== undefined) {
    messages.push(
      makeMessage(ctx, 'system', {
        role: 'system',
        content: body.system,
        text: contentText(body.system),
        raw: { system: body.system },
      }),
    )
  }
  arr(body.messages).forEach((m, i) => {
    if (!isObject(m)) return
    const parsed = parseBlocks(m.content)
    parsed.results.forEach((v, k) => results.set(k, v))
    const role = parsed.toolOnly ? 'tool' : m.role === 'assistant' ? 'assistant' : 'user'
    messages.push(
      makeMessage(ctx, `m${i}`, {
        role,
        content: m.content,
        text:
          parsed.text ||
          parsed.events
            .filter((e) => e.kind === 'tool_result')
            .map((e) => e.detail)
            .join('\n'),
        toolCalls: parsed.toolCalls,
        events: parsed.events,
        raw: m,
      }),
    )
  })
  return { model: str(body.model), messages: chain(messages), tools: tools(body), results }
}

/** The reply from a non-streamed JSON body. */
function replyFromJson(body: JsonObject, ctx: MessageContext): Partial<ModelCall> {
  const parsed = parseBlocks(body.content)
  const u = usage(body.usage)
  const stopReason = str(body.stop_reason)
  const reply = makeMessage(ctx, 'reply', {
    role: 'assistant',
    content: body.content,
    text: parsed.text,
    toolCalls: parsed.toolCalls.map((c) => ({ ...c, status: 'pending' as const })),
    events: parsed.events,
    model: str(body.model),
    tokens: u,
    status: stopReason,
    raw: body,
  })
  return { reply, usage: u, stopReason }
}

/** The reply reassembled from a stream. */
function replyFromStream(events: SseEvent[], ctx: MessageContext): Partial<ModelCall> {
  const blocks: JsonObject[] = []
  const partialJson: string[] = []
  let model: string | undefined
  let stopReason: string | undefined
  let u: JsonObject = {}
  const errors: string[] = []
  /** Apply the accumulated `input_json_delta` fragments of block `index`, once. */
  const finishInput = (index: number) => {
    const block = blocks[index]
    const json = partialJson[index]
    if (block && TOOL_BLOCKS.has(str(block.type) ?? '') && json) block.input = parseArgs(json)
    partialJson[index] = ''
  }
  for (const event of events) {
    const data = eventJson(event)
    if (!isObject(data)) continue
    switch (data.type) {
      case 'message_start':
        if (isObject(data.message)) {
          model = str(data.message.model)
          if (isObject(data.message.usage)) u = { ...u, ...data.message.usage }
        }
        break
      case 'content_block_start': {
        const index = num(data.index) ?? blocks.length
        blocks[index] = isObject(data.content_block) ? { ...data.content_block } : {}
        partialJson[index] = ''
        break
      }
      case 'content_block_delta': {
        const index = num(data.index) ?? blocks.length - 1
        const block = (blocks[index] ??= {})
        const delta = isObject(data.delta) ? data.delta : {}
        if (delta.type === 'text_delta') block.text = (str(block.text) ?? '') + (str(delta.text) ?? '')
        else if (delta.type === 'thinking_delta')
          block.thinking = (str(block.thinking) ?? '') + (str(delta.thinking) ?? '')
        else if (delta.type === 'signature_delta')
          block.signature = (str(block.signature) ?? '') + (str(delta.signature) ?? '')
        else if (delta.type === 'input_json_delta')
          partialJson[index] = (partialJson[index] ?? '') + (str(delta.partial_json) ?? '')
        break
      }
      case 'content_block_stop': {
        const index = num(data.index) ?? blocks.length - 1
        finishInput(index)
        break
      }
      case 'message_delta':
        if (isObject(data.delta)) stopReason = str(data.delta.stop_reason) ?? stopReason
        if (isObject(data.usage)) u = { ...u, ...data.usage }
        break
      case 'error':
        errors.push(
          isObject(data.error)
            ? `${str(data.error.type) ?? 'error'}: ${str(data.error.message) ?? ''}`
            : 'stream error',
        )
        break
    }
  }
  // Tool calls whose stream was cut before content_block_stop: content_block_start
  // already set `input: {}`, so the fragments that did arrive must win.
  blocks.forEach((_, i) => finishInput(i))
  const content = blocks.filter(Boolean) as JsonValue[]
  const parsed = parseBlocks(content)
  const tokens = usage(u)
  const reply = makeMessage(ctx, 'reply', {
    role: 'assistant',
    content,
    text: parsed.text,
    toolCalls: parsed.toolCalls.map((c) => ({ ...c, status: 'pending' as const })),
    events: parsed.events,
    errors,
    model,
    tokens,
    status: stopReason,
    raw: { content, stop_reason: stopReason ?? null, usage: u },
  })
  return { reply, usage: tokens, stopReason }
}

export function anthropicReply(
  body: JsonValue | undefined,
  events: SseEvent[] | null,
  ctx: MessageContext,
): Partial<ModelCall> {
  if (events) return replyFromStream(events, ctx)
  if (isObject(body) && body.type === 'message') return replyFromJson(body, ctx)
  const note = errorNote(body)
  return note ? { replyNote: note } : {}
}
