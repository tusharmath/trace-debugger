/**
 * Server-sent events from a recorded `text/event-stream` body.
 *
 * The recorder stores the body as text plus `events`: `[offset_ms,
 * byte_start, byte_end]` per event, where the offsets are UTF-8 BYTES into
 * the body. JavaScript strings index UTF-16 code units, so slicing the
 * string with those numbers goes wrong after the first non-ASCII
 * character. Events are sliced from the encoded bytes instead.
 */

import type { SseEventRange } from './format'

export interface SseEvent {
  /** Milliseconds from the request start until the event's last byte arrived. */
  offsetMs: number | null
  byteStart: number
  byteEnd: number
  /** The event's raw text, line endings included. */
  raw: string
  /** `event:` field; `message` when absent. */
  event: string
  /** `data:` lines joined with `\n`. */
  data: string
  id?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Split on CRLF, LF or CR, as the SSE spec and the recorder do. */
function lines(text: string): string[] {
  return text.split(/\r\n|\n|\r/)
}

/** Parse the fields of one event's text. */
export function parseEventText(raw: string): Pick<SseEvent, 'event' | 'data' | 'id'> {
  let event = 'message'
  const data: string[] = []
  let id: string | undefined
  for (const line of lines(raw)) {
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
    else if (field === 'id') id = value
  }
  return { event, data: data.join('\n'), id }
}

/**
 * Split `body` into events at blank lines, without byte offsets. Used when
 * the recorder kept no `events` (a compressed stream).
 */
function splitBody(body: string): SseEvent[] {
  const out: SseEvent[] = []
  const parts = body.split(/(?:\r\n|\n|\r){2}/)
  for (const part of parts) {
    if (part.trim() === '') continue
    out.push({ offsetMs: null, byteStart: 0, byteEnd: 0, raw: part, ...parseEventText(part) })
  }
  return out
}

/** The events of a recorded stream; `ranges` are the recorder's `events`. */
export function sseEvents(body: string, ranges?: SseEventRange[]): SseEvent[] {
  if (!ranges || ranges.length === 0) return splitBody(body)
  const bytes = encoder.encode(body)
  const out: SseEvent[] = []
  for (const [offsetMs, start, end] of ranges) {
    const raw = decoder.decode(bytes.subarray(start, Math.min(end, bytes.length)))
    const fields = parseEventText(raw)
    // A bare blank line or comment-only block carries nothing to show.
    if (fields.data === '' && fields.event === 'message' && fields.id === undefined) continue
    out.push({ offsetMs, byteStart: start, byteEnd: end, raw, ...fields })
  }
  return out
}

/** `data` parsed as JSON, or `null` (e.g. OpenAI's `[DONE]`). */
export function eventJson(event: SseEvent): unknown {
  if (event.data === '' || event.data === '[DONE]') return null
  try {
    return JSON.parse(event.data)
  } catch {
    return null
  }
}
