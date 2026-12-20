import { useMemo } from 'react'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Search } from 'lucide-react'
import { OUTCOMES, type Outcome } from '@/http/format'
import type { ExchangeFilters } from '@/http/filter'
import { parseUrl } from '@/http/exchange'
import type { Grouping } from '@/http/group'
import { VENDOR_LABELS, type Vendor } from '@/http/vendors'

const VENDORS: (Vendor | 'other')[] = ['anthropic', 'openai-responses', 'openai-chat', 'gemini', 'other']
const VENDOR_SHORT: Record<Vendor | 'other', string> = {
  anthropic: 'anthropic',
  'openai-responses': 'responses',
  'openai-chat': 'chat',
  gemini: 'gemini',
  other: 'other',
}

interface ExchangeFilterBarProps {
  grouping: Grouping
  filters: ExchangeFilters
  onFilters: (f: ExchangeFilters) => void
  /** How many exchanges pass the filters. */
  matching: number
}

/** The filters for the whole view: they decide what the timeline and the list show. */
export function ExchangeFilterBar({ grouping, filters, onFilters, matching }: ExchangeFilterBarProps) {
  const hosts = useMemo(
    () => [...new Set(grouping.ordered.map((a) => parseUrl(a.exchange.url).host))].sort(),
    [grouping],
  )
  const outcomeCounts = useMemo(() => {
    const counts = new Map<Outcome, number>()
    for (const a of grouping.ordered) counts.set(a.exchange.outcome, (counts.get(a.exchange.outcome) ?? 0) + 1)
    return counts
  }, [grouping])

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border p-1.5">
      <div className="relative min-w-48 flex-1">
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
          <option key={g.id} value={g.id} title={g.label}>
            {g.id} · {g.exchanges.length} call{g.exchanges.length > 1 ? 's' : ''} · {g.preview || g.label}
          </option>
        ))}
        <option value="ungrouped">ungrouped ({grouping.ungrouped.length})</option>
      </select>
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
      <span className="ml-auto font-mono text-[10px] text-muted-foreground" title="Exchanges that pass the filters">
        {matching}/{grouping.ordered.length}
      </span>
    </div>
  )
}
