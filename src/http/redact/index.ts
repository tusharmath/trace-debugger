/**
 * "Export redacted": a copy of the trace that is safe to attach to a bug
 * report. Redaction is the default; only what diagnosis needs is kept.
 *
 * Bodies: each vendor's request, reply and stream events are walked with a
 * schema (`spec.ts`) that names the structural fields kept at each position
 * (roles, block types, models, tool names, ids, stop reasons, usage).
 * Every other string becomes `x`s of the same UTF-8 length; tool inputs,
 * tool results, schemas and metadata are opaque at any depth. Bodies of
 * non-model exchanges are opaque. Object keys and `$blob` references stay,
 * and each blob is redacted with the spec of the position it is used at.
 *
 * Elsewhere: only diagnostic headers keep their value; session ids become
 * stable pseudonyms (`session-1`) so grouping still works; query values,
 * non-model URL paths, the machine id and error messages are replaced.
 */

import type { JsonObject, JsonValue } from '@/types/trace'
import { blobReference } from '../blob'
import type { SourceLine, TraceFile } from '../format'
import { sseField, sseFrames, sseLines } from '../sse'
import { placeholder } from '../utf8'
import { detectVendor, type Vendor } from '../vendors'
import { VENDOR_SPECS, type Spec } from './spec'

export { placeholder }

export const REDACTED = '[redacted]'

/* ---------- headers, URLs, errors ---------- */

/** Headers whose value is kept: they explain an exchange without identifying anyone. */
const KEEP_HEADERS = new Set([
  'content-type',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'accept',
  'accept-encoding',
  'anthropic-version',
  'anthropic-beta',
  'retry-after',
  'retry-after-ms',
  'cache-control',
  'date',
  'server',
  'vary',
  'mcp-method',
  'mcp-protocol-version',
  'request-id',
  'x-request-id',
  'openai-processing-ms',
  'x-stainless-retry-count',
])

/** Headers carrying a session id: pseudonymised, so grouping survives. */
export const SESSION_HEADERS = new Set(['x-claude-code-session-id', 'x-opencode-session', 'session_id', 'session-id'])

function keepHeader(name: string): boolean {
  return KEEP_HEADERS.has(name) || name.includes('ratelimit')
}

/** Short identifier-like strings: kept at `keep`/`enum` positions; anything else is content. */
const IDENTIFIER = /^[\w.:/@+-]{1,128}$/

/** Stable pseudonyms for session ids, per export. */
export class Pseudonyms {
  private readonly map = new Map<string, string>()
  get(value: string): string {
    let name = this.map.get(value)
    if (!name) {
      name = `session-${this.map.size + 1}`
      this.map.set(value, name)
    }
    return name
  }
}

/** The session id inside Claude Code's `metadata.user_id` (JSON or the older `…_session_<uuid>`). */
export function userIdSession(userId: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(userId)
    if (parsed && typeof parsed === 'object' && typeof (parsed as JsonObject).session_id === 'string') {
      return (parsed as JsonObject).session_id as string
    }
  } catch {
    // Not JSON: the older underscore-joined form.
  }
  return /session_([0-9a-z-]{4,})/i.exec(userId)?.[1]
}

function redactHeaders(headers: JsonValue | undefined, sessions: Pseudonyms): JsonValue | undefined {
  if (!Array.isArray(headers)) return headers
  return headers.map((pair) => {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') return [REDACTED, REDACTED]
    const name = pair[0].toLowerCase()
    const value = typeof pair[1] === 'string' ? pair[1] : ''
    if (value === '[removed]') return [pair[0], value]
    if (SESSION_HEADERS.has(name)) return [pair[0], sessions.get(value)]
    return [pair[0], keepHeader(name) ? value : REDACTED]
  })
}

/** Scheme, host and (for model calls) path; query values and other path segments replaced. */
export function redactUrl(url: string, isModel: boolean): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return REDACTED
  }
  const segments = u.pathname.split('/')
  // ['', first, rest…]: keep the first segment of a non-model path, like `/repos` or `/mcp`.
  const path = isModel ? u.pathname : segments.map((s, i) => (i <= 1 || s === '' ? s : REDACTED)).join('/')
  const names = [...u.searchParams.keys()]
  const query = names.length > 0 ? `?${names.map((n) => `${encodeURIComponent(n)}=${REDACTED}`).join('&')}` : ''
  return `${u.protocol}//${u.host}${path}${query}`
}

/** An error's class (the text before the first `:`, if it looks like one), never its detail. */
export function redactError(error: string): string {
  const colon = error.indexOf(':')
  // `https://…` is a URL, not an error class.
  if (colon > 0 && colon <= 40 && error[colon + 1] !== '/') {
    const head = error.slice(0, colon)
    if (/^[\w .-]+$/.test(head)) return `${head}: ${REDACTED}`
  }
  return REDACTED
}

function redactHost(host: JsonValue | undefined): JsonValue | undefined {
  return typeof host === 'string' && host.startsWith('machine:') ? `machine:${REDACTED}` : host
}

/* ---------- JSON by spec ---------- */

function isObject(v: JsonValue | undefined): v is JsonObject {
  return v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v)
}

/** Records the spec each blob is used with; conflicting uses fall back to opaque. */
class BlobSpecs {
  readonly specs = new Map<string, Spec>()
  private readonly queue: string[] = []
  use(hash: string, spec: Spec) {
    const prev = this.specs.get(hash)
    const next = prev === undefined || prev === spec ? spec : 'opaque'
    if (prev !== next) {
      this.specs.set(hash, next)
      this.queue.push(hash)
    }
  }
  next(): string | undefined {
    return this.queue.shift()
  }
}

interface Walk {
  sessions: Pseudonyms
  /** Set while collecting blob specs; absent while writing. */
  blobs?: BlobSpecs
}

function redactString(value: string, spec: Spec, walk: Walk): string {
  switch (spec) {
    case 'keep':
    case 'enum':
      return IDENTIFIER.test(value) ? value : placeholder(value)
    case 'session':
      return walk.sessions.get(value)
    default:
      return placeholder(value)
  }
}

/** `value` redacted according to `spec`. Blob references are kept and their spec recorded. */
export function redactValue(value: JsonValue, spec: Spec, walk: Walk): JsonValue {
  const hash = blobReference(value)
  if (hash !== null) {
    walk.blobs?.use(hash, spec)
    return value
  }
  if (typeof value === 'string') return redactString(value, spec, walk)
  if (typeof value === 'number') return spec === 'opaque' ? 0 : value
  if (value === null || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const item: Spec = typeof spec === 'object' && spec.kind === 'items' ? spec.item : spec === 'numbers' ? 'numbers' : 'opaque'
    return value.map((v) => redactValue(v, item, walk))
  }
  // An object.
  if (typeof spec === 'object' && spec.kind === 'obj') {
    const out: JsonObject = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, spec.fields[k] ?? spec.other ?? 'scalar', walk)
    return out
  }
  if (spec === 'numbers') {
    const out: JsonObject = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, 'numbers', walk)
    return out
  }
  // Inside an opaque value the keys are content too (file paths, user ids):
  // each becomes a placeholder, numbered when two would collide.
  const out: JsonObject = {}
  for (const [k, v] of Object.entries(value)) {
    let key = placeholder(k)
    for (let n = 2; key in out; n++) key = `${placeholder(k)}#${n}`
    out[key] = redactValue(v, 'opaque', walk)
  }
  return out
}

/** Claude Code's `metadata.user_id` keeps only a pseudonymous session id. */
function redactUserId(value: JsonValue, walk: Walk): JsonValue {
  if (typeof value !== 'string') return redactValue(value, 'opaque', walk)
  const session = userIdSession(value)
  return session ? JSON.stringify({ session_id: walk.sessions.get(session) }) : placeholder(value)
}

/** Request bodies need `metadata.user_id` handled before the generic walk. */
function redactRequestBody(body: JsonValue, vendor: Vendor | null, walk: Walk): JsonValue {
  if (!vendor) return redactValue(body, 'opaque', walk)
  const out = redactValue(body, VENDOR_SPECS[vendor].request, walk)
  if (vendor === 'anthropic' && isObject(body) && isObject(body.metadata) && body.metadata.user_id !== undefined && isObject(out) && isObject(out.metadata)) {
    out.metadata = { ...out.metadata, user_id: redactUserId(body.metadata.user_id, walk) }
  }
  return out
}

function replySpec(vendor: Vendor | null, body: JsonValue): Spec {
  if (!vendor) return 'opaque'
  const reply = VENDOR_SPECS[vendor].reply
  // Gemini's stream without `alt=sse` is one JSON array of replies.
  return Array.isArray(body) ? { kind: 'items', item: reply } : reply
}

/* ---------- SSE and text bodies ---------- */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function redactData(data: string, spec: Spec, walk: Walk): string {
  if (data === '' || data === '[DONE]') return data
  try {
    return JSON.stringify(redactValue(JSON.parse(data) as JsonValue, spec, walk))
  } catch {
    return placeholder(data)
  }
}

/**
 * One event's text redacted: `data` by the event spec (every output line
 * prefixed with `data: `), comment and `id` values replaced, an `event`
 * name kept only if it is an identifier, unknown fields turned into
 * comments of the same length.
 */
function redactFrame(raw: string, spec: Spec, walk: Walk): string {
  const lines = sseLines(raw)
  const data: string[] = []
  let dataEnding: string | null = null
  let out = ''
  let dataWritten = false
  const writeData = () => {
    if (dataWritten || dataEnding === null) return
    dataWritten = true
    for (const line of redactData(data.join('\n'), spec, walk).split('\n')) out += `data: ${line}${dataEnding}`
  }
  for (const { text, ending } of lines) {
    const field = sseField(text)
    if (text === '') {
      writeData()
      out += ending
    } else if (field === null) {
      out += `:${placeholder(text.slice(1))}${ending}`
    } else if (field.field === 'data') {
      data.push(field.value)
      dataEnding ??= ending || '\n'
    } else if (field.field === 'event') {
      out += `event: ${IDENTIFIER.test(field.value) ? field.value : placeholder(field.value)}${ending}`
    } else if (field.field === 'id') {
      out += `id: ${placeholder(field.value)}${ending}`
    } else if (field.field === 'retry' && /^\d+$/.test(field.value)) {
      out += `${text}${ending}`
    } else {
      // An unknown field (`database: …`): kept only as an empty-content comment.
      out += `:${placeholder(text)}${ending}`
    }
  }
  writeData()
  return out
}

/** An SSE body and its event ranges, redacted. No input byte is copied through unredacted. */
export function redactSse(
  body: string,
  events: [number, number, number][] | undefined,
  spec: Spec,
  walk: Walk,
): { body: string; events?: [number, number, number][] } {
  const frames = (text: string) => sseFrames(text).map((f) => redactFrame(f, spec, walk)).join('')
  if (!events || events.length === 0) return { body: frames(body) }
  const bytes = encoder.encode(body)
  let out = ''
  let offset = 0
  let last = 0
  const ranges: [number, number, number][] = []
  const append = (text: string) => {
    out += text
    offset += encoder.encode(text).length
  }
  for (const [ms, start, end] of events) {
    // Bytes outside every range are not expected; they are redacted, never copied.
    if (start > last) append(frames(decoder.decode(bytes.subarray(last, start))))
    const begin = offset
    append(redactFrame(decoder.decode(bytes.subarray(start, end)), spec, walk))
    ranges.push([ms, begin, offset])
    last = Math.max(last, end)
  }
  if (last < bytes.length) append(frames(decoder.decode(bytes.subarray(last))))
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

function redactPart(part: JsonValue | undefined, bodySpec: (body: JsonValue) => Spec | 'request', vendor: Vendor | null, walk: Walk): JsonValue | undefined {
  if (!isObject(part)) return part
  const out: JsonObject = { ...part }
  out.headers = redactHeaders(part.headers, walk.sessions) ?? []
  const body = part.body
  if (body === undefined) return out
  const type = contentType(part.headers)
  const eventSpec: Spec = vendor ? VENDOR_SPECS[vendor].event : 'opaque'
  if (typeof body !== 'string') {
    const spec = bodySpec(body)
    out.body = spec === 'request' ? redactRequestBody(body, vendor, walk) : redactValue(body, spec, walk)
  } else if (type.startsWith('text/event-stream')) {
    const events = Array.isArray(part.events) ? (part.events as [number, number, number][]) : undefined
    const redacted = redactSse(body, events, eventSpec, walk)
    out.body = redacted.body
    if (redacted.events) out.events = redacted.events
    else delete out.events
  } else if (type.startsWith('application/x-ndjson')) {
    out.body = sseLines(body)
      .map(({ text, ending }) => (text.trim() === '' ? text : redactData(text, eventSpec, walk)) + ending)
      .join('')
  } else {
    out.body = placeholder(body)
  }
  return out
}

function redactExchange(value: JsonObject, vendor: Vendor | null, walk: Walk): JsonObject {
  const out: JsonObject = { ...value }
  if (typeof value.url === 'string') out.url = redactUrl(value.url, vendor !== null)
  if (typeof value.error === 'string') out.error = redactError(value.error)
  const request = redactPart(value.request, () => 'request', vendor, walk)
  const response = redactPart(value.response, (body) => replySpec(vendor, body), vendor, walk)
  if (request !== undefined) out.request = request
  if (response !== undefined) out.response = response
  return out
}

/* ---------- the whole trace ---------- */

/** The redacted trace as JSONL text, one line per source line. */
export function redactTrace(trace: Pick<TraceFile, 'source' | 'exchanges'>): string {
  // Vendors come from the expanded exchanges; source lines hold blob references.
  const vendorAt = new Map<number, Vendor | null>()
  for (const e of trace.exchanges) vendorAt.set(e.line, detectVendor(e))
  const blobValues = new Map<string, JsonValue>()
  for (const { value } of trace.source) {
    if (value.type === 'blob' && typeof value.hash === 'string' && !blobValues.has(value.hash)) blobValues.set(value.hash, value.value)
  }

  // Pass 1: the spec each blob is used with, following references inside blobs.
  const blobs = new BlobSpecs()
  const collect: Walk = { sessions: new Pseudonyms(), blobs }
  for (const { line, value } of trace.source) {
    if (value.type === 'exchange') redactExchange(value, vendorAt.get(line) ?? null, collect)
  }
  for (let hash = blobs.next(); hash !== undefined; hash = blobs.next()) {
    const raw = blobValues.get(hash)
    if (raw !== undefined) redactValue(raw, blobs.specs.get(hash)!, collect)
  }

  // Pass 2: write. Pseudonyms are numbered in exchange order.
  const sessions = new Pseudonyms()
  const write: Walk = { sessions }
  const exchanges = new Map<number, JsonObject>()
  for (const { line, value } of trace.source) {
    if (value.type === 'exchange') exchanges.set(line, redactExchange(value, vendorAt.get(line) ?? null, write))
  }
  const lines = trace.source.map(({ line, value }: SourceLine): JsonObject => {
    switch (value.type) {
      case 'header': {
        const host = redactHost(value.host)
        return { ...value, ...(host !== undefined ? { host } : {}), redacted: true }
      }
      case 'blob':
        return { ...value, value: redactValue(value.value, blobs.specs.get(String(value.hash)) ?? 'opaque', write) }
      case 'exchange':
        return exchanges.get(line)!
      default:
        return value
    }
  })
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

/** `name.jsonl` → `name.redacted.jsonl`. */
export function redactedFileName(fileName: string): string {
  return fileName.replace(/(\.jsonl|\.ndjson|\.json|\.txt)?$/i, '.redacted$1')
}

/** What the export keeps, for the dialog. */
export const KEPT_SUMMARY = [
  'The shape of every exchange: method, status, outcome, timings, sizes, and the JSON keys of each body.',
  'Model-call structure: roles, block and event types, models, tool names, tool-call ids, stop reasons and token usage.',
  'Scheme, host and path of model endpoints; for other calls only the host and the first path segment. Query parameter names, not values.',
  'Diagnostic headers: content-type and -encoding, content-length, accept, anthropic-version and -beta, rate-limit headers, retry-after, cache-control, date, server, vary, MCP method and protocol, request ids.',
  'Session ids, replaced by stable pseudonyms (session-1, …) so exchanges still group into conversations.',
  'Error classes (the text before the first colon), not their messages.',
]
