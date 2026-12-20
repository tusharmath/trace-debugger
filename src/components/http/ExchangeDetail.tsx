import { memo, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { JsonViewer } from '@/components/JsonViewer'
import { PlainText } from '@/components/MarkdownView'
import { ConversationTree } from '@/components/ConversationTree'
import { MessageInspector } from '@/components/MessageInspector'
import { buildConversation } from '@/lib/conversationTree'
import { buildBranchLocalOrdinals } from '@/lib/displayId'
import { describeVerdict, type CacheResult } from '@/http/cache'
import { formatBytes, formatMs, header, ttfb } from '@/http/exchange'
import type { Exchange, HeaderPair, RequestPart, ResponsePart } from '@/http/format'
import type { Branch, ConversationGroup } from '@/http/group'
import { sseEvents, type SseEvent } from '@/http/sse'
import { describeBranch } from '@/http/tree'
import { VENDOR_LABELS, type ModelCall } from '@/http/vendors'
import type { JsonValue, TraceMessage } from '@/types/trace'
import { OutcomeBadge, StatusBadge } from './badges'
import { CacheBar } from './CacheBar'
import { cacheTitle, percent, verdictColor } from './cacheText'

function Row({ name, value }: { name: string; value: React.ReactNode }) {
  return (
    <div className="flex gap-2 border-b border-border py-0.5 last:border-b-0">
      <span className="w-28 shrink-0 font-mono text-[11px] text-muted-foreground">{name}</span>
      <span className="min-w-0 break-all font-mono text-[11px]">{value}</span>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </div>
      {children}
    </div>
  )
}

function Headers({ headers }: { headers: HeaderPair[] }) {
  if (headers.length === 0) return <div className="text-xs text-muted-foreground">No headers.</div>
  return (
    <div className="border border-border px-2 py-1">
      {headers.map(([name, value], i) => (
        <Row
          key={i}
          name={name}
          value={value === '[removed]' ? <span className="text-amber-700 dark:text-amber-300">[removed]</span> : value}
        />
      ))}
    </div>
  )
}

/** One SSE event; its full text is only rendered once the row is opened. */
function SseEventRow({ event }: { event: SseEvent }) {
  const [open, setOpen] = useState(false)
  return (
    <details className="border-b border-border last:border-b-0" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="grid cursor-pointer grid-cols-[4rem_9rem_minmax(0,1fr)] gap-x-2 px-2 py-0.5 font-mono text-[11px] hover:bg-muted/40">
        <span className="text-right tabular-nums text-muted-foreground">{formatMs(event.offsetMs)}</span>
        <span className="truncate">{event.event}</span>
        <span className="truncate text-muted-foreground">{event.data.slice(0, 200)}</span>
      </summary>
      {open && (
        <div className="p-1">
          <PlainText text={event.raw} />
        </div>
      )}
    </details>
  )
}

/** A body: JSON tree, SSE events, text, or `body_meta` when not stored. */
function Body({ part, label }: { part: RequestPart | ResponsePart; label: string }) {
  const contentType = header(part.headers, 'content-type') ?? ''
  const events = useMemo(() => {
    if (!contentType.toLowerCase().startsWith('text/event-stream') || typeof part.body !== 'string') return null
    return sseEvents(part.body, 'events' in part ? part.events : undefined)
  }, [part, contentType])

  if (part.body_meta) {
    return (
      <div className="border border-border px-2 py-1">
        <div className="mb-1 text-xs text-muted-foreground">
          Body not stored: only JSON, SSE and text bodies are kept, up to 32 MiB.
        </div>
        <Row name="content-type" value={part.body_meta.content_type || '—'} />
        <Row name="size" value={`${part.body_meta.size.toLocaleString()} bytes`} />
        <Row name="sha256" value={part.body_meta.sha256} />
      </div>
    )
  }
  if (part.body === undefined) return <div className="text-xs text-muted-foreground">No body.</div>
  if (events) {
    return (
      <div className="border border-border">
        <div className="grid grid-cols-[4rem_9rem_minmax(0,1fr)] gap-x-2 border-b border-border bg-muted/40 px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
          <span className="text-right">at</span>
          <span>event</span>
          <span>data</span>
        </div>
        {events.map((e, i) => (
          <SseEventRow key={i} event={e} />
        ))}
      </div>
    )
  }
  if (typeof part.body === 'string') return <PlainText text={part.body} />
  return <JsonViewer value={part.body as JsonValue} label={label} />
}

/** What was sent on the wire: the request's headers and body. */
function RequestView({ exchange }: { exchange: Exchange }) {
  return (
    <div>
      <Section title="Headers">
        <Headers headers={exchange.request.headers} />
      </Section>
      <Section title="Body">
        <Body part={exchange.request} label="request body" />
      </Section>
    </div>
  )
}

/**
 * What came back: the model's reply when the exchange is a model call, then
 * the response's headers and body as they arrived on the wire.
 */
function ResponseView({
  exchange,
  call,
  ordinals,
}: {
  exchange: Exchange
  call: ModelCall | null
  ordinals?: ReadonlyMap<string, number>
}) {
  return (
    <div>
      {call?.replyNote && (
        <div className="mb-3 border border-amber-300 bg-amber-50/60 px-2 py-1 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          {call.replyNote}
        </div>
      )}
      {call?.reply && (
        <Section title="Reply">
          <div className="border border-border">
            <MessageInspector message={call.reply} displayOrdinals={ordinals} />
          </div>
        </Section>
      )}
      {exchange.response ? (
        <>
          <Section title="Headers">
            <Headers headers={exchange.response.headers} />
          </Section>
          <Section title="Body">
            <Body part={exchange.response} label="response body" />
          </Section>
        </>
      ) : (
        // A model call already says why there is no response in its reply note.
        !call?.replyNote && (
          <div className="text-xs text-muted-foreground">
            No response: the request failed before response headers arrived.
          </div>
        )
      )}
    </div>
  )
}

/**
 * Display ordinals for a call's messages, numbered through the reply so the
 * reply keeps the number that follows the last request message.
 */
function callOrdinals(call: ModelCall): Map<string, number> {
  const messages: TraceMessage[] = call.reply ? [...call.messages, call.reply] : call.messages
  const byId = new Map(messages.map((m) => [m.id, m]))
  return buildBranchLocalOrdinals(buildConversation(messages[0]?.conversationId ?? 'call', messages, byId).roots)
}

/** The messages the request sent, rendered with the conversation tree. The reply lives in the Response tab. */
function MessagesView({ call, ordinals }: { call: ModelCall; ordinals: ReadonlyMap<string, number> }) {
  const conversation = useMemo(() => {
    const byId = new Map(call.messages.map((m) => [m.id, m]))
    return buildConversation(call.messages[0]?.conversationId ?? 'call', call.messages, byId)
  }, [call])
  const [selectedId, setSelectedId] = useState<string | null>(call.messages.at(-1)?.id ?? null)
  const selected = conversation.messages.find((m) => m.id === selectedId) ?? null

  if (call.messages.length === 0) {
    return <div className="text-xs text-muted-foreground">The request sends no messages.</div>
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="max-h-[45vh] overflow-y-auto border border-border">
        <ConversationTree conversation={conversation} selectedId={selectedId} onSelect={setSelectedId} />
      </div>
      <div className="border border-border">
        <MessageInspector message={selected} displayOrdinals={ordinals} />
      </div>
    </div>
  )
}

function ToolsView({ call }: { call: ModelCall }) {
  if (call.tools.length === 0) return <div className="text-xs text-muted-foreground">The request offers no tools.</div>
  return (
    <div className="border border-border">
      {call.tools.map((t, i) => (
        <details key={i} className="border-b border-border last:border-b-0">
          <summary className="cursor-pointer px-2 py-1 font-mono text-[11px] hover:bg-muted/40">
            {t.name}
            {t.description && (
              <span className="ml-2 text-muted-foreground">{t.description.split('\n')[0].slice(0, 120)}</span>
            )}
          </summary>
          <div className="p-1">
            {t.parameters !== undefined ? (
              <JsonViewer value={t.parameters} label="parameters" />
            ) : (
              <span className="text-xs text-muted-foreground">No parameters.</span>
            )}
          </div>
        </details>
      ))}
    </div>
  )
}

/** Memoized: the app re-renders on every frame of a timeline drag, and a reply is costly to render. */
export const ExchangeDetail = memo(function ExchangeDetail({
  exchange,
  call,
  cache,
  group,
  branch,
}: {
  exchange: Exchange
  call: ModelCall | null
  cache?: CacheResult
  /** The conversation the call belongs to, and its branch in it. */
  group?: ConversationGroup
  branch?: Branch
}) {
  const usage = call?.usage
  const ordinals = useMemo(() => (call ? callOrdinals(call) : undefined), [call])
  return (
    <div className="px-3 py-2">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs font-medium">{exchange.method}</span>
        <span className="min-w-0 break-all font-mono text-xs">{exchange.url}</span>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <StatusBadge status={exchange.response?.status} />
        <OutcomeBadge outcome={exchange.outcome} />
        {call && (
          <Badge variant="secondary" className="rounded-none px-1 py-0 font-mono text-[10px] font-normal">
            {VENDOR_LABELS[call.vendor]}
            {call.streamed ? ' · streamed' : ''}
          </Badge>
        )}
        <span className="ml-auto font-mono text-[10px] text-muted-foreground">line {exchange.line}</span>
      </div>
      {exchange.error && (
        <div className="mb-2 border border-red-200 bg-red-50/60 px-2 py-1 font-mono text-[11px] text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {exchange.error}
        </div>
      )}

      <Tabs defaultValue={call ? 'messages' : 'request'}>
        <TabsList className="h-7 w-full justify-start rounded-none border border-border bg-muted/40 p-0">
          {(call
            ? [
                ['messages', 'Messages'],
                ['tools', `Tools ${call.tools.length || ''}`],
                ['request', 'Request'],
                ['response', 'Response'],
                ['overview', 'Overview'],
              ]
            : [
                ['request', 'Request'],
                ['response', 'Response'],
                ['overview', 'Overview'],
              ]
          ).map(([value, label]) => (
            <TabsTrigger
              key={value}
              value={value}
              className="h-full rounded-none border-r border-border px-3 text-xs data-[state=active]:bg-background data-[state=active]:shadow-none"
            >
              {/* The reply is out of sight by default, so flag the tab when the call has no readable reply. */}
              {value === 'response' && call?.replyNote ? (
                <span className="text-amber-700 dark:text-amber-300" title={call.replyNote}>
                  {label}
                </span>
              ) : (
                label
              )}
            </TabsTrigger>
          ))}
        </TabsList>
        {call && ordinals && (
          <>
            <TabsContent value="messages" className="mt-2">
              <MessagesView call={call} ordinals={ordinals} />
            </TabsContent>
            <TabsContent value="tools" className="mt-2">
              <ToolsView call={call} />
            </TabsContent>
          </>
        )}
        <TabsContent value="overview" className="mt-2">
          <div className="border border-border px-2 py-1">
            <Row name="id" value={exchange.id} />
            <Row name="started" value={exchange.started_at} />
            <Row name="headers" value={formatMs(exchange.headers_ms)} />
            <Row name="first byte" value={formatMs(ttfb(exchange))} />
            <Row name="total" value={formatMs(exchange.duration_ms)} />
            <Row name="request size" value={formatBytes(exchange.sizes.request)} />
            <Row name="response size" value={formatBytes(exchange.sizes.response)} />
            {call && (
              <>
                <Row name="model" value={call.model ?? '—'} />
                <Row name="stop reason" value={call.stopReason ?? '—'} />
                <Row
                  name="usage"
                  value={
                    usage
                      ? [
                          usage.input !== undefined && `in ${usage.input.toLocaleString()}`,
                          usage.output !== undefined && `out ${usage.output.toLocaleString()}`,
                          usage.cacheRead !== undefined && `cache read ${usage.cacheRead.toLocaleString()}`,
                          usage.cacheWrite !== undefined && `cache write ${usage.cacheWrite.toLocaleString()}`,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'
                      : '—'
                  }
                />
                <Row
                  name="cache"
                  value={
                    cache?.stats.reported ? (
                      <span className="flex flex-wrap items-center gap-1.5" title={cacheTitle(cache)}>
                        <CacheBar stats={cache.stats} className="w-16" />
                        <span className={verdictColor(cache)}>
                          {percent(cache.stats.hitRate)} of the prompt read from cache · {describeVerdict(cache)}
                        </span>
                      </span>
                    ) : (
                      '—'
                    )
                  }
                />
                <Row name="messages" value={call.messages.length} />
                <Row name="conversation" value={group ? [group.id, group.preview].filter(Boolean).join(' · ') : '—'} />
                {group && group.branches.length > 1 && branch && (
                  <Row name="branch" value={`${branch.id} · ${describeBranch(branch)}`} />
                )}
                <Row name="session" value={call.sessionKey ?? '—'} />
              </>
            )}
          </div>
        </TabsContent>
        <TabsContent value="request" className="mt-2">
          <RequestView exchange={exchange} />
        </TabsContent>
        <TabsContent value="response" className="mt-2">
          <ResponseView exchange={exchange} call={call} ordinals={ordinals} />
        </TabsContent>
      </Tabs>
    </div>
  )
})
