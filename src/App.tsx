import { useCallback, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { useDefaultLayout } from 'react-resizable-panels'
import { AlertTriangle, Bug, ChartNoAxesGantt, X } from 'lucide-react'
import { ExchangeDetail } from '@/components/http/ExchangeDetail'
import { ExchangeFilterBar } from '@/components/http/ExchangeFilterBar'
import { ExchangeList } from '@/components/http/ExchangeList'
import { Timeline } from '@/components/http/Timeline'
import { analyseCache, type CacheResult } from '@/http/cache'
import { EMPTY_FILTERS, filterExchanges, type ExchangeFilters } from '@/http/filter'
import { buildTimeline, isFullRange, MIN_SPAN, type TimeRange } from '@/http/timeline'
import { ExportRedacted } from '@/components/http/ExportRedacted'
import { TraceUploader } from '@/components/TraceUploader'
import { ThemeToggle } from '@/components/ThemeToggle'
import type { Exchange, TraceFile } from '@/http/format'
import { compareExchanges, groupExchanges } from '@/http/group'

function App() {
  const [trace, setTrace] = useState<TraceFile | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [filters, setFilters] = useState<ExchangeFilters>(EMPTY_FILTERS)
  const [showWarnings, setShowWarnings] = useState(false)
  /** The timeline's window; `null` shows the whole trace. */
  const [range, setRange] = useState<TimeRange | null>(null)
  const [showTimeline, setShowTimeline] = useState(true)
  /** Bumped on every load, so per-exchange view state never carries over to a new file. */
  const [loadId, setLoadId] = useState(0)

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: 'trace-debugger:http-split',
    storage: window.localStorage,
  })
  const timelineLayout = useDefaultLayout({
    id: 'trace-debugger:timeline-split',
    // One saved layout per set of panels, so hiding the timeline keeps its height.
    panelIds: showTimeline ? ['timeline', 'exchanges-and-detail'] : ['exchanges-and-detail'],
    storage: window.localStorage,
  })

  const onLoaded = useCallback((t: TraceFile) => {
    setTrace(t)
    setLoadId((n) => n + 1)
    // The first exchange to start, not the first in the file.
    const first = t.exchanges.reduce<Exchange | null>(
      (a, e) => (a === null || compareExchanges(e, a) < 0 ? e : a),
      null,
    )
    setSelected(first?.index ?? null)
    setFilters(EMPTY_FILTERS)
    setRange(null)
    setShowWarnings(t.warnings.some((w) => w.kind === 'missing-footer'))
  }, [])

  /** Bumped by every pick on the timeline, so the list unfolds the picked row even when it was selected already. */
  const [revealKey, setRevealKey] = useState(0)
  const selectOnTimeline = useCallback((index: number) => {
    setSelected(index)
    setRevealKey((n) => n + 1)
  }, [])

  const grouping = useMemo(() => (trace ? groupExchanges(trace.exchanges) : null), [trace])
  /** The exchanges that pass the filters: what the timeline and the list show. */
  const matching = useMemo(() => (grouping ? filterExchanges(grouping, filters) : []), [grouping, filters])
  const timeline = useMemo(() => (grouping ? buildTimeline(grouping, matching) : null), [grouping, matching])
  /**
   * The window as shown. The time axis refits when the filters change, so the
   * window is trimmed to it, and dropped once it lies outside the axis.
   */
  const shownRange = useMemo(() => {
    if (!range || !timeline || timeline.bars.length === 0) return null
    const { domain } = timeline
    // Trim it to the axis; a window that only touches the axis, or lies outside it, is dropped.
    const fitted: TimeRange = [Math.max(range[0], domain[0]), Math.min(range[1], domain[1])]
    if (fitted[1] - fitted[0] < MIN_SPAN) return null
    return isFullRange(fitted, domain) ? null : fitted
  }, [range, timeline])
  const cache = useMemo(() => (grouping ? analyseCache(grouping) : new Map<number, CacheResult>()), [grouping])
  const current = grouping && selected !== null ? (grouping.byIndex.get(selected) ?? null) : null
  const groupsById = useMemo(() => new Map(grouping?.groups.map((g) => [g.id, g])), [grouping])
  const currentBranch = current ? grouping?.branchOf.get(current.exchange.index) : undefined
  const missingFooter = trace?.warnings.some((w) => w.kind === 'missing-footer') ?? false

  return (
    <TooltipProvider>
      <div className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground">
        <header className="sticky top-0 z-20 flex h-9 shrink-0 items-center gap-2 border-b border-border bg-background px-2">
          <Bug className="size-4 shrink-0" />
          <span className="shrink-0 text-xs font-semibold whitespace-nowrap">Trace Debugger</span>
          <Separator orientation="vertical" className="h-4" />
          {trace && grouping && (
            <>
              <Badge
                variant="outline"
                className="rounded-none px-1.5 py-0 font-mono text-[10px] font-normal"
                title="Where the trace was recorded"
              >
                {trace.header.host}
              </Badge>
              <Badge
                variant="outline"
                className="rounded-none px-1.5 py-0 font-mono text-[10px] font-normal"
                title="Forge version that recorded the trace"
              >
                forge {trace.header.forge_version}
              </Badge>
              {trace.header.redacted && (
                <Badge variant="secondary" className="rounded-none px-1.5 py-0 font-mono text-[10px] font-normal">
                  redacted
                </Badge>
              )}
              <span className="hidden truncate font-mono text-[10px] text-muted-foreground md:inline">
                {trace.fileName} · {trace.exchanges.length} exchanges · {grouping.groups.length} conversations ·{' '}
                {trace.header.started_at}
              </span>
              {trace.warnings.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 rounded-none px-1.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
                  onClick={() => setShowWarnings((v) => !v)}
                >
                  <AlertTriangle className="size-3" />
                  {trace.warnings.length} warning{trace.warnings.length > 1 ? 's' : ''}
                </Button>
              )}
            </>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {trace && trace.exchanges.length > 0 && (
              <Button
                variant={showTimeline ? 'secondary' : 'ghost'}
                size="sm"
                className="h-6 rounded-none px-1.5 font-mono text-[10px]"
                aria-pressed={showTimeline}
                onClick={() => {
                  // Without the timeline there is no way to see or clear its window.
                  if (showTimeline) setRange(null)
                  setShowTimeline(!showTimeline)
                }}
              >
                <ChartNoAxesGantt className="size-3" />
                Timeline
              </Button>
            )}
            {trace && <ExportRedacted trace={trace} />}
            <TraceUploader onLoaded={onLoaded} compact />
            <ThemeToggle />
          </div>
        </header>

        {trace && showWarnings && trace.warnings.length > 0 && (
          <div role="status" className="shrink-0 border-b border-border bg-amber-50 px-3 py-2 dark:bg-amber-950/30">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-semibold text-amber-800 dark:text-amber-200">
                {missingFooter ? 'Incomplete trace' : 'Warnings'} ({trace.warnings.length})
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="size-5 rounded-none"
                onClick={() => setShowWarnings(false)}
                aria-label="Hide warnings"
              >
                <X className="size-3" />
              </Button>
            </div>
            <div className="flex flex-col gap-0.5">
              {trace.warnings.map((w, i) => (
                <div key={i} className="font-mono text-[11px] text-amber-800 dark:text-amber-200">
                  {w.line !== undefined && (
                    <Badge variant="outline" className="mr-1.5 rounded-none px-1 font-mono text-[10px]">
                      L{w.line}
                    </Badge>
                  )}
                  {w.message}
                </div>
              ))}
            </div>
          </div>
        )}

        {!trace || !grouping ? (
          <main className="flex flex-col items-center px-4 pt-24">
            <TraceUploader onLoaded={onLoaded} />
          </main>
        ) : trace.exchanges.length === 0 ? (
          <main className="px-4 py-12 text-center text-xs text-muted-foreground">This trace has no exchanges.</main>
        ) : (
          <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ExchangeFilterBar
              grouping={grouping}
              filters={filters}
              onFilters={setFilters}
              matching={matching.length}
            />
            <ResizablePanelGroup
              orientation="vertical"
              defaultLayout={timelineLayout.defaultLayout}
              onLayoutChanged={timelineLayout.onLayoutChanged}
              className="min-h-0 flex-1"
            >
              {showTimeline && timeline && (
                <>
                  <ResizablePanel id="timeline" defaultSize="32%" minSize="12%" maxSize="70%" className="min-h-0">
                    <Timeline
                      key={loadId}
                      grouping={grouping}
                      model={timeline}
                      cache={cache}
                      range={shownRange}
                      onRange={setRange}
                      selected={selected}
                      onSelect={selectOnTimeline}
                    />
                  </ResizablePanel>
                  <ResizableHandle className="transition-colors hover:bg-primary/40 focus-visible:bg-primary/40 data-[resize-handle-state=drag]:bg-primary/60" />
                </>
              )}
              <ResizablePanel id="exchanges-and-detail" minSize="20%" className="min-h-0">
                <ResizablePanelGroup
                  orientation="horizontal"
                  defaultLayout={defaultLayout}
                  onLayoutChanged={onLayoutChanged}
                  className="h-full"
                >
                  <ResizablePanel id="exchanges" defaultSize="45%" minSize="25%" maxSize="75%" className="min-w-0">
                    <ExchangeList
                      key={loadId}
                      grouping={grouping}
                      items={matching}
                      range={shownRange}
                      onRange={setRange}
                      cache={cache}
                      selected={selected}
                      revealKey={revealKey}
                      onSelect={setSelected}
                    />
                  </ResizablePanel>
                  <ResizableHandle
                    withHandle
                    className="transition-colors hover:bg-primary/40 focus-visible:bg-primary/40 data-[resize-handle-state=drag]:bg-primary/60"
                  />
                  <ResizablePanel id="detail" defaultSize="55%" minSize="25%" className="min-w-0 overflow-y-auto">
                    {current ? (
                      <ExchangeDetail
                        key={`${loadId}:${current.exchange.index}`}
                        exchange={current.exchange}
                        call={current.call}
                        cache={cache.get(current.exchange.index)}
                        group={currentBranch ? groupsById.get(currentBranch.group) : undefined}
                        branch={currentBranch}
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                        Select an exchange.
                      </div>
                    )}
                  </ResizablePanel>
                </ResizablePanelGroup>
              </ResizablePanel>
            </ResizablePanelGroup>
          </main>
        )}
      </div>
    </TooltipProvider>
  )
}

export default App
