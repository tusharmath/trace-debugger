import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { formatTokens } from '@/lib/tokens'
import { cacheCandle, describeVerdict, summariseCache, type Candle, type CacheResult } from '@/http/cache'
import { formatMs, parseUrl } from '@/http/exchange'
import type { Grouping } from '@/http/group'
import {
  clampRange,
  formatOffset,
  isFullRange,
  MIN_SPAN,
  panRange,
  ticks,
  niceCeil,
  placeCandles,
  zoomRange,
  type TimelineBar,
  type TimelineModel,
  type TimeRange,
} from '@/http/timeline'
import type { Vendor } from '@/http/vendors'
import { CacheBar } from './CacheBar'
import { percent, verdictColor } from './cacheText'

/** Width of the track-label column, in px. */
const GUTTER = 112
/** Height of one lane of bars, in px. */
const LANE = 16
const OVERVIEW_HEIGHT = 44
/** The narrowest and the widest a candle is drawn, in px. */
const CANDLE_MIN = 2
const CANDLE_MAX = 11
const VENDOR_BAR: Record<Vendor | 'other', string> = {
  anthropic: 'bg-orange-500',
  'openai-responses': 'bg-emerald-600',
  'openai-chat': 'bg-teal-500',
  gemini: 'bg-sky-500',
  other: 'bg-zinc-400 dark:bg-zinc-500',
}

/** The share of the token axis a count takes, as a CSS height. */
function share(tokens: number, scale: number): string {
  return `${Math.min(100, (tokens / scale) * 100)}%`
}

/**
 * The token chart in small, over the whole trace: read (green), written
 * (amber) and uncached (red) tokens of every request. Memoized: nothing in
 * it changes while the window is dragged.
 */
const OverviewPillars = memo(function OverviewPillars({
  model,
  candles,
  scale,
}: {
  model: TimelineModel
  candles: Map<number, Candle>
  scale: number
}) {
  const full = model.domain[1] - model.domain[0]
  return (
    <>
      {model.bars.map((bar) => {
        const candle = candles.get(bar.item.exchange.index)
        if (!candle) return null
        return (
          <span
            key={bar.item.exchange.index}
            className="absolute bottom-0 flex min-h-px w-[2px] flex-col-reverse opacity-60"
            style={{ left: `${((bar.start - model.domain[0]) / full) * 100}%`, height: share(candle.prompt, scale) }}
          >
            {candle.verdict === null ? (
              <span className="flex-1 bg-zinc-500" />
            ) : (
              <>
                <span className="bg-emerald-500" style={{ flexGrow: candle.read }} />
                <span className="bg-amber-500" style={{ flexGrow: candle.write }} />
                <span className="bg-rose-500" style={{ flexGrow: candle.uncached }} />
              </>
            )}
          </span>
        )
      })}
    </>
  )
})

function failed(bar: TimelineBar): boolean {
  const { exchange } = bar.item
  return exchange.outcome !== 'complete' || (exchange.response?.status ?? 0) >= 400
}

/**
 * One request as a candle on the token axis. The solid body is what it read
 * from the cache. The thin wick above is the rest of its prompt: written to
 * the cache (amber), then uncached (red). A hollow red box is what it should
 * have read and did not: the mark of a miss. Memoized: the timeline
 * re-renders on every frame of a drag.
 */
const CandleShape = memo(function CandleShape({ candle, scale }: { candle: Candle; scale: number }) {
  const rest = candle.prompt - candle.read
  return (
    <>
      {candle.missed > 0 && (
        <span
          className="absolute inset-x-0 border border-red-500 bg-red-500/20"
          style={{ bottom: share(candle.read, scale), height: share(candle.missed, scale) }}
        />
      )}
      {rest > 0 && (
        <span
          className="absolute left-1/2 flex min-h-[2px] w-[3px] max-w-full -translate-x-1/2 flex-col-reverse"
          style={{ bottom: share(candle.read, scale), height: share(rest, scale) }}
        >
          {candle.verdict === null ? (
            <span className="flex-1 bg-zinc-400 dark:bg-zinc-500" />
          ) : (
            <>
              <span className="bg-amber-500" style={{ flexGrow: candle.write }} />
              <span className="bg-rose-500" style={{ flexGrow: candle.uncached }} />
            </>
          )}
        </span>
      )}
      {candle.read > 0 && (
        <span
          className="absolute inset-x-0 bottom-0 min-h-px bg-emerald-500"
          style={{ height: share(candle.read, scale) }}
        />
      )}
    </>
  )
})

function Tip({
  bar,
  result,
  group,
  origin,
}: {
  bar: TimelineBar
  result: CacheResult | undefined
  group: string | undefined
  origin: number
}) {
  const { exchange, call } = bar.item
  const { host, pathAndQuery } = parseUrl(exchange.url)
  const usage = call?.usage
  return (
    <>
      <div className="break-all">
        <span className="font-semibold">{exchange.method}</span> <span className="text-muted-foreground">{host}</span>
        {pathAndQuery}
      </div>
      {(call?.model || group) && (
        <div className="text-muted-foreground">{[call?.model, group].filter(Boolean).join(' · ')}</div>
      )}
      <div>
        +{formatOffset(bar.start - origin)} · ttfb{' '}
        {formatMs(bar.firstByte === null ? null : Math.round(bar.firstByte - bar.start))} · total{' '}
        {formatMs(exchange.duration_ms)}
      </div>
      <div className={failed(bar) ? 'text-red-700 dark:text-red-300' : 'text-muted-foreground'}>
        {exchange.response?.status ?? 'no response'} · {exchange.outcome}
      </div>
      {usage && (usage.input !== undefined || usage.output !== undefined) && (
        <div className="text-muted-foreground">
          {[
            usage.input !== undefined && `in ${formatTokens(usage.input)}`,
            usage.output !== undefined && `out ${formatTokens(usage.output)}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {call &&
        (result ? (
          <div className="mt-1 border-t border-border pt-1">
            <div className="flex items-center gap-1.5">
              <CacheBar stats={result.stats} className="w-16" />
              <span className={verdictColor(result)}>{percent(result.stats.hitRate)} from cache</span>
            </div>
            <div>
              read {formatTokens(result.stats.read)} · write {formatTokens(result.stats.write)} · uncached{' '}
              {formatTokens(result.stats.uncached)}
            </div>
            <div className={verdictColor(result)}>{describeVerdict(result)}</div>
          </div>
        ) : (
          <div className="mt-1 border-t border-border pt-1 text-muted-foreground">no cache counters in the reply</div>
        ))}
    </>
  )
}

interface MainDrag {
  kind: 'pan' | 'select'
  x: number
  view: TimeRange
  rect: DOMRect
  moved: boolean
  /** The bar under the pointer when the drag began; a click selects it. */
  index: number | null
  /** The range dragged out so far, when selecting. */
  selection: TimeRange | null
}

interface OverviewDrag {
  kind: 'new' | 'move' | 'left' | 'right'
  x: number
  t: number
  range: TimeRange
  rect: DOMRect
  moved: boolean
}

interface TimelineProps {
  grouping: Grouping
  /** Built from the exchanges that pass the filters. */
  model: TimelineModel
  cache: Map<number, CacheResult>
  /** The visible window; `null` shows the whole trace. */
  range: TimeRange | null
  onRange: (range: TimeRange | null) => void
  selected: number | null
  onSelect: (index: number) => void
}

export function Timeline({ grouping, model, cache, range, onRange, selected, onSelect }: TimelineProps) {
  const { domain } = model
  const full = domain[1] - domain[0]
  const view = useMemo(() => (range ? clampRange(range, domain) : domain), [range, domain])
  const span = view[1] - view[0]

  const rootRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const plotRef = useRef<HTMLDivElement>(null)
  const overviewRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const cursorLabelRef = useRef<HTMLSpanElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const mainDrag = useRef<MainDrag | null>(null)
  const overviewDrag = useRef<OverviewDrag | null>(null)
  const [plotWidth, setPlotWidth] = useState(0)
  const [hover, setHover] = useState<number | null>(null)
  /** The range being dragged out on the ruler (or with shift), before it becomes the window. */
  const [selection, setSelection] = useState<TimeRange | null>(null)

  /** Nothing to draw: the plot is not mounted, so there is nothing to observe or listen on. */
  const empty = model.bars.length === 0

  /** The window waiting for the next frame: a drag or a wheel sends many per frame. */
  const pending = useRef<{ frame: number; range: TimeRange | null } | null>(null)
  /** What the native wheel listener reads; it is attached once. */
  const live = useRef({ view, domain })
  useLayoutEffect(() => {
    // A window still waiting for its frame is newer than the one just rendered.
    if (!pending.current || live.current.domain !== domain) live.current = { view, domain }
  })

  const apply = useCallback(
    (next: TimeRange) => {
      const clamped = clampRange(next, domain)
      // Later events in this frame build on this window, not on the one last rendered.
      live.current = { view: clamped, domain }
      const range = isFullRange(clamped, domain) ? null : clamped
      if (pending.current) {
        pending.current.range = range
        return
      }
      const frame = requestAnimationFrame(() => {
        const latest = pending.current
        pending.current = null
        if (latest) onRange(latest.range)
      })
      pending.current = { frame, range }
    },
    [domain, onRange],
  )
  const applyRef = useRef(apply)
  useLayoutEffect(() => {
    applyRef.current = apply
  })
  useEffect(
    () => () => {
      if (pending.current) cancelAnimationFrame(pending.current.frame)
    },
    [],
  )
  /** Set the window at once, dropping any change still waiting for its frame. */
  const reset = (next: TimeRange | null) => {
    if (pending.current) cancelAnimationFrame(pending.current.frame)
    pending.current = null
    onRange(next)
  }

  useLayoutEffect(() => {
    const plot = plotRef.current
    if (!plot) return
    setPlotWidth(plot.clientWidth)
    const observer = new ResizeObserver(() => setPlotWidth(plot.clientWidth))
    observer.observe(plot)
    return () => observer.disconnect()
  }, [empty])

  // Wheel: sideways pans; with ctrl/cmd (or a pinch), or over the overview, it zooms.
  // A native listener, because React's wheel handler is passive and cannot stop the page zooming.
  useEffect(() => {
    const main = mainRef.current
    const overview = overviewRef.current
    if (!main || !overview) return
    const onWheel = (e: WheelEvent) => {
      const rect = plotRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const { view, domain } = live.current
      const apply = applyRef.current
      const length = view[1] - view[0]
      const overOverview = e.currentTarget === overview
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault()
        apply(panRange(view, domain, (e.deltaX / rect.width) * length))
      } else if (e.ctrlKey || e.metaKey || overOverview) {
        e.preventDefault()
        const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
        const anchor = overOverview ? (view[0] + view[1]) / 2 : view[0] + ratio * length
        apply(zoomRange(view, domain, Math.exp(Math.min(60, Math.max(-60, e.deltaY)) * 0.008), anchor))
      }
    }
    main.addEventListener('wheel', onWheel, { passive: false })
    overview.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      main.removeEventListener('wheel', onWheel)
      overview.removeEventListener('wheel', onWheel)
    }
  }, [empty])

  const inView = useMemo(() => model.bars.filter((b) => b.end >= view[0] && b.start <= view[1]), [model, view])
  const byTrack = useMemo(() => {
    const rows: TimelineBar[][] = model.tracks.map(() => [])
    for (const bar of inView) rows[bar.track].push(bar)
    return rows
  }, [model, inView])
  const summary = useMemo(
    () =>
      summariseCache(
        inView.map((b) => b.item),
        cache,
      ),
    [inView, cache],
  )
  /** Calls in the window that missed the cache, fully or partly. */
  const alerts = useMemo(
    () =>
      inView.filter((b) => {
        const verdict = cache.get(b.item.exchange.index)?.verdict
        return verdict === 'miss' || verdict === 'partial'
      }),
    [inView, cache],
  )
  /** Every model call that reports its prompt size, as a candle; and the top of the token axis. */
  const candles = useMemo(() => {
    const byIndex = new Map<number, Candle>()
    let peak = 0
    for (const bar of model.bars) {
      const candle = cacheCandle(bar.item.call, cache.get(bar.item.exchange.index))
      if (!candle) continue
      byIndex.set(bar.item.exchange.index, candle)
      peak = Math.max(peak, candle.prompt)
    }
    return { byIndex, scale: niceCeil(peak) }
  }, [model, cache])

  /** The window to build on in an event handler: the latest one, even if it is not rendered yet. */
  const latest = () => (live.current.domain === domain ? live.current.view : view)
  const zoomBy = (factor: number) => {
    const now = latest()
    apply(zoomRange(now, domain, factor, (now[0] + now[1]) / 2))
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const key = e.key.toLowerCase()
    if (key === 'w' || key === '+' || key === '=') zoomBy(0.5)
    else if (key === 's' || key === '-') zoomBy(2)
    else if (key === 'a' || key === 'arrowleft') apply(panRange(latest(), domain, -(latest()[1] - latest()[0]) * 0.2))
    else if (key === 'd' || key === 'arrowright') apply(panRange(latest(), domain, (latest()[1] - latest()[0]) * 0.2))
    else if (key === '0' || key === 'escape') reset(null)
    else return
    e.preventDefault()
  }

  const hideCursor = () => {
    if (cursorRef.current) cursorRef.current.style.display = 'none'
  }

  const onMainDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    const rect = plotRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || e.clientX < rect.left || e.clientX > rect.right) return
    const target = e.target as Element
    const bar = target.closest('[data-index]')
    mainDrag.current = {
      kind: e.shiftKey || target.closest('[data-ruler]') ? 'select' : 'pan',
      x: e.clientX,
      view: latest(),
      rect,
      moved: false,
      index: bar ? Number(bar.getAttribute('data-index')) : null,
      selection: null,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    rootRef.current?.focus({ preventScroll: true })
  }

  const onMainMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = mainDrag.current
    const rect = plotRef.current?.getBoundingClientRect()
    const cursor = cursorRef.current
    if (cursor && rect && rect.width > 0) {
      const inside = e.clientX >= rect.left && e.clientX <= rect.right
      cursor.style.display = inside ? 'block' : 'none'
      cursor.style.transform = `translateX(${e.clientX - rect.left}px)`
      if (cursorLabelRef.current) {
        cursorLabelRef.current.textContent = formatOffset(
          view[0] + ((e.clientX - rect.left) / rect.width) * span - domain[0],
          span / 100,
        )
      }
    }
    if (!drag) {
      const bar = (e.target as Element).closest('[data-index]')
      setHover(bar ? Number(bar.getAttribute('data-index')) : null)
      const tip = tipRef.current
      if (tip) {
        const below = e.clientY + 16 + tip.offsetHeight <= window.innerHeight
        tip.style.left = `${Math.max(4, Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8))}px`
        tip.style.top = `${below ? e.clientY + 16 : Math.max(4, e.clientY - tip.offsetHeight - 8)}px`
      }
      return
    }
    const dx = e.clientX - drag.x
    if (!drag.moved && Math.abs(dx) < 4) return
    drag.moved = true
    setHover(null)
    const length = drag.view[1] - drag.view[0]
    if (drag.kind === 'pan') {
      e.currentTarget.dataset.dragging = 'true'
      apply(panRange(drag.view, domain, -(dx / drag.rect.width) * length))
    } else {
      const at = (x: number) =>
        drag.view[0] +
        ((Math.min(drag.rect.right, Math.max(drag.rect.left, x)) - drag.rect.left) / drag.rect.width) * length
      drag.selection = [Math.min(at(drag.x), at(e.clientX)), Math.max(at(drag.x), at(e.clientX))]
      setSelection(drag.selection)
    }
  }

  const onMainUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = mainDrag.current
    mainDrag.current = null
    delete e.currentTarget.dataset.dragging
    if (!drag) return
    if (!drag.moved) {
      if (drag.index !== null) onSelect(drag.index)
    } else if (drag.kind === 'select' && drag.selection && drag.selection[1] - drag.selection[0] >= MIN_SPAN) {
      apply(drag.selection)
    }
    setSelection(null)
  }

  const onOverviewDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const t = domain[0] + ((e.clientX - rect.left) / rect.width) * full
    // The two handles sit just outside the window, so any press inside it moves it.
    const edge = (e.target as Element).closest('[data-edge]')?.getAttribute('data-edge')
    const kind: OverviewDrag['kind'] = !range
      ? 'new'
      : edge === 'left' || edge === 'right'
        ? edge
        : (e.target as Element).closest('[data-brush]') || (t >= view[0] && t <= view[1])
          ? 'move'
          : 'new'
    overviewDrag.current = { kind, x: e.clientX, t, range: latest(), rect, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
    rootRef.current?.focus({ preventScroll: true })
  }

  const onOverviewMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = overviewDrag.current
    if (!drag) return
    if (!drag.moved && Math.abs(e.clientX - drag.x) < 3) return
    drag.moved = true
    const ratio = Math.min(1, Math.max(0, (e.clientX - drag.rect.left) / drag.rect.width))
    const t = domain[0] + ratio * full
    if (drag.kind === 'new') apply([Math.min(drag.t, t), Math.max(drag.t, t)])
    else if (drag.kind === 'move') apply(panRange(drag.range, domain, t - drag.t))
    else if (drag.kind === 'left') apply([Math.min(t, drag.range[1] - MIN_SPAN), drag.range[1]])
    else apply([drag.range[0], Math.max(t, drag.range[0] + MIN_SPAN)])
  }

  const onOverviewUp = () => {
    const drag = overviewDrag.current
    overviewDrag.current = null
    // A click outside the window moves the window there.
    if (drag && !drag.moved && drag.kind === 'new' && range)
      apply(panRange(view, domain, drag.t - (view[0] + view[1]) / 2))
  }

  const nextAlert = () => {
    if (alerts.length === 0) return
    const at = alerts.findIndex((b) => b.item.exchange.index === selected)
    onSelect(alerts[(at + 1) % alerts.length].item.exchange.index)
  }

  /** Position in the window as a percentage, kept finite when zoomed far in. */
  const pct = (t: number) => ((Math.min(view[1] + span, Math.max(view[0] - span, t)) - view[0]) / span) * 100
  const overviewPct = (t: number) => ((t - domain[0]) / full) * 100
  const ruler = ticks(view, domain[0], Math.max(2, Math.floor(plotWidth / 90)))
  /** The candles of the requests in the window, with their place in the plot in px. */
  const withCandle = inView.flatMap((bar) => {
    const candle = candles.byIndex.get(bar.item.exchange.index)
    return candle ? [{ bar, candle }] : []
  })
  const placed = placeCandles(
    withCandle.map(({ bar }) => (pct(bar.start) / 100) * plotWidth),
    { min: CANDLE_MIN, max: CANDLE_MAX },
  )
    .map((place, i) => ({ ...place, index: withCandle[i].bar.item.exchange.index, candle: withCandle[i].candle }))
    // Only what is on screen: a request that began before the window has its candle left of it.
    .filter(({ left, width }) => left + width > 0 && left < plotWidth)
    // Tallest first, so a candle that shares its place with a taller one is drawn in front of it.
    .sort((a, b) => b.candle.prompt - a.candle.prompt)
  const hovered = hover === null ? undefined : model.bars.find((b) => b.item.exchange.index === hover)

  if (empty) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {model.untimed > 0 ? 'No exchange here has a readable start time.' : 'No exchanges match.'}
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label="Timeline"
      className="flex h-full min-h-0 flex-col outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <div className="flex h-7 shrink-0 items-center gap-1.5 overflow-hidden border-b border-border px-1.5 font-mono text-[10px]">
        <span className="shrink-0 whitespace-nowrap" title="The visible window, as offsets from the start of the trace">
          {formatOffset(view[0] - domain[0], span / 100)} – {formatOffset(view[1] - domain[0], span / 100)}
          <span className="text-muted-foreground"> · {formatMs(Math.round(span))}</span>
        </span>
        {summary.calls > 0 && (
          <>
            <Badge
              variant="outline"
              className="rounded-none px-1.5 py-0 font-mono text-[10px] font-normal"
              title={`${formatTokens(summary.read)} of ${formatTokens(summary.prompt)} prompt tokens were read from the cache, over ${summary.calls} model call${summary.calls > 1 ? 's' : ''} in the window`}
            >
              cache hit
              <span
                className={
                  summary.hitRate >= 0.5
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-amber-700 dark:text-amber-300'
                }
              >
                {percent(summary.hitRate)}
              </span>
            </Badge>
            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              <span className="size-2 bg-emerald-500" />
              read {formatTokens(summary.read)}
            </span>
            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              <span className="size-2 bg-amber-500" />
              write {formatTokens(summary.write)}
            </span>
            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              <span className="size-2 bg-rose-500" />
              uncached {formatTokens(summary.uncached)}
            </span>
            {alerts.length > 0 && (
              <Button
                variant="ghost"
                size="xs"
                className="h-5 rounded-none px-1.5 font-mono text-[10px] text-red-700 dark:text-red-300"
                title="Select the next call that missed the cache"
                onClick={nextAlert}
              >
                {[
                  summary.misses > 0 && `${summary.misses} miss${summary.misses > 1 ? 'es' : ''}`,
                  summary.partials > 0 && `${summary.partials} partial`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Button>
            )}
          </>
        )}
        <span className="ml-auto hidden truncate text-muted-foreground lg:inline">
          drag to pan · drag the ruler or shift-drag to zoom in · ⌘/ctrl-scroll to zoom · W A S D
        </span>
        <div className="ml-auto flex shrink-0 items-center lg:ml-0">
          <Button
            variant="ghost"
            size="icon-xs"
            className="rounded-none"
            title="Zoom in (W)"
            aria-label="Zoom in"
            onClick={() => zoomBy(0.5)}
          >
            <ZoomIn />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="rounded-none"
            title="Zoom out (S)"
            aria-label="Zoom out"
            disabled={!range}
            onClick={() => zoomBy(2)}
          >
            <ZoomOut />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="rounded-none"
            title="Show the whole trace (0)"
            aria-label="Show the whole trace"
            disabled={!range}
            onClick={() => reset(null)}
          >
            <Maximize2 />
          </Button>
        </div>
      </div>

      {/* Overview: the whole trace, with the window as a brush. */}
      <div className="flex shrink-0 border-b border-border bg-muted/30" style={{ height: OVERVIEW_HEIGHT }}>
        <div
          className="flex shrink-0 flex-col justify-center border-r border-border px-1.5 font-mono text-[10px] text-muted-foreground"
          style={{ width: GUTTER }}
        >
          <span>overview</span>
          <span>{formatMs(Math.round(full))}</span>
        </div>
        <div
          ref={overviewRef}
          className="relative min-w-0 flex-1 cursor-crosshair touch-none overflow-hidden select-none"
          onPointerDown={onOverviewDown}
          onPointerMove={onOverviewMove}
          onPointerUp={onOverviewUp}
          onPointerCancel={onOverviewUp}
          onDoubleClick={() => reset(null)}
          title="Drag to choose a window · drag the window to move it · double-click to reset"
        >
          <OverviewPillars model={model} candles={candles.byIndex} scale={candles.scale} />
          {model.bars.map((bar) => {
            const left = overviewPct(bar.start)
            return (
              <span
                key={bar.item.exchange.index}
                className={cn(
                  'absolute h-[2px] min-w-px',
                  failed(bar) ? 'bg-red-500' : VENDOR_BAR[bar.item.call?.vendor ?? 'other'],
                )}
                style={{
                  left: `${left}%`,
                  width: `${overviewPct(bar.end) - left}%`,
                  top:
                    3 + (model.tracks.length > 1 ? bar.track / (model.tracks.length - 1) : 0.5) * (OVERVIEW_HEIGHT - 9),
                }}
              />
            )
          })}
          {range && (
            <>
              <div
                className="absolute inset-y-0 left-0 bg-background/70"
                style={{ width: `${overviewPct(view[0])}%` }}
              />
              <div
                className="absolute inset-y-0 right-0 bg-background/70"
                style={{ width: `${100 - overviewPct(view[1])}%` }}
              />
              <div
                data-brush
                className="absolute inset-y-0 min-w-[6px] cursor-grab border-x-2 border-primary bg-primary/10"
                style={{ left: `${overviewPct(view[0])}%`, width: `${overviewPct(view[1]) - overviewPct(view[0])}%` }}
              >
                <span data-edge="left" className="absolute inset-y-0 -left-2 w-2 cursor-ew-resize" />
                <span data-edge="right" className="absolute inset-y-0 -right-2 w-2 cursor-ew-resize" />
              </div>
            </>
          )}
        </div>
      </div>

      {/* The window: ruler, token chart and one track per conversation. */}
      <div
        ref={mainRef}
        className="relative min-h-0 flex-1 cursor-grab touch-none select-none data-[dragging=true]:cursor-grabbing"
        onPointerDown={onMainDown}
        onPointerMove={onMainMove}
        onPointerUp={onMainUp}
        onPointerCancel={onMainUp}
        onPointerLeave={() => {
          setHover(null)
          hideCursor()
        }}
      >
        <div className="absolute inset-0 overflow-x-hidden overflow-y-auto">
          <div data-ruler className="sticky top-0 z-20 flex h-5 cursor-col-resize border-b border-border bg-background">
            <div className="shrink-0 border-r border-border" style={{ width: GUTTER }} />
            <div ref={plotRef} className="relative min-w-0 flex-1 overflow-hidden">
              {ruler.at.map((t) => (
                <span
                  key={t}
                  className="absolute top-0 h-full border-l border-border pl-1 font-mono text-[10px] leading-5 whitespace-nowrap text-muted-foreground"
                  style={{ left: `${pct(t)}%` }}
                >
                  {formatOffset(t - domain[0], ruler.step)}
                </span>
              ))}
            </div>
          </div>

          {/* Token chart: one candle per request, standing where the request starts. */}
          <div className="sticky top-5 z-20 flex h-16 border-b border-border bg-background">
            <div
              className="flex shrink-0 flex-col justify-between border-r border-border px-1.5 py-0.5 font-mono text-[10px]"
              style={{ width: GUTTER }}
              title={
                'Prompt tokens per request.\n' +
                'Solid green: read from the cache. Thin amber: written to the cache. Thin red: uncached.\n' +
                'Hollow red box: tokens the request should have read from the cache and did not (a miss).'
              }
            >
              <span className="text-right text-muted-foreground tabular-nums">
                {candles.byIndex.size > 0 ? formatTokens(candles.scale) : ''}
              </span>
              <span>
                prompt tokens
                <span className="block text-muted-foreground">per request</span>
              </span>
              <span className="text-right text-muted-foreground tabular-nums">0</span>
            </div>
            <div className="relative min-w-0 flex-1 overflow-hidden">
              <span className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border" />
              {placed.length > 0 && (
                <span className="pointer-events-none absolute top-1/2 left-1 font-mono text-[9px] leading-3 text-muted-foreground">
                  {formatTokens(candles.scale / 2)}
                </span>
              )}
              {placed.length === 0 && (
                <span className="absolute inset-0 flex items-center justify-center font-mono text-[10px] text-muted-foreground">
                  No request in view reports its tokens.
                </span>
              )}
              {placed.map(({ index, candle, left, width }) => (
                <span
                  key={index}
                  data-index={index}
                  className={cn(
                    'absolute inset-y-0 cursor-pointer',
                    // A miss stays on top of the candles around it.
                    candle.missed > 0 && 'z-[5]',
                    selected === index && 'z-10 bg-foreground/15 outline outline-1 outline-foreground/60',
                    hover === index && selected !== index && 'bg-foreground/10',
                  )}
                  style={{ left, width }}
                >
                  <CandleShape candle={candle} scale={candles.scale} />
                </span>
              ))}
            </div>
          </div>

          {model.tracks.map((track, i) => (
            <div key={track.id} className="flex border-b border-border" style={{ height: track.lanes * LANE + 4 }}>
              <div
                className="flex shrink-0 items-start gap-1 overflow-hidden border-r border-border px-1.5 pt-0.5 font-mono text-[10px]"
                style={{ width: GUTTER }}
                title={track.label}
              >
                <span
                  className={track.id === 'other' ? 'text-muted-foreground' : 'text-violet-600 dark:text-violet-400'}
                >
                  {track.id}
                </span>
                {track.id !== 'other' && <span className="truncate text-muted-foreground">{track.label}</span>}
              </div>
              <div className="relative min-w-0 flex-1 overflow-hidden">
                {byTrack[i].map((bar) => {
                  const { exchange, call } = bar.item
                  const result = cache.get(exchange.index)
                  const left = pct(bar.start)
                  const width = pct(bar.end) - left
                  // A share of the bar as drawn, which is clipped when it runs far out of the window.
                  const wait = width > 0 ? ((pct(bar.firstByte ?? bar.end) - left) / width) * 100 : 100
                  const color = VENDOR_BAR[call?.vendor ?? 'other']
                  return (
                    <div
                      key={exchange.index}
                      data-index={exchange.index}
                      className={cn(
                        'absolute flex h-3 min-w-[3px] cursor-pointer overflow-hidden',
                        failed(bar) && 'outline outline-1 outline-red-500',
                        selected === exchange.index && 'z-10 ring-2 ring-foreground',
                        hover === exchange.index && selected !== exchange.index && 'ring-1 ring-foreground/60',
                      )}
                      style={{ left: `${left}%`, width: `${width}%`, top: bar.lane * LANE + 2 }}
                    >
                      {/* Waiting for the first byte, then receiving the reply. */}
                      <span className={cn('h-full shrink-0 opacity-55', color)} style={{ width: `${wait}%` }} />
                      <span className={cn('h-full min-w-0 flex-1', color)} />
                      {(width / 100) * plotWidth > 70 && (
                        <span className="pointer-events-none absolute inset-x-1 top-0 truncate font-mono text-[9px] leading-3 text-white [text-shadow:0_0_2px_rgb(0_0_0/0.9)]">
                          {call?.model ?? parseUrl(exchange.url).host}
                        </span>
                      )}
                      {result?.stats.reported && (
                        <CacheBar
                          stats={result.stats}
                          className="pointer-events-none absolute inset-x-0 bottom-0 h-[3px]"
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
          {model.untimed > 0 && (
            <div className="px-1.5 py-1 font-mono text-[10px] text-muted-foreground">
              {model.untimed} exchange{model.untimed > 1 ? 's have' : ' has'} no readable start time and{' '}
              {model.untimed > 1 ? 'are' : 'is'} not shown.
            </div>
          )}
        </div>

        {/* Over the plot: grid lines, the range being dragged out, and the cursor. */}
        <div
          className="pointer-events-none absolute inset-y-0 z-30 overflow-hidden"
          style={{ left: GUTTER, width: plotWidth }}
        >
          {ruler.at.map((t) => (
            <span key={t} className="absolute inset-y-0 border-l border-border/60" style={{ left: `${pct(t)}%` }} />
          ))}
          {selection && (
            <div
              className="absolute inset-y-0 border-x border-primary bg-primary/15"
              style={{ left: `${pct(selection[0])}%`, width: `${pct(selection[1]) - pct(selection[0])}%` }}
            />
          )}
          <div ref={cursorRef} className="absolute inset-y-0 left-0 hidden border-l border-foreground/50">
            <span
              ref={cursorLabelRef}
              className="absolute top-0 left-0 bg-foreground px-1 font-mono text-[10px] leading-5 whitespace-nowrap text-background"
            />
          </div>
        </div>
      </div>

      <div
        ref={tipRef}
        className={cn(
          'pointer-events-none fixed z-50 max-w-sm border border-border bg-popover px-2 py-1.5 font-mono text-[11px] text-popover-foreground shadow-md',
          !hovered && 'hidden',
        )}
      >
        {hovered && (
          <Tip
            bar={hovered}
            result={cache.get(hovered.item.exchange.index)}
            group={grouping.groupOf.get(hovered.item.exchange.index)}
            origin={domain[0]}
          />
        )}
      </div>
    </div>
  )
}
