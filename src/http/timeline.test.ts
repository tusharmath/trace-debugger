import { describe, expect, it } from 'vitest'
import { analyseCache, cacheCandle, cacheStats, summariseCache } from './cache'
import { EMPTY_FILTERS, filterByRange, filterExchanges } from './filter'
import type { JsonObject } from '@/types/trace'
import type { Exchange } from './format'
import { groupExchanges } from './group'
import { fixture } from './testing'
import {
  buildTimeline,
  niceCeil,
  placeCandles,
  clampRange,
  exchangeSpan,
  formatOffset,
  isFullRange,
  panRange,
  ticks,
  zoomRange,
  type TimeRange,
} from './timeline'
import { modelCall } from './vendors'

const T0 = Date.parse('2026-12-14T06:00:00.000Z')

/** An Anthropic call in session `s` that starts `at` ms after T0 and reports the given cache usage. */
function call(index: number, at: number, duration: number, usage: Record<string, number>, session = 's'): Exchange {
  return {
    type: 'exchange',
    id: String(index),
    index,
    line: index + 2,
    started_at: new Date(T0 + at).toISOString(),
    method: 'POST',
    url: 'https://api.anthropic.com/v1/messages',
    request: {
      headers: [['x-claude-code-session-id', session]],
      body: { model: 'claude', system: 'sys', messages: [{ role: 'user', content: 'hi' }] },
    },
    response: {
      status: 200,
      headers: [['content-type', 'application/json']],
      body: { type: 'message', content: [{ type: 'text', text: 'ok' }], usage },
    },
    first_byte_ms: Math.min(duration, 10),
    duration_ms: duration,
    outcome: 'complete',
    sizes: { request: 1, response: 1 },
  }
}

describe('cache stats', () => {
  it('adds cached tokens to an Anthropic prompt, which excludes them', () => {
    const stats = cacheStats(
      modelCall(call(0, 0, 100, { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 })),
    )!
    expect(stats).toMatchObject({ prompt: 100, read: 80, write: 10, uncached: 10, hitRate: 0.8, reported: true })
  })

  it('takes cached tokens out of an OpenAI prompt, which includes them', () => {
    const stats = cacheStats(modelCall(fixture('openai-responses.jsonl').exchanges[0]))!
    expect(stats).toMatchObject({ prompt: 300, read: 256, uncached: 44, reported: true })
  })

  it('reads a gateway that reports the prompt only as cache hit and miss counts', () => {
    const base = fixture('openai-chat.jsonl').exchanges[1]
    const usage = { prompt_cache_hit_tokens: 512, prompt_cache_miss_tokens: 8, completion_tokens: 5 }
    const exchange = {
      ...base,
      response: {
        ...base.response!,
        headers: [['content-type', 'application/json']] as [string, string][],
        body: { choices: [], usage },
      },
    }
    expect(cacheStats(modelCall(exchange))).toMatchObject({ prompt: 520, read: 512, uncached: 8 })
  })

  it('is null without usage and unreported without cache counters', () => {
    expect(cacheStats(null)).toBeNull()
    expect(cacheStats(modelCall(call(0, 0, 100, {})))).toBeNull()
    expect(cacheStats(modelCall(call(0, 0, 100, { input_tokens: 5 })))).toMatchObject({ prompt: 5, reported: false })
  })

  it('judges each call against what the previous call of its thread cached', () => {
    const grouping = groupExchanges([
      call(0, 0, 100, { input_tokens: 10, cache_creation_input_tokens: 90 }),
      call(1, 1000, 100, { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 20 }),
      call(2, 2000, 100, { input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 70 }),
      call(3, 3000, 100, { input_tokens: 130, cache_creation_input_tokens: 0 }),
      // Another session has a cache of its own.
      call(4, 3500, 100, { input_tokens: 10, cache_creation_input_tokens: 90 }, 'other'),
    ])
    const results = analyseCache(grouping)
    expect([0, 1, 2, 3, 4].map((i) => results.get(i)!.verdict)).toEqual(['cold', 'hit', 'partial', 'miss', 'cold'])
    expect(results.get(2)).toMatchObject({ expected: 110, idleMs: 900 })
    expect(summariseCache(grouping.ordered, results)).toMatchObject({
      calls: 5,
      prompt: 580,
      read: 140,
      misses: 1,
      partials: 1,
    })
  })
})

describe('cache verdicts', () => {
  /** A copy of `base` in session `session`, with `turns` user messages and the given usage in its JSON reply. */
  function variant(base: Exchange, index: number, at: number, turns: number, usage: JsonObject): Exchange {
    const messages = Array.from({ length: turns }, (_, i) => ({ role: 'user', content: `turn ${i}` }))
    return {
      ...base,
      index,
      id: String(index),
      started_at: new Date(T0 + at).toISOString(),
      duration_ms: 100,
      request: { ...base.request, body: { ...(base.request.body as object), messages } },
      response: { ...base.response!, body: { ...(base.response!.body as object), usage } },
    }
  }

  it('gives a call without cache counters no verdict and keeps it out of the totals', () => {
    const grouping = groupExchanges([
      call(0, 0, 100, { input_tokens: 10, cache_creation_input_tokens: 90 }),
      call(1, 1000, 100, { input_tokens: 100 }),
      call(2, 2000, 100, { input_tokens: 10, cache_read_input_tokens: 90 }),
    ])
    const results = analyseCache(grouping)
    expect(results.has(1)).toBe(false)
    // The call without counters does not reset the comparison either.
    expect(results.get(2)).toMatchObject({ verdict: 'hit', expected: 90 })
    expect(summariseCache(grouping.ordered, results)).toMatchObject({ calls: 2, prompt: 200, read: 90, misses: 0 })
  })

  it('flags a format that reports no cache writes when a long prompt is never read back', () => {
    const base = call(0, 0, 100, {})
    const openai = { ...base, url: 'https://api.openai.com/v1/chat/completions' }
    const body = { model: 'gpt', messages: [] }
    const reply = { choices: [{ message: { role: 'assistant', content: 'ok' } }] }
    const shaped = { ...openai, request: { ...openai.request, body }, response: { ...openai.response!, body: reply } }
    const usage = (prompt: number, cached: number) => ({
      prompt_tokens: prompt,
      prompt_tokens_details: { cached_tokens: cached },
    })
    const grouping = groupExchanges([
      variant(shaped, 0, 0, 1, usage(5000, 0)),
      variant(shaped, 1, 1000, 2, usage(6000, 0)),
      variant(shaped, 2, 2000, 3, usage(7000, 5888)),
      // Below the size providers cache at all, nothing is expected back.
      variant(
        { ...shaped, request: { ...shaped.request, headers: [['x-claude-code-session-id', 'small']] } },
        3,
        0,
        1,
        usage(500, 0),
      ),
      variant(
        { ...shaped, request: { ...shaped.request, headers: [['x-claude-code-session-id', 'small']] } },
        4,
        1000,
        2,
        usage(600, 0),
      ),
    ])
    const results = analyseCache(grouping)
    expect([0, 1, 2, 3, 4].map((i) => results.get(i)?.verdict)).toEqual(['cold', 'miss', 'hit', 'cold', 'cold'])
    expect(results.get(1)!.expected).toBe(5000)
  })

  it('compares a call with the call it continues, not with a parallel branch or a running call', () => {
    const base = call(0, 0, 100, {})
    const branch = (
      index: number,
      at: number,
      name: string,
      turns: number,
      usage: Record<string, number>,
    ): Exchange => {
      const messages = Array.from({ length: turns }, (_, i) => ({ role: 'user', content: `${name} ${i}` }))
      return {
        ...variant(base, index, at, 1, usage),
        request: { ...base.request, body: { ...(base.request.body as object), messages } },
      }
    }
    const grouping = groupExchanges([
      branch(0, 0, 'a', 1, { input_tokens: 10, cache_creation_input_tokens: 2000 }),
      branch(1, 10, 'b', 1, { input_tokens: 10, cache_creation_input_tokens: 3000 }),
      branch(2, 1000, 'a', 2, { input_tokens: 10, cache_read_input_tokens: 2000 }),
      branch(3, 1010, 'b', 2, { input_tokens: 10, cache_read_input_tokens: 3000 }),
      // Starts while call 3 is still running, so it continues call 1, and read nothing of its cache.
      branch(4, 1050, 'b', 3, { input_tokens: 3010 }),
    ])
    const results = analyseCache(grouping)
    expect([0, 1, 2, 3].map((i) => results.get(i)!.verdict)).toEqual(['cold', 'cold', 'hit', 'hit'])
    expect(results.get(2)!.expected).toBe(2000)
    expect(results.get(3)!.expected).toBe(3000)
    expect(results.has(4)).toBe(false)
  })

  it('reports a rewritten prompt as a miss, and a sub-agent as a cold start', () => {
    const turn = (
      index: number,
      at: number,
      system: string,
      first: string,
      turns: number,
      usage: Record<string, number>,
    ): Exchange => {
      const base = call(index, at, 100, usage)
      const messages = Array.from({ length: turns }, (_, i) => ({
        role: 'user',
        content: i === 0 ? first : `turn ${i}`,
      }))
      return { ...base, request: { ...base.request, body: { model: 'claude', system, messages } } }
    }
    const grouping = groupExchanges([
      turn(0, 0, 'sys at 10:00', 'fix the bug', 1, { input_tokens: 10, cache_creation_input_tokens: 5000 }),
      // The system prompt changed (a timestamp), so nothing was read back.
      turn(1, 1000, 'sys at 10:01', 'fix the bug', 2, { input_tokens: 10, cache_creation_input_tokens: 5200 }),
      // A sub-agent in the same session opens with its own task.
      turn(2, 2000, 'sub-agent', 'find the file', 1, { input_tokens: 10, cache_creation_input_tokens: 900 }),
    ])
    const results = analyseCache(grouping)
    expect(results.get(1)).toMatchObject({ verdict: 'miss', expected: 5000 })
    expect(results.get(2)).toMatchObject({ verdict: 'cold', expected: 0 })
  })

  it('reads a Gemini reply without a cache counter as nothing read', () => {
    const t = fixture('gemini.jsonl').exchanges[0]
    const stats = cacheStats(modelCall(t))
    expect(stats).toMatchObject({ read: 0, reported: true })
  })
})

describe('timeline model', () => {
  it('puts each conversation on its own track and overlapping calls on separate lanes', () => {
    const usage = { input_tokens: 1 }
    const grouping = groupExchanges([
      call(0, 0, 500, usage),
      call(1, 100, 100, usage),
      call(2, 600, 100, usage),
      call(3, 50, 100, usage, 'b'),
    ])
    const model = buildTimeline(grouping)
    expect(model.domain).toEqual([T0, T0 + 700])
    expect(model.tracks.map((t) => [t.id, t.lanes])).toEqual([
      ['g1', 2],
      ['g2', 1],
    ])
    const lanes = new Map(model.bars.map((b) => [b.item.exchange.index, [b.track, b.lane]]))
    expect(lanes.get(0)).toEqual([0, 0])
    expect(lanes.get(1)).toEqual([0, 1])
    expect(lanes.get(2)).toEqual([0, 0])
    expect(lanes.get(3)).toEqual([1, 0])
    expect(model.bars[0].firstByte).toBe(T0 + 10)
  })

  it('keeps non-model calls on an "other" track and leaves out unreadable start times', () => {
    const t = fixture('outcomes.jsonl')
    const broken = { ...t.exchanges[0], index: 99, started_at: 'not a time' }
    const model = buildTimeline(groupExchanges([...t.exchanges, broken]))
    expect(model.untimed).toBe(1)
    expect(model.bars).toHaveLength(t.exchanges.length)
    expect(model.tracks.some((track) => track.id === 'other')).toBe(true)
    expect(exchangeSpan(broken)).toBeNull()
    expect(buildTimeline(groupExchanges([broken])).domain).toEqual([0, 1])
  })

  it('filters the list to the exchanges that overlap the window', () => {
    const usage = { input_tokens: 1 }
    const grouping = groupExchanges([call(0, 0, 500, usage), call(1, 600, 100, usage), call(2, 900, 100, usage)])
    const inWindow = (range: TimeRange) => filterByRange(grouping.ordered, range).map((a) => a.exchange.index)
    expect(inWindow([T0 + 400, T0 + 650])).toEqual([0, 1])
    expect(inWindow([T0 + 720, T0 + 800])).toEqual([])
    expect(filterByRange(grouping.ordered, null)).toHaveLength(3)
  })

  it('shows only the exchanges that pass the filters, on a domain that fits them', () => {
    const usage = { input_tokens: 1 }
    const grouping = groupExchanges([
      call(0, 0, 100, usage),
      call(1, 400, 100, usage, 'b'),
      call(2, 900, 100, usage, 'b'),
    ])
    const model = buildTimeline(grouping, filterExchanges(grouping, { ...EMPTY_FILTERS, group: 'g2' }))
    expect(model.tracks.map((t) => t.id)).toEqual(['g2'])
    expect(model.bars.map((b) => [b.item.exchange.index, b.track])).toEqual([
      [1, 0],
      [2, 0],
    ])
    expect(model.domain).toEqual([T0 + 400, T0 + 1000])
    expect(buildTimeline(grouping, [])).toMatchObject({ bars: [], tracks: [], domain: [0, 1] })
  })
})

describe('cache candles', () => {
  it('splits a request into what it read, wrote, sent uncached and missed', () => {
    const grouping = groupExchanges([
      call(0, 0, 100, { input_tokens: 10, cache_creation_input_tokens: 90 }),
      call(1, 1000, 100, { input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 70 }),
      call(2, 2000, 100, { input_tokens: 130, cache_creation_input_tokens: 0 }),
      call(3, 3000, 100, { input_tokens: 40 }),
    ])
    const results = analyseCache(grouping)
    const candle = (i: number) => cacheCandle(grouping.byIndex.get(i)!.call, results.get(i))
    expect(candle(0)).toEqual({ prompt: 100, read: 0, write: 90, uncached: 10, missed: 0, verdict: 'cold' })
    // Read 50 of the 90 the first call cached: 40 are missed.
    expect(candle(1)).toEqual({ prompt: 130, read: 50, write: 70, uncached: 10, missed: 40, verdict: 'partial' })
    expect(candle(2)).toEqual({ prompt: 130, read: 0, write: 0, uncached: 130, missed: 120, verdict: 'miss' })
    // No cache counters: only the size of the prompt is known.
    expect(candle(3)).toEqual({ prompt: 40, read: 0, write: 0, uncached: 40, missed: 0, verdict: null })
    expect(cacheCandle(null, undefined)).toBeNull()
  })

  it('never draws a miss taller than the prompt of its request', () => {
    const grouping = groupExchanges([
      call(0, 0, 100, { input_tokens: 10, cache_creation_input_tokens: 30_000 }),
      // The prompt shrank (tools were dropped), and nothing was read.
      call(1, 1000, 100, { input_tokens: 5010, cache_read_input_tokens: 0 }),
    ])
    const results = analyseCache(grouping)
    expect(results.get(1)).toMatchObject({ verdict: 'miss', expected: 30_000 })
    expect(cacheCandle(grouping.byIndex.get(1)!.call, results.get(1))).toMatchObject({ prompt: 5010, missed: 5010 })
  })

  it('keeps candles at their requests, thinner where requests are dense', () => {
    const size = { min: 2, max: 11 }
    // Far apart: each is as wide as a candle gets.
    expect(
      placeCandles(
        [
          [0, 2],
          [20, 28],
          [100, 400],
        ],
        size,
      ),
    ).toEqual([
      { left: 0, width: 11 },
      { left: 20, width: 11 },
      { left: 100, width: 11 },
    ])
    // One after the other, a few px apart: none moves, each ends before the next starts.
    expect(
      placeCandles(
        [
          [0, 3],
          [4, 7],
          [8, 9],
          [9, 30],
        ],
        size,
      ),
    ).toEqual([
      { left: 0, width: 3 },
      { left: 4, width: 3 },
      { left: 8, width: 2 },
      { left: 9, width: 11 },
    ])
    // A long dense run stays in order and in place.
    const run = placeCandles(
      Array.from({ length: 500 }, (_, i) => [i * 2.6, i * 2.6 + 2] as [number, number]),
      size,
    )
    expect(run.every((c, i) => c.left === i * 2.6 && c.width === (i === 499 ? 11 : 2))).toBe(true)
    expect(placeCandles([], size)).toEqual([])
  })

  it('stands requests that run together side by side', () => {
    const size = { min: 2, max: 11 }
    // Three start on the same px while the first still runs: the later ones stand beside it.
    expect(
      placeCandles(
        [
          [10, 300],
          [10, 300],
          [11, 40],
        ],
        size,
      ),
    ).toEqual([
      { left: 10, width: 2 },
      { left: 13, width: 2 },
      { left: 16, width: 11 },
    ])
    // A crowd does not push a candle more than 11 px off its place: it overlaps instead.
    const crowd = placeCandles(
      Array.from({ length: 6 }, () => [0, 100] as [number, number]),
      size,
    )
    expect(crowd.map((c) => c.left)).toEqual([0, 3, 6, 9, 0, 3])
  })

  it('rounds the top of the token axis up', () => {
    expect([1, 7, 100, 101, 26_883, 42_582, 500_000].map(niceCeil)).toEqual([1, 8, 100, 150, 30_000, 50_000, 500_000])
    expect([0, -5, NaN, Infinity].map(niceCeil)).toEqual([1, 1, 1, 1])
  })
})

describe('window arithmetic', () => {
  const domain: TimeRange = [1000, 2000]

  it('clamps a range into the domain, keeping its length', () => {
    expect(clampRange([900, 1100], domain)).toEqual([1000, 1200])
    expect(clampRange([1900, 2300], domain)).toEqual([1600, 2000])
    expect(clampRange([0, 5000], domain)).toEqual(domain)
    expect(clampRange([1500, 1400], domain)).toEqual([1400, 1500])
    expect(clampRange([1500, 1500], domain)).toEqual([1500, 1501])
  })

  it('zooms around an anchor that stays in place', () => {
    expect(zoomRange(domain, domain, 0.5, 1250)).toEqual([1125, 1625])
    expect(zoomRange([1125, 1625], domain, 2, 1250)).toEqual(domain)
    expect(zoomRange(domain, domain, 4, 1500)).toEqual(domain)
  })

  it('pans without changing the length and stops at the edges', () => {
    expect(panRange([1100, 1300], domain, 100)).toEqual([1200, 1400])
    expect(panRange([1100, 1300], domain, -500)).toEqual([1000, 1200])
    expect(isFullRange(panRange(domain, domain, 300), domain)).toBe(true)
    expect(isFullRange([1000, 1999], domain)).toBe(false)
  })

  it('places round ticks and formats their offsets', () => {
    expect(ticks([1000, 2000], 1000, 5)).toEqual({ step: 200, at: [1000, 1200, 1400, 1600, 1800, 2000] })
    expect(ticks([1050, 1250], 1000, 4).at).toEqual([1050, 1100, 1150, 1200, 1250])
    expect(ticks([5, 5], 0).at).toEqual([])
    // Above a second the steps are the ones a clock is read in, not 1m 40s.
    expect(ticks([0, 904_000], 0, 9).step).toBe(120_000)
    expect(ticks([0, 3_600_000], 0, 8).step).toBe(600_000)
    expect(ticks([0, 40 * 86_400_000], 0, 8).step).toBe(5 * 86_400_000)
    expect(formatOffset(250, 50)).toBe('250 ms')
    expect(formatOffset(1250, 50)).toBe('1.25 s')
    expect(formatOffset(12_000, 2000)).toBe('12 s')
    expect(formatOffset(119_600, 1000)).toBe('2m 00s')
    expect(formatOffset(7_200_000, 600_000)).toBe('2h 00m 00s')
  })
})
