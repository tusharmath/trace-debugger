/**
 * "Export redacted": a copy of the trace that is safe to attach to a bug
 * report. Redaction is the default; only what diagnosis needs is kept.
 *
 * Bodies: each vendor's request, reply and stream events are walked with a
 * schema (`spec.ts`) that names the structural fields kept at each position
 * (roles, block types, models, tool names, ids, stop reasons, usage).
 * Every other string becomes `x`s of the same UTF-8 length; tool inputs,
 * tool results, schemas and metadata are opaque at any depth. Bodies of
 * non-model exchanges are opaque. Known keys and `$blob` references stay,
 * and each blob is redacted with the strict intersection of the specs of
 * every position it is used at.
 *
 * Elsewhere: every line is rebuilt from the fields the reader uses, so
 * unknown fields are dropped. Only diagnostic headers keep their name and
 * value; session ids become stable pseudonyms (`session-1`) so grouping
 * still works; query values, ids in URL paths, non-model paths, the
 * machine id and error messages are replaced.
 */

import type { JsonObject, JsonValue } from '@/types/trace'
import { blobReference } from '../blob'
import { TRACE_FORMAT, TRACE_VERSION, type SourceLine, type TraceFile } from '../format'
import { isScrubbed, userIdFor, userIdSession } from '../session'
import { sseField, sseFrames, sseLines } from '../sse'
import { placeholder } from '../utf8'
import { detectVendor, type Vendor } from '../vendors'
import { meetSpecs, VENDOR_SPECS, type MeetMemo, type Spec } from './spec'

export { placeholder }

const REDACTED = '[redacted]'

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

/** Headers the recorder replaces with `[removed]` (core-reqwest-tls `redact.rs` `HEADERS`); their names are kept. */
const REMOVED_CREDENTIAL_HEADERS = new Set([
  'authorization',
  'chatgpt-account-id',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'cookie',
  'set-cookie',
  'x-forwarded-authorization',
  'x-serverless-authorization',
])

/** Headers carrying a session id: pseudonymised, so grouping survives. */
const SESSION_HEADERS = new Set(['x-claude-code-session-id', 'x-opencode-session', 'session_id', 'session-id'])

/** Rate-limit headers: kept when their value looks like a count, a time or a status. */
const RATELIMIT_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-', 'ratelimit-', 'x-ms-ratelimit-']
const RATELIMIT_VALUE = /^[\w., :-]{1,64}$/

/** Short identifier-like strings: kept at `keep`/`enum` positions; anything else is content. */
const IDENTIFIER = /^[\w.:/@+-]{1,128}$/

/** Stable pseudonyms per export: `session-1`, `x-redacted-1`, … */
class Pseudonyms {
  private readonly map = new Map<string, string>()
  private readonly prefix: string
  constructor(prefix: string) {
    this.prefix = prefix
  }
  get(value: string): string {
    let name = this.map.get(value)
    if (!name) {
      name = `${this.prefix}${this.map.size + 1}`
      this.map.set(value, name)
    }
    return name
  }
}

/** `type/subtype` plus a `charset` parameter, nothing else (boundaries and other params can carry ids). */
export function redactContentType(value: string): string {
  const [mime, ...params] = value.split(';')
  const type = mime.trim().toLowerCase()
  if (!/^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type)) return REDACTED
  const charset = params.map((p) => p.trim().toLowerCase()).find((p) => /^charset="?[\w.:-]{1,32}"?$/.test(p))
  return charset ? `${type}; ${charset}` : type
}

/**
 * A session id's pseudonym. A scrubbed id stays a placeholder: a pseudonym
 * would turn it into one real-looking session shared by every call.
 */
function pseudonymise(session: string, walk: Walk): string {
  return isScrubbed(session) ? '[removed]' : walk.sessions.get(session)
}

/**
 * A header's name and value. Names are kept for diagnostic, session and
 * credential headers (the recorder already wrote `[removed]` for those);
 * any other name could itself be sensitive, so it becomes `x-redacted-<n>`.
 */
function redactHeader(name: string, value: string, walk: Walk): [string, string] {
  const lower = name.toLowerCase()
  if (value === '[removed]' && REMOVED_CREDENTIAL_HEADERS.has(lower)) return [name, value]
  if (SESSION_HEADERS.has(lower)) return [name, pseudonymise(value, walk)]
  if (lower === 'content-type') return [name, redactContentType(value)]
  if (KEEP_HEADERS.has(lower)) return [name, value]
  if (RATELIMIT_PREFIXES.some((p) => lower.startsWith(p)) && /^[a-z0-9-]{1,64}$/.test(lower)) {
    return [name, RATELIMIT_VALUE.test(value) && !value.includes('@') ? value : REDACTED]
  }
  return [walk.headerNames.get(lower), REDACTED]
}

function redactHeaders(headers: JsonValue | undefined, walk: Walk): JsonValue {
  if (!Array.isArray(headers)) return []
  return headers.map((pair) => {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') return [walk.headerNames.get(''), REDACTED]
    return redactHeader(pair[0], typeof pair[1] === 'string' ? pair[1] : '', walk)
  })
}

/** Model-path segments whose next segment is an account, project or deployment id. */
const ID_AFTER = new Set([
  'projects',
  'locations',
  'endpoints',
  'deployments',
  'tenants',
  'orgs',
  'organizations',
  'accounts',
])

/**
 * First path segments of non-model URLs worth keeping: common API words.
 * A shape rule (short lowercase word) would also keep a word-like secret,
 * so only these are kept.
 */
/** A model RPC suffix on the last path segment, kept so vendor detection still works. */
const MODEL_RPC =
  /:(?:streamGenerateContent|generateContent|countTokens|rawPredict|streamRawPredict|predict|serverStreamingPredict)$/i

const KNOWN_FIRST_SEGMENTS = new Set([
  'mcp',
  'api',
  'v1',
  'v2',
  'v3',
  'graphql',
  'oauth',
  'token',
  'models',
  'user',
  'users',
  'repos',
  'search',
  'auth',
  'sse',
  'messages',
  '.well-known',
])

function keepFirstSegment(segment: string): boolean {
  return KNOWN_FIRST_SEGMENTS.has(segment)
}

/** A query parameter name worth keeping: a short identifier that came with a value. */
const QUERY_NAME = /^[A-Za-z][\w-]{0,31}$/

/**
 * Scheme, host and path. Model paths keep their segments except ids after
 * `projects`, `locations`, `deployments`, `tenants`, `orgs`,
 * `organizations` and `accounts`; other paths keep at most a short first
 * segment. Query values are always replaced; a name is kept only when it
 * is a short identifier given with `=`.
 */
export function redactUrl(url: string, isModel: boolean): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return REDACTED
  }
  const segments = u.pathname.split('/')
  const path = segments
    .map((s, i) => {
      if (s === '' || i === 0) return s
      if (isModel) {
        if (!ID_AFTER.has(segments[i - 1].toLowerCase())) return s
        // Only the last segment keeps a known model RPC suffix
        // (`endpoints/<id>:streamGenerateContent`), so the vendor is still
        // detected. Any other colon is part of the id (`acme.com:project`).
        const rpc = i === segments.length - 1 ? MODEL_RPC.exec(s) : null
        return rpc ? `${REDACTED}${rpc[0]}` : REDACTED
      }
      return i === 1 && keepFirstSegment(s) ? s : REDACTED
    })
    .join('/')
  const raw = u.search.replace(/^\?/, '')
  const query =
    raw === ''
      ? ''
      : `?${raw
          .split('&')
          .map((token) => {
            const eq = token.indexOf('=')
            if (eq === -1) return REDACTED
            let name: string
            try {
              name = decodeURIComponent(token.slice(0, eq).replace(/\+/g, ' '))
            } catch {
              return REDACTED
            }
            return QUERY_NAME.test(name) ? `${name}=${REDACTED}` : REDACTED
          })
          .join('&')}`
  return `${u.protocol}//${u.host}${path}${query}`
}

/** An error's class (a short word phrase before `: `), never its detail, host or address. */
export function redactError(error: string): string {
  const at = error.indexOf(': ')
  if (at > 0) {
    const head = error.slice(0, at)
    if (/^[A-Za-z][\w -]{0,39}$/.test(head)) return `${head}: ${REDACTED}`
  }
  return REDACTED
}

/** Where the trace was recorded: only `local` is kept. */
function redactHost(host: JsonValue | undefined): string {
  if (host === 'local') return 'local'
  return typeof host === 'string' && host.startsWith('machine:') ? `machine:${REDACTED}` : REDACTED
}

/* ---------- JSON by spec ---------- */

function isObject(v: JsonValue | undefined): v is JsonObject {
  return v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Records every spec each blob is used with. A blob used at several
 * positions is redacted with the strict intersection of their specs
 * (`meetSpecs`), so it keeps only what every position would keep.
 */
class BlobSpecs {
  readonly specs = new Map<string, Spec>()
  private readonly uses = new Map<string, Spec[]>()
  private readonly memo: MeetMemo = new Map()
  private readonly queue: string[] = []
  use(hash: string, spec: Spec) {
    let list = this.uses.get(hash)
    if (!list) this.uses.set(hash, (list = []))
    // Spec objects are shared constants or memoised meets, so identity is enough.
    if (list.includes(spec)) return
    list.push(spec)
    const merged = list.reduce((a, b) => meetSpecs(a, b, this.memo))
    if (merged !== this.specs.get(hash)) {
      this.specs.set(hash, merged)
      this.queue.push(hash)
    }
  }
  next(): string | undefined {
    return this.queue.shift()
  }
}

interface Walk {
  sessions: Pseudonyms
  headerNames: Pseudonyms
  /** Set while collecting blob specs; absent while writing. */
  blobs?: BlobSpecs
}

function redactString(value: string, spec: Spec, walk: Walk): string {
  switch (spec) {
    case 'keep':
    case 'enum':
      return IDENTIFIER.test(value) ? value : placeholder(value)
    case 'session':
      return pseudonymise(value, walk)
    default:
      return placeholder(value)
  }
}

/** `value` redacted according to `spec`. Blob references are kept and their spec recorded. */
function redactValue(value: JsonValue, spec: Spec, walk: Walk): JsonValue {
  const hash = blobReference(value)
  if (hash !== null) {
    walk.blobs?.use(hash, spec)
    return value
  }
  if (typeof value === 'string') return redactString(value, spec, walk)
  if (typeof value === 'number') return spec === 'opaque' ? 0 : value
  if (value === null || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const item: Spec =
      typeof spec === 'object' && spec.kind === 'items' ? spec.item : spec === 'numbers' ? 'numbers' : 'opaque'
    return value.map((v) => redactValue(v, item, walk))
  }
  // An object.
  if (typeof spec === 'object' && spec.kind === 'by-type') {
    const type = typeof value.type === 'string' && Object.hasOwn(spec.cases, value.type) ? value.type : null
    return redactValue(value, type ? spec.cases[type] : spec.otherwise, walk)
  }
  if (typeof spec === 'object' && spec.kind === 'obj') {
    const out: JsonObject = {}
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(spec.fields, k)) out[k] = redactValue(v, spec.fields[k], walk)
      else opaqueEntry(out, k, v, walk)
    }
    return out
  }
  if (spec === 'numbers') {
    const out: JsonObject = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, 'numbers', walk)
    return out
  }
  const out: JsonObject = {}
  for (const [k, v] of Object.entries(value)) opaqueEntry(out, k, v, walk)
  return out
}

/**
 * Inside an opaque value the keys are content too (file paths, user ids):
 * each becomes a placeholder, numbered when two would collide.
 */
function opaqueEntry(out: JsonObject, k: string, v: JsonValue, walk: Walk) {
  let key = placeholder(k)
  for (let n = 2; Object.hasOwn(out, key); n++) key = `${placeholder(k)}#${n}`
  out[key] = redactValue(v, 'opaque', walk)
}

/**
 * Claude Code's `metadata.user_id` keeps only its session, pseudonymised
 * with the same map as the session headers and written in a form
 * `userIdSession` parses back, so grouping survives redaction.
 */
function redactUserId(value: JsonValue, walk: Walk): JsonValue {
  if (typeof value !== 'string') return redactValue(value, 'opaque', walk)
  const session = userIdSession(value)
  return session ? userIdFor(pseudonymise(session, walk)) : placeholder(value)
}

/** Request bodies need `metadata.user_id` handled before the generic walk. */
function redactRequestBody(body: JsonValue, vendor: Vendor | null, walk: Walk): JsonValue {
  if (!vendor) return redactValue(body, 'opaque', walk)
  const out = redactValue(body, VENDOR_SPECS[vendor].request, walk)
  if (
    vendor === 'anthropic' &&
    isObject(body) &&
    isObject(body.metadata) &&
    body.metadata.user_id !== undefined &&
    isObject(out) &&
    isObject(out.metadata)
  ) {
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
function redactSse(
  body: string,
  events: [number, number, number][] | undefined,
  spec: Spec,
  walk: Walk,
): { body: string; events?: [number, number, number][] } {
  const frames = (text: string) =>
    sseFrames(text)
      .map((f) => redactFrame(f, spec, walk))
      .join('')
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

/* ---------- the envelope: every line rebuilt from an allowlist ---------- */

const num = (v: JsonValue | undefined): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined
const iso = (v: JsonValue | undefined): string | undefined =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v) ? v : undefined
const OUTCOMES = new Set(['complete', 'error', 'dropped', 'timeout', 'aborted'])

/** Copy the defined entries of `fields` into a fresh object; nothing else survives. */
function only(fields: Record<string, JsonValue | undefined>): JsonObject {
  const out: JsonObject = {}
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v
  return out
}

function redactBodyMeta(meta: JsonValue | undefined): JsonValue | undefined {
  if (!isObject(meta) || typeof meta.size !== 'number' || !Number.isFinite(meta.size)) return undefined
  const type = typeof meta.content_type === 'string' ? meta.content_type : ''
  return only({
    content_type: type === '' ? '' : redactContentType(type),
    size: meta.size,
    sha256: typeof meta.sha256 === 'string' && /^[0-9a-f]{64}$/.test(meta.sha256) ? meta.sha256 : '',
  })
}

/** SSE event ranges: three numbers each. */
function eventRanges(v: JsonValue | undefined): [number, number, number][] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.flatMap((e) =>
    Array.isArray(e) && e.length === 3 && e.every((n) => typeof n === 'number') ? [e as [number, number, number]] : [],
  )
}

/** A request or response, rebuilt from the fields the reader uses. */
function redactPart(
  part: JsonValue | undefined,
  bodySpec: (body: JsonValue) => Spec | 'request',
  vendor: Vendor | null,
  walk: Walk,
  isResponse: boolean,
): JsonObject | undefined {
  if (!isObject(part)) return undefined
  const out: JsonObject = {}
  if (isResponse) out.status = num(part.status) ?? 0
  out.headers = redactHeaders(part.headers, walk)
  const meta = redactBodyMeta(part.body_meta)
  if (meta !== undefined) out.body_meta = meta
  const body = part.body
  if (body === undefined) return out
  const type = contentType(part.headers)
  const eventSpec: Spec = vendor ? VENDOR_SPECS[vendor].event : 'opaque'
  if (typeof body !== 'string') {
    const spec = bodySpec(body)
    out.body = spec === 'request' ? redactRequestBody(body, vendor, walk) : redactValue(body, spec, walk)
  } else if (type.startsWith('text/event-stream')) {
    const redacted = redactSse(body, eventRanges(part.events), eventSpec, walk)
    out.body = redacted.body
    if (redacted.events) out.events = redacted.events
  } else if (type.startsWith('application/x-ndjson')) {
    out.body = sseLines(body)
      .map(({ text, ending }) => (text.trim() === '' ? text : redactData(text, eventSpec, walk)) + ending)
      .join('')
  } else {
    out.body = placeholder(body)
  }
  return out
}

/** An exchange line, rebuilt from the fields the reader uses. */
function redactExchange(value: JsonObject, vendor: Vendor | null, walk: Walk): JsonObject {
  const id = value.id
  return only({
    type: 'exchange',
    // The writer's ids are counters; anything else is not kept.
    id: typeof id === 'number' || (typeof id === 'string' && /^\d{1,20}$/.test(id)) ? id : '',
    started_at: iso(value.started_at) ?? '',
    method: typeof value.method === 'string' && /^[A-Z]{1,16}$/.test(value.method) ? value.method : REDACTED,
    url: typeof value.url === 'string' ? redactUrl(value.url, vendor !== null) : REDACTED,
    request: redactPart(value.request, () => 'request', vendor, walk, false) ?? { headers: [] },
    response: redactPart(value.response, (body) => replySpec(vendor, body), vendor, walk, true),
    headers_ms: num(value.headers_ms),
    first_byte_ms: num(value.first_byte_ms),
    duration_ms: num(value.duration_ms) ?? 0,
    outcome: typeof value.outcome === 'string' && OUTCOMES.has(value.outcome) ? value.outcome : 'error',
    error: typeof value.error === 'string' ? redactError(value.error) : undefined,
  })
}

/* ---------- the whole trace ---------- */

const newWalk = (blobs?: BlobSpecs): Walk => ({
  sessions: new Pseudonyms('session-'),
  headerNames: new Pseudonyms('x-redacted-'),
  blobs,
})

/** The redacted trace as JSONL text, one line per source line the reader kept. */
export function redactTrace(trace: Pick<TraceFile, 'source' | 'exchanges'>): string {
  // Vendors come from the expanded exchanges; source lines hold blob references.
  const vendorAt = new Map<number, Vendor | null>()
  for (const e of trace.exchanges) vendorAt.set(e.line, detectVendor(e))
  const blobValues = new Map<string, JsonValue>()
  for (const { value } of trace.source) {
    if (value.type === 'blob' && typeof value.hash === 'string' && !blobValues.has(value.hash))
      blobValues.set(value.hash, value.value)
  }

  // Pass 1: the spec each blob is used with, following references inside blobs.
  const blobs = new BlobSpecs()
  const collect = newWalk(blobs)
  for (const { line, value } of trace.source) {
    if (value.type === 'exchange') redactExchange(value, vendorAt.get(line) ?? null, collect)
  }
  for (let hash = blobs.next(); hash !== undefined; hash = blobs.next()) {
    const raw = blobValues.get(hash)
    if (raw !== undefined) redactValue(raw, blobs.specs.get(hash)!, collect)
  }

  // Pass 2: write. Pseudonyms are numbered in file order.
  const write = newWalk()
  const lines = trace.source.map(({ line, value }: SourceLine): JsonObject => {
    switch (value.type) {
      case 'header':
        return {
          type: 'header',
          // The reader only accepted this file because these matched.
          format: TRACE_FORMAT,
          version: TRACE_VERSION,
          started_at: iso(value.started_at) ?? '',
          forge_version:
            typeof value.forge_version === 'string' && /^[\w.+-]{1,32}$/.test(value.forge_version)
              ? value.forge_version
              : REDACTED,
          host: redactHost(value.host),
          redacted: true,
        }
      case 'blob':
        return {
          type: 'blob',
          hash: String(value.hash),
          value: redactValue(value.value, blobs.specs.get(String(value.hash)) ?? 'opaque', write),
        }
      case 'exchange':
        return redactExchange(value, vendorAt.get(line) ?? null, write)
      default:
        // The footer.
        return { type: 'footer', stopped_at: iso(value.stopped_at) ?? '', exchanges: num(value.exchanges) ?? 0 }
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
  'Scheme, host and path of model endpoints, with project, location, endpoint, deployment, tenant, organization and account ids replaced; for other calls only the host and a common first path segment (mcp, api, repos, …). Short query parameter names, not values.',
  'Diagnostic headers: content-type (MIME type and charset only) and -encoding, content-length, accept, anthropic-version and -beta, rate-limit counts, retry-after, cache-control, date, server, vary, MCP method and protocol, request ids. Other header names become x-redacted-1, …',
  'Session ids, replaced by stable pseudonyms (session-1, …) so exchanges still group into conversations.',
  'Error classes (a short phrase before ": "), not their messages, hosts or addresses.',
  'Whether the trace came from this machine (local) or a cloud machine, not which one.',
]
