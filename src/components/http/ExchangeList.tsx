import { useDeferredValue, useEffect, useMemo, useRef } from 'react'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { CacheResult } from '@/http/cache'
import { OUTCOMES, type Outcome } from '@/http/format'
import { filterExchanges, type ExchangeFilters } from '@/http/filter'
import { formatBytes, formatMs, parseUrl, ttfb } from '@/http/exchange'
import type { Grouping } from '@/http/group'
import type { TimeRange } from '@/http/timeline'
import { VENDOR_LABELS, type Vendor } from '@/http/vendors'
import { OutcomeBadge, StatusBadge, VendorMark } from './badges'
import { CacheCell } from './CacheBar'

const VENDORS: (Vendor | 'other')[] = ['anthropic', 'openai-responses', 'openai-chat', 'gemini', 'other']
const VENDOR_SHORT: Record<Vendor | 'other', string> = {
  anthropic: 'anthropic',
  'openai-responses': 'responses',
  'openai-chat': 'chat',
  gemini: 'gemini',
  other: 'other',
}

interface ExchangeListProps {
  grouping: Grouping
  filters: ExchangeFilters
  onFilters: (f: ExchangeFilters) => void
  /** The timeline's window; only exchanges that overlap it are listed. */
  range: TimeRange | null
  onRange: (range: TimeRange | null) => void
  cache: Map<number, CacheResult>
  selected: number | null
  onSelect: (index: number) => void
}

const COLUMNS = 'grid-cols-[1.75rem_2.75rem_minmax(0,1fr)_2.25rem_4.25rem_3.75rem_3.75rem_3.75rem_4rem]'

export function ExchangeList({
  grouping,
  filters,
  onFilters,
  range,
  onRange,
  cache,
  selected,
  onSelect,
}: ExchangeListProps) {
  const hosts = useMemo(
    () => [...new Set(grouping.ordered.map((a) => parseUrl(a.exchange.url).host))].sort(),
    [grouping],
  )
  // The window changes on every frame of a timeline drag; the list follows when it can.
  const window = useDeferredValue(range)
  const visible = useMemo(() => filterExchanges(grouping, filters, window), [grouping, filters, window])
  const list = useRef<HTMLDivElement>(null)
  // Keep a row picked on the timeline in sight.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  const outcomeCounts = useMemo(() => {
    const counts = new Map<Outcome, number>()
    for (const a of grouping.ordered) counts.set(a.exchange.outcome, (counts.get(a.exchange.outcome) ?? 0) + 1)
    return counts
  }, [grouping])
  const groupLabel = (index: number) => grouping.groupOf.get(index) ?? null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col gap-1 border-b border-border p-1.5">
        <div className="flex items-center gap-1">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-1.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filters.query}
              onChange={(e) => onFilters({ ...filters, query: e.target.value })}
              placeholder="Filter URL, model, error…"
              className="h-6 rounded-none pl-6 font-mono text-[11px]"
            />
          </div>
          <select
            aria-label="Host"
            value={filters.host}
            onChange={(e) => onFilters({ ...filters, host: e.target.value })}
            className="h-6 max-w-40 border border-border bg-background px-1 font-mono text-[11px]"
          >
            <option value="">all hosts</option>
            {hosts.map((h) => (
              <option key={h} value={h}>
                {h || '(none)'}
              </option>
            ))}
          </select>
          <select
            aria-label="Conversation"
            value={filters.group}
            onChange={(e) => onFilters({ ...filters, group: e.target.value })}
            className="h-6 max-w-48 border border-border bg-background px-1 font-mono text-[11px]"
          >
            <option value="">all conversations</option>
            {grouping.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.id} · {g.exchanges.length} call{g.exchanges.length > 1 ? 's' : ''} · {g.label}
              </option>
            ))}
            <option value="ungrouped">ungrouped ({grouping.ungrouped.length})</option>
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <ToggleGroup
            type="multiple"
            value={filters.vendors}
            onValueChange={(v) => onFilters({ ...filters, vendors: v })}
            className="gap-0 rounded-none"
          >
            {VENDORS.map((v) => (
              <ToggleGroupItem
                key={v}
                value={v}
                title={v === 'other' ? 'Non-model calls and unknown formats' : VENDOR_LABELS[v]}
                className="h-5 rounded-none border border-border px-1.5 font-mono text-[10px]"
              >
                {VENDOR_SHORT[v]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <ToggleGroup
            type="multiple"
            value={filters.outcomes}
            onValueChange={(v) => onFilters({ ...filters, outcomes: v })}
            className="gap-0 rounded-none"
          >
            {OUTCOMES.map((o) => (
              <ToggleGroupItem
                key={o}
                value={o}
                className="h-5 rounded-none border border-border px-1.5 font-mono text-[10px]"
              >
                {o}
                {outcomeCounts.get(o) ? <span className="text-muted-foreground"> {outcomeCounts.get(o)}</span> : null}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {range && (
            <Button
              variant="ghost"
              size="xs"
              className="ml-auto h-5 rounded-none px-1.5 font-mono text-[10px]"
              title="Only exchanges in the timeline's window are listed. Click to show the whole trace."
              onClick={() => onRange(null)}
            >
              in window
              <X />
            </Button>
          )}
          <span className={cn('font-mono text-[10px] text-muted-foreground', !range && 'ml-auto')}>
            {visible.length}/{grouping.ordered.length}
          </span>
        </div>
      </div>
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
        {visible.length === 0 && (
          <div className="p-4 text-center text-xs text-muted-foreground">No exchanges match.</div>
        )}
        {visible.map(({ exchange, call }) => {
          const { host, pathAndQuery } = parseUrl(exchange.url)
          const size = exchange.sizes.request + (exchange.sizes.response ?? 0)
          const group = groupLabel(exchange.index)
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
      </div>
    </div>
  )
}
