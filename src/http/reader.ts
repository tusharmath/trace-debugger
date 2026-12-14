/**
 * Reading a Forge HTTP trace (format `forge-http-trace`, version 1) in one
 * pass: validate the header, define blobs as they appear, and expand each
 * exchange's references as it is read. Blob lines always precede their
 * first use, because one writer owns the file.
 */

import type { JsonObject, JsonValue } from '@/types/trace'
import { BlobStore, MissingBlobError } from './blob'
import {
  OUTCOMES,
  TRACE_FORMAT,
  TRACE_VERSION,
  type Exchange,
  type ExchangeLine,
  type FooterLine,
  type HeaderLine,
  type SourceLine,
  type TraceFile,
  type TraceWarning,
} from './format'

/** The file is not a readable version-1 trace. */
export class TraceFormatError extends Error {}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function snippet(text: string): string {
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/** Old (pre-v1) traces carried a `phase` and a Forge `ChatRequest` body. */
function looksLikeOldTrace(value: JsonObject): boolean {
  return 'phase' in value || ('provider_id' in value && 'body' in value) || 'context' in value
}

function validateHeader(value: JsonObject): HeaderLine {
  if (value.type !== 'header') {
    if (looksLikeOldTrace(value)) {
      throw new TraceFormatError(
        'This is an older Forge trace format, which is no longer supported. Record a new trace with http-trace.start / http-trace.stop.',
      )
    }
    throw new TraceFormatError(
      'Not a Forge HTTP trace: the first line must be a header ({"type":"header","format":"forge-http-trace",…}).',
    )
  }
  if (value.format !== TRACE_FORMAT) {
    throw new TraceFormatError(`Unsupported trace format "${String(value.format)}"; expected "${TRACE_FORMAT}".`)
  }
  if (value.version !== TRACE_VERSION) {
    throw new TraceFormatError(
      `Unsupported trace version ${String(value.version)}; this debugger reads version ${TRACE_VERSION}.`,
    )
  }
  return {
    type: 'header',
    format: TRACE_FORMAT,
    version: TRACE_VERSION,
    started_at: typeof value.started_at === 'string' ? value.started_at : '',
    forge_version: typeof value.forge_version === 'string' ? value.forge_version : 'unknown',
    host: typeof value.host === 'string' ? value.host : 'unknown',
    redacted: value.redacted === true ? true : undefined,
  }
}

function headerPairs(value: JsonValue | undefined): [string, string][] {
  if (!Array.isArray(value)) return []
  return value.flatMap((pair) =>
    Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? [[pair[0], pair[1]] as [string, string]]
      : [],
  )
}

/** A structurally valid exchange, or a reason it is not. */
function validateExchange(value: JsonObject): ExchangeLine | string {
  if (typeof value.method !== 'string') return 'missing method'
  if (typeof value.url !== 'string') return 'missing url'
  if (!isObject(value.request)) return 'missing request'
  const outcome = OUTCOMES.find((o) => o === value.outcome) ?? null
  if (outcome === null) return `unknown outcome ${JSON.stringify(value.outcome)}`
  const request = value.request
  const line: ExchangeLine = {
    type: 'exchange',
    id: typeof value.id === 'string' ? value.id : '',
    started_at: typeof value.started_at === 'string' ? value.started_at : '',
    method: value.method,
    url: value.url,
    request: {
      headers: headerPairs(request.headers),
      body: request.body,
      body_meta: isObject(request.body_meta) ? (request.body_meta as never) : undefined,
    },
    duration_ms: typeof value.duration_ms === 'number' ? value.duration_ms : 0,
    outcome,
  }
  if (isObject(value.response)) {
    const response = value.response
    line.response = {
      status: typeof response.status === 'number' ? response.status : 0,
      headers: headerPairs(response.headers),
      body: response.body,
      body_meta: isObject(response.body_meta) ? (response.body_meta as never) : undefined,
      events: Array.isArray(response.events)
        ? response.events.flatMap((e) =>
            Array.isArray(e) && e.length === 3 && e.every((n) => typeof n === 'number')
              ? [[e[0], e[1], e[2]] as [number, number, number]]
              : [],
          )
        : undefined,
    }
  }
  if (typeof value.headers_ms === 'number') line.headers_ms = value.headers_ms
  if (typeof value.first_byte_ms === 'number') line.first_byte_ms = value.first_byte_ms
  if (typeof value.error === 'string') line.error = value.error
  return line
}

/** Parse a whole trace file. Throws [`TraceFormatError`] when the header is wrong. */
export function readTrace(text: string, fileName: string): TraceFile {
  const lines = text.split('\n')
  const warnings: TraceWarning[] = []
  const blobs = new BlobStore()
  const exchanges: Exchange[] = []
  const source: SourceLine[] = []
  let header: HeaderLine | null = null
  let footer: FooterLine | null = null
  let totalLines = 0

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '')
    if (raw.trim() === '') continue
    totalLines++
    const lineNo = i + 1
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch (e) {
      // A crashed writer can leave a half-written last line.
      warnings.push({
        kind: 'malformed-line',
        line: lineNo,
        message: `Line ${lineNo} is not valid JSON (${e instanceof Error ? e.message : String(e)}): ${snippet(raw)}`,
      })
      continue
    }
    if (!isObject(value)) {
      if (header === null) throw new TraceFormatError('Not a Forge HTTP trace: the first line is not a JSON object.')
      warnings.push({ kind: 'unknown-line', line: lineNo, message: `Line ${lineNo} is not a JSON object.` })
      continue
    }
    if (header === null) {
      header = validateHeader(value)
      source.push({ line: lineNo, value })
      continue
    }
    if (footer !== null) {
      warnings.push({ kind: 'after-footer', line: lineNo, message: `Line ${lineNo} comes after the footer.` })
    }
    switch (value.type) {
      case 'blob': {
        if (typeof value.hash !== 'string' || !('value' in value)) {
          warnings.push({ kind: 'unknown-line', line: lineNo, message: `Blob on line ${lineNo} has no hash or value.` })
          continue
        }
        blobs.define(value.hash, value.value)
        source.push({ line: lineNo, value })
        break
      }
      case 'exchange': {
        const checked = validateExchange(value)
        if (typeof checked === 'string') {
          warnings.push({ kind: 'invalid-exchange', line: lineNo, message: `Exchange on line ${lineNo}: ${checked}.` })
          continue
        }
        source.push({ line: lineNo, value })
        try {
          const request = { ...checked.request }
          if (request.body !== undefined) request.body = blobs.expand(request.body)
          const response = checked.response && { ...checked.response }
          if (response?.body !== undefined) response.body = blobs.expand(response.body)
          exchanges.push({ ...checked, request, response, line: lineNo, index: exchanges.length })
        } catch (e) {
          if (!(e instanceof MissingBlobError)) throw e
          warnings.push({ kind: 'missing-blob', line: lineNo, message: `Exchange on line ${lineNo}: ${e.message}.` })
          exchanges.push({ ...checked, line: lineNo, index: exchanges.length })
        }
        break
      }
      case 'footer': {
        footer = {
          type: 'footer',
          stopped_at: typeof value.stopped_at === 'string' ? value.stopped_at : '',
          exchanges: typeof value.exchanges === 'number' ? value.exchanges : 0,
        }
        source.push({ line: lineNo, value })
        break
      }
      case 'header':
        warnings.push({ kind: 'unknown-line', line: lineNo, message: `Line ${lineNo} is a second header.` })
        break
      default:
        warnings.push({
          kind: 'unknown-line',
          line: lineNo,
          message: `Line ${lineNo} has an unknown type ${JSON.stringify(value.type)}.`,
        })
    }
  }

  if (header === null) throw new TraceFormatError('The file is empty.')
  if (footer === null) {
    warnings.push({
      kind: 'missing-footer',
      message:
        'The trace has no footer: recording was not stopped cleanly (Forge crashed or the file was copied mid-trace). Exchanges still in flight are missing.',
    })
  } else if (footer.exchanges !== exchanges.length) {
    warnings.push({
      kind: 'footer-count',
      message: `The footer reports ${footer.exchanges} exchanges, but ${exchanges.length} were read.`,
    })
  }
  return { fileName, header, footer, exchanges, blobCount: blobs.size, totalLines, warnings, source }
}
