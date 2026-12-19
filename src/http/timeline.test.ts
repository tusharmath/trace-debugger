import { describe, expect, it } from 'vitest'
import { analyseCache, cacheStats, summariseCache } from './cache'
import { EMPTY_FILTERS, filterByRange, filterExchanges } from './filter'
import type { Exchange } from './format'
import { groupExchanges } from './group'
import { fixture } from './testing'
import {
  buildTimeline,
  cacheWave,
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
    const grouping = groupExchanges([call(0, 0, 100, usage), call(1, 400, 100, usage, 'b'), call(2, 900, 100, usage, 'b')])
    const model = buildTimeline(grouping, filterExchanges(grouping, { ...EMPTY_FILTERS, group: 'g2' }))
    expect(model.tracks.map((t) => t.id)).toEqual(['g2'])
    expect(model.bars.map((b) => [b.item.exchange.index, b.track])).toEqual([[1, 0], [2, 0]])
    expect(model.domain).toEqual([T0 + 400, T0 + 1000])
    expect(buildTimeline(grouping, [])).toMatchObject({ bars: [], tracks: [], domain: [0, 1] })
  })
})

describe('cache wave', () => {
  it('holds the last level between calls and sums calls that overlap', () => {
    const { points, peak } = cacheWave([
      { start: 0, end: 100, read: 80, write: 10, prompt: 100 },
      { start: 200, end: 400, read: 0, write: 0, prompt: 50 },
      { start: 300, end: 400, read: 20, write: 0, prompt: 20 },
    ])
    expect(peak).toBe(100)
    const at = (t: number) => points.find((p, i) => p.t <= t && (points[i + 1]?.t ?? Infinity) >= t)
    expect(at(50)).toMatchObject({ read: 80, cached: 90, prompt: 100 })
    // Idle between calls: the level of the last call holds.
    expect(at(150)).toMatchObject({ read: 80, cached: 90, prompt: 100 })
    expect(at(250)).toMatchObject({ read: 0, cached: 0, prompt: 50 })
    expect(at(350)).toMatchObject({ read: 20, cached: 20, prompt: 70 })
    expect(points.every((p, i) => i === 0 || p.t >= points[i - 1].t)).toBe(true)
  })

  it('draws a single call and ignores calls without a prompt', () => {
    expect(cacheWave([{ start: 5, end: 5, read: 1, write: 0, prompt: 2 }]).points).toHaveLength(2)
    expect(cacheWave([{ start: 0, end: 10, read: 0, write: 0, prompt: 0 }])).toEqual({ points: [], peak: 0 })
    expect(cacheWave([])).toEqual({ points: [], peak: 0 })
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
    expect(formatOffset(250, 50)).toBe('250 ms')
    expect(formatOffset(1250, 50)).toBe('1.25 s')
    expect(formatOffset(12_000, 2000)).toBe('12 s')
    expect(formatOffset(119_600, 1000)).toBe('2m 00s')
  })
})
