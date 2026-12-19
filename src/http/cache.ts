/**
 * Prompt-cache performance of model calls: how much of each prompt was read
 * from the cache, written to it, or sent uncached, and whether a call hit
 * the cache its previous call in the same thread left behind.
 */

import { formatMs } from './exchange'
import type { AnalysedExchange, Grouping } from './group'
import type { ModelCall } from './vendors'

export interface CacheStats {
  /** All prompt tokens: read + write + uncached. */
  prompt: number
  /** Tokens served from the cache. */
  read: number
  /** Tokens written to the cache by this call. */
  write: number
  /** Tokens neither read from nor written to the cache. */
  uncached: number
  /** `read / prompt`, 0 to 1. */
  hitRate: number
  /** False when the reply carries no cache counters at all. */
  reported: boolean
}

/**
 * - `hit`: read what the previous call of the thread left in the cache.
 * - `partial`: read only part of it; the prompt prefix changed.
 * - `miss`: read nothing although the previous call left a cache.
 * - `cold`: nothing to read yet (first call, or the previous one cached nothing).
 */
export type CacheVerdict = 'hit' | 'partial' | 'miss' | 'cold'

export interface CacheResult {
  stats: CacheStats
  verdict: CacheVerdict
  /** Tokens the previous call of the thread left in the cache (its read + write). */
  expected: number
  /** Ms between the end of the previous call of the thread and this call's start. */
  idleMs: number | null
}

/** A call reads at least this share of the expected cache to count as a hit. */
const HIT_SHARE = 0.9

/** Cache token counts of a call, or `null` when it reports no prompt size. */
export function cacheStats(call: ModelCall | null): CacheStats | null {
  const usage = call?.usage
  if (!call || !usage) return null
  const read = Math.max(0, usage.cacheRead ?? 0)
  const write = Math.max(0, usage.cacheWrite ?? 0)
  const input = Math.max(0, usage.input ?? 0)
  // Anthropic's input_tokens excludes cached tokens; every other format includes them.
  const prompt = call.vendor === 'anthropic' ? input + read + write : Math.max(input, read + write)
  if (prompt <= 0) return null
  return {
    prompt,
    read,
    write,
    uncached: Math.max(0, prompt - read - write),
    hitRate: read / prompt,
    reported: usage.cacheRead !== undefined || usage.cacheWrite !== undefined,
  }
}

function timeOf(iso: string): number | null {
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/**
 * Calls that share a cache: same conversation, model and tool set. A
 * sub-agent runs in its parent's session with other tools and its own
 * prompt, so it is a thread of its own.
 */
function threadKey(group: string, call: ModelCall): string {
  return `${group}\u0000${call.model ?? ''}\u0000${call.tools.map((t) => t.name).join(',')}`
}

/** The cache result of every model call that reports its prompt size, by exchange index. */
export function analyseCache(grouping: Grouping): Map<number, CacheResult> {
  const out = new Map<number, CacheResult>()
  const previous = new Map<string, { stats: CacheStats; end: number | null }>()
  for (const { exchange, call } of grouping.ordered) {
    const stats = cacheStats(call)
    if (!call || !stats) continue
    const key = threadKey(grouping.groupOf.get(exchange.index) ?? '', call)
    const prev = previous.get(key)
    const start = timeOf(exchange.started_at)
    const expected = prev ? prev.stats.read + prev.stats.write : 0
    const verdict: CacheVerdict =
      expected === 0
        ? stats.read > 0
          ? 'hit'
          : 'cold'
        : stats.read >= expected * HIT_SHARE
          ? 'hit'
          : stats.read > 0
            ? 'partial'
            : 'miss'
    out.set(exchange.index, {
      stats,
      verdict,
      expected,
      idleMs: prev && prev.end !== null && start !== null ? Math.max(0, start - prev.end) : null,
    })
    previous.set(key, { stats, end: start === null ? null : start + exchange.duration_ms })
  }
  return out
}

export interface CacheSummary {
  /** Calls that report their prompt size. */
  calls: number
  prompt: number
  read: number
  write: number
  uncached: number
  hitRate: number
  misses: number
  partials: number
}

/** Totals over a set of exchanges. */
export function summariseCache(items: AnalysedExchange[], results: Map<number, CacheResult>): CacheSummary {
  const sum: CacheSummary = { calls: 0, prompt: 0, read: 0, write: 0, uncached: 0, hitRate: 0, misses: 0, partials: 0 }
  for (const { exchange } of items) {
    const result = results.get(exchange.index)
    if (!result) continue
    sum.calls += 1
    sum.prompt += result.stats.prompt
    sum.read += result.stats.read
    sum.write += result.stats.write
    sum.uncached += result.stats.uncached
    if (result.verdict === 'miss') sum.misses += 1
    if (result.verdict === 'partial') sum.partials += 1
  }
  sum.hitRate = sum.prompt > 0 ? sum.read / sum.prompt : 0
  return sum
}

/** One line saying how a call did against the cache. */
export function describeVerdict(result: CacheResult): string {
  const idle = result.idleMs !== null ? ` (${formatMs(result.idleMs)} after the previous call)` : ''
  const expected = result.expected.toLocaleString('en-US')
  switch (result.verdict) {
    case 'hit':
      return 'cache hit'
    case 'cold':
      return 'cold start: nothing cached to read yet'
    case 'partial':
      return `partial hit: read ${result.stats.read.toLocaleString('en-US')} of ${expected} cached tokens${idle}`
    case 'miss':
      return `cache miss: ${expected} cached tokens were not read${idle}`
  }
}
