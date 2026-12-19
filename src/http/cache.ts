/**
 * Prompt-cache performance of model calls: how much of each prompt was read
 * from the cache, written to it, or sent uncached, and whether a call hit
 * the cache its previous call in the same thread left behind.
 */

import { formatMs } from './exchange'
import type { AnalysedExchange, Grouping } from './group'
import type { TraceMessage } from '@/types/trace'
import type { ModelCall, Vendor } from './vendors'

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
 * - `hit`: read what the call it continues left in the cache.
 * - `partial`: read only part of it; the prompt prefix changed.
 * - `miss`: read nothing although the previous call left a cache.
 * - `cold`: nothing to read yet (first call, or the previous one cached nothing).
 */
export type CacheVerdict = 'hit' | 'partial' | 'miss' | 'cold'

export interface CacheResult {
  stats: CacheStats
  verdict: CacheVerdict
  /** Tokens the call this one continues left in the cache. */
  expected: number
  /** Ms between the end of the call this one continues and this call's start. */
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

/** Providers cache nothing below this many prompt tokens. */
const MIN_CACHEABLE = 1024

/**
 * A cheap identity of a message for prefix matching: its role, the length
 * and both ends of its text, and its tool calls. Not the text itself: a
 * long session would hold every history once per call.
 */
function fingerprint(m: TraceMessage): string {
  const text = m.contentText
  const calls = m.toolCalls.map((c) => `${c.name}(${c.id ?? ''})`).join(',')
  return `${m.role}\u0000${text.length}\u0000${text.slice(0, 32)}\u0000${text.slice(-32)}\u0000${calls}`
}

function isPrefix(prefix: string[], of: string[]): boolean {
  if (prefix.length === 0 || prefix.length > of.length) return false
  return prefix.every((s, i) => s === of[i])
}

interface Judged {
  /** The first user message: what tells one conversation thread from a sub-agent's. */
  opening: string | undefined
  vendor: Vendor
  model: string | undefined
  prints: string[]
  stats: CacheStats
  end: number | null
}

/**
 * The cache result of every model call that reports cache counters, by
 * exchange index. A call without counters gets no result: nothing is known
 * about it, so it is neither judged nor used to judge the next call.
 *
 * A call is judged against the call it continues: the latest call of the
 * same conversation and model that had finished when this one started and
 * whose messages are a prefix of this one's. So a sub-agent, or one of two
 * parallel branches, is compared with its own history only. When no call
 * is a prefix but one opens with the same user message, the thread's
 * earlier text was rewritten, and the call is judged against that one.
 */
export function analyseCache(grouping: Grouping): Map<number, CacheResult> {
  const out = new Map<number, CacheResult>()
  const judged = new Map<string, Judged[]>()
  for (const { exchange, call } of grouping.ordered) {
    const stats = cacheStats(call)
    if (!call || !stats || !stats.reported) continue
    const group = grouping.groupOf.get(exchange.index) ?? ''
    const earlier = judged.get(group) ?? []
    const prints = call.messages.map(fingerprint)
    const start = timeOf(exchange.started_at)
    const opening = prints[call.messages.findIndex((m) => m.role === 'user')]
    let prev: Judged | undefined
    /** A call of the same thread that this one does not extend: its earlier text was changed. */
    let rewritten: Judged | undefined
    for (let i = earlier.length - 1; i >= 0 && !prev; i--) {
      const candidate = earlier[i]
      const finished = candidate.end === null || start === null || candidate.end <= start
      if (!finished || candidate.model !== call.model) continue
      if (isPrefix(candidate.prints, prints)) prev = candidate
      else if (!rewritten && opening !== undefined && candidate.opening === opening) rewritten = candidate
    }
    // A changed system prompt or an edited history breaks the prefix, and with it the cache.
    // That is a miss to report, not a cold start: judge against the thread's latest call.
    prev ??= rewritten
    // Anthropic reports what a call wrote to the cache. The other formats do not, but cache a
    // prompt on their own once it is long enough, so the whole previous prompt is expected back.
    const expected = !prev
      ? 0
      : prev.vendor === 'anthropic' || prev.stats.write > 0
        ? prev.stats.read + prev.stats.write
        : prev.stats.prompt >= MIN_CACHEABLE
          ? prev.stats.prompt
          : 0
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
    earlier.push({
      opening,
      vendor: call.vendor,
      model: call.model,
      prints,
      stats,
      end: start === null ? null : start + exchange.duration_ms,
    })
    judged.set(group, earlier)
  }
  return out
}

export interface CacheSummary {
  /** Calls that report cache counters. */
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

/**
 * One request as a candle of the token chart. The body is what was read
 * from the cache; the wick above it is the rest of the prompt (written to
 * the cache, then uncached). `missed` is what the call should have read on
 * top of that and did not: the hollow part of a miss.
 */
export interface Candle {
  prompt: number
  read: number
  write: number
  uncached: number
  missed: number
  /** `null` when the reply has no cache counters: only the prompt size is known. */
  verdict: CacheVerdict | null
}

/** The candle of a model call, or `null` when it reports no prompt size. */
export function cacheCandle(call: ModelCall | null, result: CacheResult | undefined): Candle | null {
  const stats = result?.stats ?? cacheStats(call)
  if (!stats) return null
  if (!result) return { prompt: stats.prompt, read: 0, write: 0, uncached: stats.prompt, missed: 0, verdict: null }
  const short = result.verdict === 'miss' || result.verdict === 'partial'
  return {
    prompt: stats.prompt,
    read: stats.read,
    write: stats.write,
    uncached: stats.uncached,
    // Never more than the prompt holds: a prompt that shrank could not have read all that was cached.
    missed: short ? Math.max(0, Math.min(result.expected, stats.prompt) - stats.read) : 0,
    verdict: result.verdict,
  }
}
