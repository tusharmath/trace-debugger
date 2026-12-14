/**
 * "Export redacted": a copy of the trace with message content replaced.
 *
 * Every string in a body, and in blob values, becomes a placeholder of the
 * same UTF-8 length (`x` per byte, line breaks kept) unless it sits under a
 * structural key such as `type`, `role`, `model` or a tool `name`. That
 * covers message text, system prompts, tool inputs and tool outputs in
 * every vendor format, and the bodies of non-model calls. Kept: the line
 * layout, blob hashes and references, method, URL, headers (credentials
 * were already removed by the recorder), status, timings, outcomes and
 * `body_meta`. SSE bodies are redacted event by event and their byte
 * ranges recomputed, so event timings still line up.
 *
 * Blob hashes no longer match the redacted values; they are only keys.
 */

import type { JsonObject, JsonValue } from '@/types/trace'
import type { SourceLine, SseEventRange, TraceFile } from './format'
import { blobReference } from './blob'

/** Keys whose string value is structure, not content. */
const KEEP_KEYS = new Set([
  'type',
  'role',
  'model',
  'modelVersion',
  'id',
  'call_id',
  'tool_call_id',
  'tool_use_id',
  'name',
  'object',
  'status',
  'stop_reason',
  'finish_reason',
  'finishReason',
  'stop_sequence',
  'media_type',
  'mime_type',
  'mimeType',
  'event',
  'service_tier',
  'tool_choice',
  'reasoning_effort',
  'effort',
  'format',
  'responseId',
  'system_fingerprint',
  'anthropic_version',
])

const encoder = new TextEncoder()

/** A placeholder with the same UTF-8 byte length; line breaks are kept. */
export function placeholder(text: string): string {
  let out = ''
  for (const ch of text) {
    if (ch === '\n' || ch === '\r') out += ch
    else out += 'x'.repeat(encoder.encode(ch).length)
  }
  return out
}

/** A JSON value with every content string replaced. */
export function redactJson(value: JsonValue, key?: string): JsonValue {
  if (typeof value === 'string') return key !== undefined && KEEP_KEYS.has(key) ? value : placeholder(value)
  if (Array.isArray(value)) return value.map((item) => redactJson(item))
  if (value === null || typeof value !== 'object') return value
  // A blob reference stays exactly as it is, so references still resolve.
  if (blobReference(value) !== null) return value
  const out: JsonObject = {}
  for (const [k, v] of Object.entries(value)) out[k] = redactJson(v, k)
  return out
}

function redactData(data: string): string {
  if (data === '' || data === '[DONE]') return data
  try {
    return JSON.stringify(redactJson(JSON.parse(data) as JsonValue))
  } catch {
    return placeholder(data)
  }
}

/** One SSE event's text with its `data` redacted; other fields kept. */
function redactEventText(raw: string): string {
  const parts = raw.split(/(\r\n|\n|\r)/)
  const dataLines: number[] = []
  for (let i = 0; i < parts.length; i += 2) if (/^data:?/.test(parts[i])) dataLines.push(i)
  if (dataLines.length === 0) return raw
  const data = dataLines.map((i) => parts[i].replace(/^data: ?/, '')).join('\n')
  const redacted = redactData(data)
  // Multi-line data is folded into the first data line, as it is one value.
  parts[dataLines[0]] = `data: ${redacted}`
  for (const i of dataLines.slice(1).reverse()) parts.splice(i, 2)
  return parts.join('')
}

const decoder = new TextDecoder()

/** An SSE body and its event ranges, redacted. */
export function redactSse(body: string, events: SseEventRange[] | undefined): { body: string; events?: SseEventRange[] } {
  if (!events || events.length === 0) {
    return { body: body.split(/(?<=\r\n\r\n|\n\n|\r\r)/).map(redactEventText).join('') }
  }
  const bytes = encoder.encode(body)
  let out = ''
  let offset = 0
  let last = 0
  const ranges: SseEventRange[] = []
  for (const [ms, start, end] of events) {
    if (start > last) {
      // Bytes between ranges (not expected) are kept as they are.
      const gap = decoder.decode(bytes.subarray(last, start))
      out += gap
      offset += encoder.encode(gap).length
    }
    const text = redactEventText(decoder.decode(bytes.subarray(start, end)))
    const length = encoder.encode(text).length
    ranges.push([ms, offset, offset + length])
    out += text
    offset += length
    last = end
  }
  if (last < bytes.length) out += decoder.decode(bytes.subarray(last))
  return { body: out, events: ranges }
}

function contentType(headers: JsonValue | undefined): string {
  if (!Array.isArray(headers)) return ''
  for (const pair of headers) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0].toLowerCase() === 'content-type') {
      return typeof pair[1] === 'string' ? pair[1].toLowerCase() : ''
    }
  }
  return ''
}

function redactPart(part: JsonValue | undefined): JsonValue | undefined {
  if (part === null || typeof part !== 'object' || Array.isArray(part)) return part
  const out: JsonObject = { ...part }
  const body = part.body
  if (body === undefined) return out
  if (typeof body !== 'string') {
    out.body = redactJson(body)
    return out
  }
  const type = contentType(part.headers)
  if (type.startsWith('text/event-stream')) {
    const events = Array.isArray(part.events) ? (part.events as SseEventRange[]) : undefined
    const redacted = redactSse(body, events)
    out.body = redacted.body
    if (redacted.events) out.events = redacted.events as unknown as JsonValue
  } else if (type.startsWith('application/x-ndjson')) {
    out.body = body
      .split('\n')
      .map((line) => (line.trim() === '' ? line : redactData(line)))
      .join('\n')
  } else {
    out.body = placeholder(body)
  }
  return out
}

function redactLine(value: JsonObject): JsonObject {
  switch (value.type) {
    case 'header':
      return { ...value, redacted: true }
    case 'blob':
      return { ...value, value: redactJson(value.value) }
    case 'exchange': {
      const out: JsonObject = { ...value }
      const request = redactPart(value.request)
      const response = redactPart(value.response)
      if (request !== undefined) out.request = request
      if (response !== undefined) out.response = response
      return out
    }
    default:
      return value
  }
}

/** The redacted trace as JSONL text, one line per source line. */
export function redactTrace(trace: Pick<TraceFile, 'source'>): string {
  return trace.source.map((line: SourceLine) => JSON.stringify(redactLine(line.value))).join('\n') + '\n'
}

/** `name.jsonl` → `name.redacted.jsonl`. */
export function redactedFileName(fileName: string): string {
  return fileName.replace(/(\.jsonl|\.ndjson|\.json|\.txt)?$/i, '.redacted$1')
}
