/** Small, format-level facts about one exchange, used by the list and filters. */

import type { JsonValue } from '@/types/trace'
import type { Exchange, HeaderPair, RequestPart } from './format'

const encoder = new TextEncoder()

export interface ParsedUrl {
  host: string
  path: string
  /** Path plus query, for display. */
  pathAndQuery: string
}

export function parseUrl(url: string): ParsedUrl {
  try {
    const u = new URL(url)
    return { host: u.host, path: u.pathname, pathAndQuery: u.pathname + u.search }
  } catch {
    return { host: '', path: url, pathAndQuery: url }
  }
}

/** The first value of a header, by case-insensitive name. */
export function header(headers: HeaderPair[] | undefined, name: string): string | undefined {
  const lower = name.toLowerCase()
  return headers?.find(([n]) => n.toLowerCase() === lower)?.[1]
}

/** The size of a body in bytes: the recorded size, or the stored text. */
export function bodySize(part: RequestPart | undefined): number | null {
  if (!part) return null
  if (part.body_meta) return part.body_meta.size
  if (part.body === undefined) return 0
  if (typeof part.body === 'string') return encoder.encode(part.body).length
  // A JSON body is re-serialised after parsing, so this is close, not exact.
  return encoder.encode(JSON.stringify(part.body)).length
}

/** Time to first byte: ms from the request start to the first body byte (or the headers). */
export function ttfb(exchange: Exchange): number | null {
  return exchange.first_byte_ms ?? exchange.headers_ms ?? null
}

export function isJsonObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
}

export function formatBytes(n: number | null): string {
  if (n === null) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / 1024 / 1024).toFixed(1)} MiB`
}

export function formatMs(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  if (n < 1000) return `${n} ms`
  return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s`
}
