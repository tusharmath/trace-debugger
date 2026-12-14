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

/** One line of an event: its text and the ending that closed it (may be empty at the end). */
export interface SseLine {
  text: string
  ending: string
}

/**
 * Split text into lines the way `core-reqwest-tls`'s `sse_events` does:
 * each CRLF, LF or CR ends a line on its own.
 */
export function sseLines(text: string): SseLine[] {
  const out: SseLine[] = []
  let start = 0
  let i = 0
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c !== 10 && c !== 13) {
      i++
      continue
    }
    const crlf = c === 13 && text.charCodeAt(i + 1) === 10
    const next = crlf ? i + 2 : i + 1
    out.push({ text: text.slice(start, i), ending: text.slice(i, next) })
    start = next
    i = next
  }
  if (start < text.length) out.push({ text: text.slice(start), ending: '' })
  return out
}

/**
 * Split a stream into raw event texts: an empty line closes an event, and
 * a last event without its blank line (a stream cut short) is kept. The
 * same framing as the recorder's `sse_events`.
 */
export function sseFrames(text: string): string[] {
  const frames: string[] = []
  let current = ''
  for (const line of sseLines(text)) {
    current += line.text + line.ending
    if (line.text === '' && line.ending !== '') {
      frames.push(current)
      current = ''
    }
  }
  if (current !== '') frames.push(current)
  return frames
}

/** A line's field name and value, per the SSE spec; `null` for a comment or empty line. */
export function sseField(line: string): { field: string; value: string } | null {
  if (line === '' || line.startsWith(':')) return null
  const colon = line.indexOf(':')
  if (colon === -1) return { field: line, value: '' }
  let value = line.slice(colon + 1)
  if (value.startsWith(' ')) value = value.slice(1)
  return { field: line.slice(0, colon), value }
}

/** Parse the fields of one event's text. */
export function parseEventText(raw: string): Pick<SseEvent, 'event' | 'data' | 'id'> {
  let event = 'message'
  const data: string[] = []
  let id: string | undefined
  for (const { text } of sseLines(raw)) {
    const f = sseField(text)
    if (!f) continue
    if (f.field === 'event') event = f.value
    else if (f.field === 'data') data.push(f.value)
    else if (f.field === 'id') id = f.value
  }
  return { event, data: data.join('\n'), id }
}

/** True for an event that carries nothing: blank lines or comments only. */
function isEmpty(fields: Pick<SseEvent, 'event' | 'data' | 'id'>, raw: string): boolean {
  if (fields.data !== '' || fields.id !== undefined || fields.event !== 'message') return false
  return sseLines(raw).every(({ text }) => sseField(text) === null)
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** The events of a recorded stream; `ranges` are the recorder's `events`. */
export function sseEvents(body: string, ranges?: SseEventRange[]): SseEvent[] {
  const out: SseEvent[] = []
  if (!ranges || ranges.length === 0) {
    // No recorded ranges (a compressed stream): split the text ourselves.
    for (const raw of sseFrames(body)) {
      const fields = parseEventText(raw)
      if (!isEmpty(fields, raw)) out.push({ offsetMs: null, byteStart: 0, byteEnd: 0, raw, ...fields })
    }
    return out
  }
  const bytes = encoder.encode(body)
  for (const [offsetMs, start, end] of ranges) {
    const raw = decoder.decode(bytes.subarray(start, Math.min(end, bytes.length)))
    const fields = parseEventText(raw)
    if (!isEmpty(fields, raw)) out.push({ offsetMs, byteStart: start, byteEnd: end, raw, ...fields })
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
