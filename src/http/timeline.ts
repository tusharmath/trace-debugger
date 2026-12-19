/**
 * The timeline model: every exchange as a bar on a shared time axis, packed
 * into lanes inside one track per conversation, plus the arithmetic for the
 * visible window (zoom, pan, clamp) and the ruler.
 */

import type { Exchange } from './format'
import type { AnalysedExchange, Grouping } from './group'

/** `[start, end]` in epoch milliseconds. */
export type TimeRange = [number, number]

export interface TimelineBar {
  item: AnalysedExchange
  start: number
  end: number
  /** When the first byte (or the headers) arrived; `null` when nothing came back. */
  firstByte: number | null
  track: number
  /** Row inside the track; bars in one lane never overlap. */
  lane: number
}

export interface TimelineTrack {
  /** A conversation group id, or `other` for calls outside conversations. */
  id: string
  label: string
  lanes: number
}

export interface TimelineModel {
  /** The whole trace, from the first start to the last end. */
  domain: TimeRange
  /** In start order. */
  bars: TimelineBar[]
  tracks: TimelineTrack[]
  /** Exchanges left out because their start time cannot be read. */
  untimed: number
}

/** When an exchange started and ended, or `null` when its start time cannot be read. */
export function exchangeSpan(exchange: Exchange): TimeRange | null {
  const start = Date.parse(exchange.started_at)
  if (!Number.isFinite(start)) return null
  const duration = Number.isFinite(exchange.duration_ms) ? Math.max(0, exchange.duration_ms) : 0
  return [start, start + duration]
}

export function overlaps(span: TimeRange, range: TimeRange): boolean {
  return span[1] >= range[0] && span[0] <= range[1]
}

/**
 * The timeline of `items` (in start order; by default every exchange). Only
 * tracks that hold a bar are kept, and the domain fits the bars.
 */
export function buildTimeline(grouping: Grouping, items: AnalysedExchange[] = grouping.ordered): TimelineModel {
  const tracks: TimelineTrack[] = grouping.groups.map((g) => ({ id: g.id, label: g.label, lanes: 0 }))
  const trackOf = new Map(tracks.map((t, i) => [t.id, i]))
  /** End time of the last bar in each lane, per track. */
  const laneEnds: number[][] = tracks.map(() => [])
  const bars: TimelineBar[] = []
  let untimed = 0
  let min = Infinity
  let max = -Infinity

  for (const item of items) {
    const span = exchangeSpan(item.exchange)
    if (!span) {
      untimed += 1
      continue
    }
    const group = grouping.groupOf.get(item.exchange.index)
    let track = group === undefined ? undefined : trackOf.get(group)
    if (track === undefined) {
      track = trackOf.get('other')
      if (track === undefined) {
        track = tracks.length
        tracks.push({ id: 'other', label: 'Other requests', lanes: 0 })
        trackOf.set('other', track)
        laneEnds.push([])
      }
    }
    const ends = laneEnds[track]
    // Bars arrive in start order, so the first lane that is free now is free for good.
    let lane = ends.findIndex((end) => end <= span[0])
    if (lane === -1) lane = ends.length
    ends[lane] = span[1]
    tracks[track].lanes = ends.length
    const first = item.exchange.first_byte_ms ?? item.exchange.headers_ms
    bars.push({
      item,
      start: span[0],
      end: span[1],
      firstByte:
        typeof first === 'number' && Number.isFinite(first) ? Math.min(span[1], span[0] + Math.max(0, first)) : null,
      track,
      lane,
    })
    min = Math.min(min, span[0])
    max = Math.max(max, span[1])
  }

  const domain: TimeRange = bars.length === 0 ? [0, 1] : [min, max > min ? max : min + 1]
  // Drop the tracks the items left empty, and renumber the rest.
  const kept = tracks.flatMap((track, i) => (track.lanes > 0 ? [i] : []))
  const renumbered = new Map(kept.map((from, to) => [from, to]))
  for (const bar of bars) bar.track = renumbered.get(bar.track)!
  return { domain, bars, tracks: kept.map((i) => tracks[i]), untimed }
}

/** The shortest window the timeline zooms to, in ms. */
export const MIN_SPAN = 1

/** Fit a range inside the domain, keeping its length where it can. */
export function clampRange(range: TimeRange, domain: TimeRange): TimeRange {
  const full = domain[1] - domain[0]
  const span = Math.min(full, Math.max(MIN_SPAN, Math.abs(range[1] - range[0])))
  const start = Math.min(Math.max(Math.min(range[0], range[1]), domain[0]), domain[1] - span)
  return [start, start + span]
}

/** Scale a range by `factor` (below 1 zooms in), keeping `anchor` at the same place on screen. */
export function zoomRange(range: TimeRange, domain: TimeRange, factor: number, anchor: number): TimeRange {
  const full = domain[1] - domain[0]
  const span = Math.min(full, Math.max(MIN_SPAN, (range[1] - range[0]) * factor))
  const ratio = range[1] > range[0] ? (anchor - range[0]) / (range[1] - range[0]) : 0.5
  const start = anchor - span * ratio
  return clampRange([start, start + span], domain)
}

/** Shift a range by `delta` ms without changing its length. */
export function panRange(range: TimeRange, domain: TimeRange, delta: number): TimeRange {
  return clampRange([range[0] + delta, range[1] + delta], domain)
}

/** True when the range shows the whole domain. */
export function isFullRange(range: TimeRange, domain: TimeRange): boolean {
  return range[0] <= domain[0] && range[1] >= domain[1]
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

/** Round tick steps, in ms: decimal below a second, then the steps a clock is read in. */
const TICK_STEPS = [
  ...[1, 2, 5, 10, 20, 50, 100, 200, 500],
  ...[1, 2, 5, 10, 15, 30].map((n) => n * SECOND),
  ...[1, 2, 5, 10, 15, 30].map((n) => n * MINUTE),
  ...[1, 2, 3, 6, 12, 24].map((n) => n * HOUR),
]

/** Ruler ticks for a range: round offsets from `origin`, about `target` of them. */
export function ticks(range: TimeRange, origin: number, target = 8): { step: number; at: number[] } {
  const span = range[1] - range[0]
  if (!(span > 0)) return { step: 1, at: [] }
  const raw = span / Math.max(1, target)
  const step = TICK_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / (24 * HOUR)) * 24 * HOUR
  const at: number[] = []
  for (let t = origin + Math.ceil((range[0] - origin) / step) * step; t <= range[1]; t += step) at.push(t)
  return { step, at }
}

/** A time offset for the ruler, with the precision its tick step needs. */
export function formatOffset(ms: number, step = 1): string {
  const rounded = Math.round(ms)
  if (Math.abs(rounded) < 1000 && step < 1000) return `${rounded} ms`
  const seconds = rounded / 1000
  if (step >= 1000 && Math.abs(seconds) >= 60) {
    const whole = Math.round(seconds)
    const minutes = Math.trunc(whole / 60)
    const rest = `${String(Math.abs(whole) % 60).padStart(2, '0')}s`
    if (Math.abs(minutes) < 60) return `${minutes}m ${rest}`
    return `${Math.trunc(minutes / 60)}h ${String(Math.abs(minutes) % 60).padStart(2, '0')}m ${rest}`
  }
  const decimals = step >= 1000 ? 0 : step >= 100 ? 1 : step >= 10 ? 2 : 3
  return `${seconds.toFixed(decimals)} s`
}

/** A model call's prompt on the time axis, for the cache wave. */
export interface WaveCall {
  start: number
  end: number
  read: number
  write: number
  prompt: number
}

/** A point of the cache wave: three stacked levels at a time. */
export interface WavePoint {
  t: number
  read: number
  /** Read plus written. */
  cached: number
  prompt: number
}

/**
 * The cache wave: at every moment, the prompt tokens of the calls in flight
 * (summed when calls overlap), split into read, written and uncached. With
 * no call in flight the last level holds, so the wave has no gaps. The
 * points come in pairs, the start and the end of one level.
 */
export function cacheWave(calls: WaveCall[]): { points: WavePoint[]; peak: number } {
  const events: { t: number; sign: 1 | -1; call: WaveCall }[] = []
  for (const call of calls) {
    if (!(call.prompt > 0) || !Number.isFinite(call.start) || !Number.isFinite(call.end)) continue
    events.push({ t: call.start, sign: 1, call }, { t: Math.max(call.end, call.start + 1), sign: -1, call })
  }
  events.sort((a, b) => a.t - b.t || a.sign - b.sign)
  const points: WavePoint[] = []
  let peak = 0
  let active = 0
  let sum = { read: 0, cached: 0, prompt: 0 }
  let held = sum
  for (let i = 0; i < events.length;) {
    const t = events[i].t
    for (; i < events.length && events[i].t === t; i++) {
      const { sign, call } = events[i]
      active += sign
      sum = {
        read: sum.read + sign * call.read,
        cached: sum.cached + sign * (call.read + call.write),
        prompt: sum.prompt + sign * call.prompt,
      }
    }
    if (active > 0) held = sum
    const next = events[i]?.t
    if (next === undefined) break
    points.push({ t, ...held }, { t: next, ...held })
    peak = Math.max(peak, held.prompt)
  }
  return { points, peak }
}
