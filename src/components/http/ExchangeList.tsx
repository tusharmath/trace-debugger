import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { ChevronDown, ChevronRight, FoldVertical, GitBranch, MessagesSquare, Waypoints, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import type { CacheResult } from '@/http/cache'
import { filterByRange } from '@/http/filter'
import { formatBytes, formatMs, parseUrl, ttfb } from '@/http/exchange'
import type { AnalysedExchange, Grouping } from '@/http/group'
import type { TimeRange } from '@/http/timeline'
import { buildTreeRows, describeBranch, reveal, type TreeRow } from '@/http/tree'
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
  /** Changes when the selection is made again elsewhere, so a folded row of the same exchange unfolds. */
  revealKey: number
  onSelect: (index: number) => void
}

const COLUMNS = 'grid-cols-[1.75rem_2.75rem_minmax(0,1fr)_2.25rem_4.25rem_3.75rem_3.75rem_3.75rem_4rem]'

/** Left padding per tree level, and the deepest level that still indents. */
const INDENT_PX = 12
const MAX_INDENT = 10
const indent = (depth: number) => ({ paddingLeft: 6 + Math.min(depth, MAX_INDENT) * INDENT_PX })

/** `g1` for a call of a conversation with one branch, `g1.2` to tell its branches apart. */
function conversationTag(grouping: Grouping, index: number): string | null {
  const branch = grouping.branchOf.get(index)
  if (!branch) return null
  const group = grouping.groups.find((g) => g.id === branch.group)
  return group && group.branches.length > 1 ? branch.id : branch.group
}

interface ExchangeRowProps {
  item: AnalysedExchange
  /** The conversation or branch to name on the row; the tree names it on the rows above instead. */
  tag: string | null
  /** Where the row sits in the tree; `null` in the flat list. */
  place: { depth: number; level: number } | null
  cache: CacheResult | undefined
  selected: boolean
  onSelect: (index: number) => void
}

function ExchangeRow({ item: { exchange, call }, tag, place, cache, selected, onSelect }: ExchangeRowProps) {
  const { host, pathAndQuery } = parseUrl(exchange.url)
  const size = exchange.sizes.request + (exchange.sizes.response ?? 0)
  return (
    <div
      role={place ? 'treeitem' : 'option'}
      aria-level={place?.level}
      aria-selected={selected}
      onClick={() => onSelect(exchange.index)}
      style={place ? indent(place.depth) : undefined}
      className={cn(
        'grid cursor-pointer items-center gap-x-1.5 border-b border-border px-1.5 py-1 text-xs',
        COLUMNS,
        selected ? 'bg-primary/10' : 'hover:bg-muted/50',
      )}
    >
      <VendorMark vendor={call?.vendor ?? null} />
      <span className="font-mono text-[11px]">{exchange.method}</span>
      <span className="min-w-0 truncate font-mono text-[11px]" title={exchange.url}>
        <span className="text-muted-foreground">{host}</span>
        {pathAndQuery}
        {call?.model && <span className="ml-1.5 text-muted-foreground">· {call.model}</span>}
        {tag && <span className="ml-1.5 text-violet-600 dark:text-violet-400">· {tag}</span>}
      </span>
      <StatusBadge status={exchange.response?.status} />
      <span>
        <OutcomeBadge outcome={exchange.outcome} />
      </span>
      <span className="text-right font-mono text-[11px] tabular-nums">{formatMs(ttfb(exchange))}</span>
      <span className="text-right font-mono text-[11px] tabular-nums">{formatMs(exchange.duration_ms)}</span>
      <CacheCell result={cache} />
      <span className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">{formatBytes(size)}</span>
    </div>
  )
}

interface NodeRowProps {
  row: Exclude<TreeRow, { type: 'exchange' }>
  onToggle: (key: string) => void
}

/** A conversation, a branch or the "other requests" row: click it to fold what is below. */
function NodeRow({ row, onToggle }: NodeRowProps) {
  let icon: ReactNode
  let name: ReactNode
  let text: string
  let title: string
  if (row.type === 'group') {
    const { group } = row
    const forks = group.branches.length - 1
    icon = <MessagesSquare className="size-3 shrink-0 text-violet-600 dark:text-violet-400" />
    name = <span className="shrink-0 text-violet-600 dark:text-violet-400">{group.id}</span>
    text = group.preview || group.label
    title = `${group.label}${forks > 0 ? ` · ${forks + 1} branches` : ''}`
  } else if (row.type === 'branch') {
    const { branch } = row
    const Icon = branch.kind === 'compaction' ? FoldVertical : branch.kind === 'edit' ? GitBranch : MessagesSquare
    icon = (
      <Icon
        className={cn(
          'size-3 shrink-0',
          branch.kind === 'root' ? 'text-muted-foreground' : 'text-amber-600 dark:text-amber-400',
        )}
      />
    )
    name = <span className="shrink-0 text-violet-600 dark:text-violet-400">{branch.id}</span>
    text = describeBranch(branch)
    title =
      branch.kind === 'compaction'
        ? 'Compaction: the request dropped or replaced earlier messages and kept later ones'
        : branch.kind === 'edit'
          ? 'Edit: the request kept the history up to a message and continued differently'
          : 'A thread of this conversation that continues none of the ones above'
  } else {
    icon = <Waypoints className="size-3 shrink-0 text-muted-foreground" />
    name = null
    text = 'Other requests'
    title = 'Exchanges that are not model calls'
  }
  const Chevron = row.open ? ChevronDown : ChevronRight
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    onToggle(row.key)
  }
  return (
    <div
      role="treeitem"
      aria-level={row.level}
      aria-expanded={row.open}
      aria-selected={false}
      tabIndex={0}
      title={title}
      onClick={() => onToggle(row.key)}
      onKeyDown={onKeyDown}
      style={indent(row.depth)}
      className={cn(
        'flex cursor-pointer items-center gap-1.5 border-b border-border py-1 pr-1.5 font-mono text-[11px] hover:bg-muted/50',
        row.depth === 0 && 'bg-muted/40',
      )}
    >
      <Chevron className="size-3 shrink-0 text-muted-foreground" />
      {icon}
      {name}
      <span className={cn('min-w-0 truncate', row.type === 'branch' && 'text-muted-foreground')}>{text}</span>
      <span className="ml-auto shrink-0 text-[10px] text-muted-foreground tabular-nums">
        {row.calls} {row.type === 'other' ? 'exchange' : 'call'}
        {row.calls === 1 ? '' : 's'}
      </span>
    </div>
  )
}

interface RowsProps {
  visible: AnalysedExchange[]
  grouping: Grouping
  /** The tree's folded rows; `null` lists the exchanges flat, in start order. */
  collapsed: ReadonlySet<string> | null
  onToggle: (key: string) => void
  cache: Map<number, CacheResult>
  selected: number | null
  onSelect: (index: number) => void
}

/** The rows, memoized: the list re-renders on every frame of a timeline drag, the rows only when they change. */
const Rows = memo(function Rows({ visible, grouping, collapsed, onToggle, cache, selected, onSelect }: RowsProps) {
  const tree = useMemo(
    () => (collapsed ? buildTreeRows(grouping, visible, collapsed) : null),
    [grouping, visible, collapsed],
  )
  if (visible.length === 0)
    return <div className="p-4 text-center text-xs text-muted-foreground">No exchanges match.</div>
  if (!tree) {
    return visible.map((item) => (
      <ExchangeRow
        key={item.exchange.index}
        item={item}
        tag={conversationTag(grouping, item.exchange.index)}
        place={null}
        cache={cache.get(item.exchange.index)}
        selected={selected === item.exchange.index}
        onSelect={onSelect}
      />
    ))
  }
  return tree.map((row) =>
    row.type === 'exchange' ? (
      <ExchangeRow
        key={row.key}
        item={row.item}
        tag={null}
        place={row}
        cache={cache.get(row.item.exchange.index)}
        selected={selected === row.item.exchange.index}
        onSelect={onSelect}
      />
    ) : (
      <NodeRow key={row.key} row={row} onToggle={onToggle} />
    ),
  )
})

export function ExchangeList({
  grouping,
  items,
  range,
  onRange,
  cache,
  selected,
  revealKey,
  onSelect,
}: ExchangeListProps) {
  // The window changes on every frame of a timeline drag; the list follows when it can.
  const deferredRange = useDeferredValue(range)
  const visible = useMemo(() => filterByRange(items, deferredRange), [items, deferredRange])
  const list = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<'tree' | 'time'>('tree')
  /** Keys of the tree rows that are folded. */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = useCallback((key: string) => {
    setCollapsed((keys) => {
      const next = new Set(keys)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }, [])
  // A selection (picked on the timeline, say) unfolds the rows above it; folding them again afterwards is allowed.
  const revealing = `${selected}:${revealKey}`
  const [revealed, setRevealed] = useState(revealing)
  if (revealed !== revealing) {
    setRevealed(revealing)
    if (selected !== null) setCollapsed(reveal(grouping, selected, collapsed))
  }
  // Keep a row picked on the timeline in sight.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, view, revealKey])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
        <ToggleGroup
          type="single"
          value={view}
          onValueChange={(v) => {
            if (v === 'tree' || v === 'time') setView(v)
          }}
          className="gap-0 rounded-none"
        >
          <ToggleGroupItem
            value="tree"
            title="Group the calls by conversation, with a branch where a history was edited or compacted"
            className="h-5 rounded-none border border-border px-1.5 font-mono text-[10px]"
          >
            tree
          </ToggleGroupItem>
          <ToggleGroupItem
            value="time"
            title="List every exchange in the order it started"
            className="h-5 rounded-none border border-border px-1.5 font-mono text-[10px]"
          >
            time
          </ToggleGroupItem>
        </ToggleGroup>
        {range && (
          <>
            <span className="ml-1">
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
          </>
        )}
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
      <div
        ref={list}
        role={view === 'tree' ? 'tree' : 'listbox'}
        aria-label="Exchanges"
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <Rows
          visible={visible}
          grouping={grouping}
          collapsed={view === 'tree' ? collapsed : null}
          onToggle={toggle}
          cache={cache}
          selected={selected}
          onSelect={onSelect}
        />
      </div>
    </div>
  )
}
