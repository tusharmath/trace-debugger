/**
 * The Forge HTTP trace file format, version 1, as written by
 * `core-reqwest-tls` (`writer.rs`, `blob.rs`). One JSON object per line,
 * each with a `type`: a `header` first, `blob` lines ahead of their first
 * use, one `exchange` per HTTP request, and a `footer` written by stop.
 */

import type { JsonObject, JsonValue } from '@/types/trace'

export const TRACE_FORMAT = 'forge-http-trace'
export const TRACE_VERSION = 1

/** A header as `[name, value]`; repeated headers stay separate pairs. */
export type HeaderPair = [string, string]

/** Kept instead of `body` for content types the recorder does not store. */
export interface BodyMeta {
  content_type: string
  size: number
  sha256: string
}

/** `[offset_ms, byte_start, byte_end]`; offsets are UTF-8 bytes into `body`. */
export type SseEventRange = [number, number, number]

export interface RequestPart {
  headers: HeaderPair[]
  /** JSON bodies are JSON values; every other stored body is a string. */
  body?: JsonValue
  body_meta?: BodyMeta
}

export interface ResponsePart extends RequestPart {
  status: number
  /** Present for an uncompressed `text/event-stream` body. */
  events?: SseEventRange[]
}

export type Outcome = 'complete' | 'error' | 'dropped' | 'timeout' | 'aborted'

export const OUTCOMES: readonly Outcome[] = ['complete', 'error', 'dropped', 'timeout', 'aborted']

export interface HeaderLine {
  type: 'header'
  format: string
  version: number
  started_at: string
  forge_version: string
  /** `local`, or `machine:<id>` on a cloud machine. */
  host: string
  /** Set by the debugger's "Export redacted". */
  redacted?: boolean
}

export interface FooterLine {
  type: 'footer'
  stopped_at: string
  exchanges: number
}

export interface ExchangeLine {
  type: 'exchange'
  id: string
  started_at: string
  method: string
  url: string
  request: RequestPart
  /** Absent when the request failed before response headers arrived. */
  response?: ResponsePart
  headers_ms?: number
  first_byte_ms?: number
  duration_ms: number
  outcome: Outcome
  error?: string
}

/** An exchange with its blob references expanded. */
export interface Exchange extends ExchangeLine {
  /** 1-based line in the file. */
  line: number
  /** 0-based position among the file's exchanges (file order: completion order). */
  index: number
  /** Body sizes in bytes, measured once when reading; `null` when there is no response. */
  sizes: { request: number; response: number | null }
}

export type WarningKind =
  | 'malformed-line'
  | 'unknown-line'
  | 'invalid-exchange'
  | 'missing-blob'
  | 'missing-footer'
  | 'footer-count'
  | 'after-footer'

export interface TraceWarning {
  kind: WarningKind
  message: string
  line?: number
}

/** One parsed line as it appears in the file, before blob expansion. */
export interface SourceLine {
  line: number
  value: JsonObject
}

export interface TraceFile {
  fileName: string
  header: HeaderLine
  footer: FooterLine | null
  exchanges: Exchange[]
  blobCount: number
  totalLines: number
  warnings: TraceWarning[]
  /** Every valid line, unexpanded; "Export redacted" rewrites these. */
  source: SourceLine[]
}
