/**
 * Expanding `$blob` references, the inverse of `core-reqwest-tls/src/blob.rs`.
 *
 * The writer runs, in order: `escape` (an object whose only key is `$blob`
 * followed by zero or more `$` gets one more `$`), credential removal, then
 * `dedup` (array elements of at least 1 KiB become `{"$blob":"sha256:…"}`,
 * inner arrays first). So a single-key object `{"$blob": "<string>"}` is
 * always a reference, and `{"$blob$…": v}` is an escaped literal that loses
 * one `$`. Blob values themselves hold inner references and escapes.
 */

import type { JsonObject, JsonValue } from '@/types/trace'

export const BLOB_KEY = '$blob'

/** A `$blob` key followed by one or more `$`: an escaped literal. */
const ESCAPED = /^\$blob\$+$/

export class MissingBlobError extends Error {
  readonly hash: string
  constructor(hash: string, reason = 'is referenced before it is defined') {
    super(`blob ${hash} ${reason}`)
    this.hash = hash
  }
}

function isObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The hash when `value` is a blob reference. */
export function blobReference(value: JsonValue): string | null {
  if (!isObject(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== BLOB_KEY) return null
  const hash = value[BLOB_KEY]
  return typeof hash === 'string' ? hash : null
}

/**
 * Blob values by hash, expanded lazily and once, so a blob shared by many
 * exchanges is expanded a single time and the results share structure.
 */
export class BlobStore {
  private readonly raw = new Map<string, JsonValue>()
  private readonly expanded = new Map<string, JsonValue>()

  get size(): number {
    return this.raw.size
  }

  has(hash: string): boolean {
    return this.raw.has(hash)
  }

  /** Record a `blob` line. A repeated hash keeps the first value. */
  define(hash: string, value: JsonValue): void {
    if (!this.raw.has(hash)) this.raw.set(hash, value)
  }

  /** `value` with every reference replaced and every escape undone. */
  expand(value: JsonValue): JsonValue {
    const hash = blobReference(value)
    if (hash !== null) return this.resolve(hash)
    if (Array.isArray(value)) return value.map((item) => this.expand(item))
    if (!isObject(value)) return value
    const keys = Object.keys(value)
    if (keys.length === 1 && ESCAPED.test(keys[0])) {
      return { [keys[0].slice(0, -1)]: this.expand(value[keys[0]]) }
    }
    const out: JsonObject = {}
    for (const key of keys) out[key] = this.expand(value[key])
    return out
  }

  /** Hashes being expanded right now: a blob that reaches itself is a cycle. */
  private readonly expanding = new Set<string>()

  private resolve(hash: string): JsonValue {
    const done = this.expanded.get(hash)
    if (done !== undefined) return done
    const raw = this.raw.get(hash)
    if (raw === undefined) throw new MissingBlobError(hash)
    // The writer cannot produce a cycle; a hand-edited file can.
    if (this.expanding.has(hash)) throw new MissingBlobError(hash, 'refers to itself')
    this.expanding.add(hash)
    try {
      const value = this.expand(raw)
      this.expanded.set(hash, value)
      return value
    } finally {
      this.expanding.delete(hash)
    }
  }

  /** A blob's raw (unexpanded) value. */
  rawValue(hash: string): JsonValue | undefined {
    return this.raw.get(hash)
  }
}
