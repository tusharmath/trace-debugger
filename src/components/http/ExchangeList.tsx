import { memo, useDeferredValue, useEffect, useMemo, useRef } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { CacheResult } from '@/http/cache'
import { filterByRange } from '@/http/filter'
import { formatBytes, formatMs, parseUrl, ttfb } from '@/http/exchange'
import type { AnalysedExchange, Grouping } from '@/http/group'
import type { TimeRange } from '@/http/timeline'
import { OutcomeBadge, StatusBadge, VendorMark } from './badges'
import { CacheCell } from './CacheBar'

interface ExchangeListProps {
  grouping: Grouping
  /** The exchanges that pass the filters, in start order. */
  items: AnalysedExchange[]
  /** The timeline's window; only exchanges that overlap it are listed. */
  range: TimeRange | null
  onRange: (range: TimeRange | null) => void
  cache: Map<number, CacheResult>
  selected: number | null
  onSelect: (index: number) => void
}

const COLUMNS = 'grid-cols-[1.75rem_2.75rem_minmax(0,1fr)_2.25rem_4.25rem_3.75rem_3.75rem_3.75rem_4rem]'

interface RowsProps {
  visible: AnalysedExchange[]
  grouping: Grouping
  cache: Map<number, CacheResult>
  selected: number | null
  onSelect: (index: number) => void
}

/** The rows, memoized: the list re-renders on every frame of a timeline drag, the rows only when they change. */
const Rows = memo(function Rows({ visible, grouping, cache, selected, onSelect }: RowsProps) {
  return (
    <>
      {visible.length === 0 && <div className="p-4 text-center text-xs text-muted-foreground">No exchanges match.</div>}
      {visible.map(({ exchange, call }) => {
        const { host, pathAndQuery } = parseUrl(exchange.url)
        const size = exchange.sizes.request + (exchange.sizes.response ?? 0)
        const group = grouping.groupOf.get(exchange.index) ?? null
        return (
          <div
            key={exchange.index}
            role="option"
            aria-selected={selected === exchange.index}
            onClick={() => onSelect(exchange.index)}
            className={cn(
              'grid cursor-pointer items-center gap-x-1.5 border-b border-border px-1.5 py-1 text-xs',
              COLUMNS,
              selected === exchange.index ? 'bg-primary/10' : 'hover:bg-muted/50',
            )}
          >
            <VendorMark vendor={call?.vendor ?? null} />
            <span className="font-mono text-[11px]">{exchange.method}</span>
            <span className="min-w-0 truncate font-mono text-[11px]" title={exchange.url}>
              <span className="text-muted-foreground">{host}</span>
              {pathAndQuery}
              {call?.model && <span className="ml-1.5 text-muted-foreground">· {call.model}</span>}
              {group && <span className="ml-1.5 text-violet-600 dark:text-violet-400">· {group}</span>}
            </span>
            <StatusBadge status={exchange.response?.status} />
            <span>
              <OutcomeBadge outcome={exchange.outcome} />
            </span>
            <span className="text-right font-mono text-[11px] tabular-nums">{formatMs(ttfb(exchange))}</span>
            <span className="text-right font-mono text-[11px] tabular-nums">{formatMs(exchange.duration_ms)}</span>
            <CacheCell result={cache.get(exchange.index)} />
            <span className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
              {formatBytes(size)}
            </span>
          </div>
        )
      })}
    </>
  )
})

export function ExchangeList({ grouping, items, range, onRange, cache, selected, onSelect }: ExchangeListProps) {
  // The window changes on every frame of a timeline drag; the list follows when it can.
  const deferredRange = useDeferredValue(range)
  const visible = useMemo(() => filterByRange(items, deferredRange), [items, deferredRange])
  const list = useRef<HTMLDivElement>(null)
  // Keep a row picked on the timeline in sight.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {range && (
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          <span>
            {visible.length} of {items.length} in the timeline's window
          </span>
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto h-5 rounded-none px-1.5 font-mono text-[10px]"
            title="List every exchange that passes the filters"
            onClick={() => onRange(null)}
          >
            show all
            <X />
          </Button>
        </div>
      )}
      <div
        className={cn(
          'grid shrink-0 gap-x-1.5 border-b border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground',
          COLUMNS,
        )}
      >
        <span />
        <span>method</span>
        <span>host + path</span>
        <span>status</span>
        <span>outcome</span>
        <span className="text-right">ttfb</span>
        <span className="text-right">total</span>
        <span className="text-right" title="Share of the prompt read from the cache">
          cache
        </span>
        <span className="text-right">size</span>
      </div>
      <div ref={list} role="listbox" aria-label="Exchanges" className="min-h-0 flex-1 overflow-y-auto">
        <Rows visible={visible} grouping={grouping} cache={cache} selected={selected} onSelect={onSelect} />
      </div>
    </div>
  )
}
