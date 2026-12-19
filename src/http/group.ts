/**
 * Ordering exchanges and grouping model calls into conversations,
 * heuristically: the trace has no conversation id. A session id in the
 * request (Claude Code, opencode, Codex, `prompt_cache_key`) decides first;
 * otherwise a call continues the conversation whose latest request is a
 * prefix of its own messages. Everything that is not a model call stays
 * ungrouped.
 */

import type { TraceMessage } from '@/types/trace'
import type { Exchange } from './format'
import { modelCall, type ModelCall } from './vendors'

export interface AnalysedExchange {
  exchange: Exchange
  call: ModelCall | null
}

interface ConversationGroup {
  id: string
  /** `session` when grouped by a session id, `prefix` by message continuity. */
  basis: 'session' | 'prefix'
  label: string
  exchanges: AnalysedExchange[]
}

export interface Grouping {
  /** Every exchange, in start order (the file is in completion order). */
  ordered: AnalysedExchange[]
  /** Each exchange by its `index` (its position in the file). */
  byIndex: Map<number, AnalysedExchange>
  groups: ConversationGroup[]
  ungrouped: AnalysedExchange[]
  /** Group id per exchange index. */
  groupOf: Map<number, string>
}

/** A message's identity for prefix matching: role, text and tool calls. */
function signature(m: TraceMessage): string {
  const calls = m.toolCalls.map((c) => `${c.name}(${c.id ?? ''})`).join(',')
  return `${m.role}\u0000${m.contentText}\u0000${calls}`
}

function isPrefix(prefix: string[], of: string[]): boolean {
  if (prefix.length === 0 || prefix.length > of.length) return false
  return prefix.every((s, i) => s === of[i])
}

function cmp<T>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** The writer numbers exchanges as they start; compare ids numerically when they are numbers. */
function compareIds(a: string, b: string): number {
  const x = Number(a)
  const y = Number(b)
  if (a !== '' && b !== '' && Number.isFinite(x) && Number.isFinite(y)) return cmp(x, y)
  return cmp(a, b)
}

/** Start order: `started_at` (ISO, so plain string order), then the id, then the position in the file. */
export function compareExchanges(a: Exchange, b: Exchange): number {
  return cmp(a.started_at, b.started_at) || compareIds(a.id, b.id) || cmp(a.index, b.index)
}

export function groupExchanges(exchanges: Exchange[]): Grouping {
  const ordered = exchanges
    .map((exchange) => ({ exchange, call: modelCall(exchange) }))
    .sort((a, b) => compareExchanges(a.exchange, b.exchange))
  const byIndex = new Map(ordered.map((a) => [a.exchange.index, a]))
  const groups: ConversationGroup[] = []
  const bySession = new Map<string, ConversationGroup>()
  const groupOf = new Map<number, string>()
  /** Signatures of the latest request in each prefix group. */
  const latest = new Map<string, string[]>()
  const ungrouped: AnalysedExchange[] = []

  for (const item of ordered) {
    const call = item.call
    if (!call) {
      ungrouped.push(item)
      continue
    }
    let group: ConversationGroup | undefined
    if (call.sessionKey) {
      group = bySession.get(call.sessionKey)
      if (!group) {
        group = { id: `g${groups.length + 1}`, basis: 'session', label: call.sessionKey, exchanges: [] }
        bySession.set(call.sessionKey, group)
        groups.push(group)
      }
    } else {
      // Only calls without a session need message signatures.
      const sigs = call.messages.map(signature)
      // The longest earlier request that this one extends.
      let best = 0
      for (const candidate of groups) {
        if (candidate.basis !== 'prefix') continue
        const prev = latest.get(candidate.id) ?? []
        if (prev.length > best && isPrefix(prev, sigs)) {
          best = prev.length
          group = candidate
        }
      }
      if (!group) {
        group = { id: `g${groups.length + 1}`, basis: 'prefix', label: '', exchanges: [] }
        groups.push(group)
      }
      latest.set(group.id, sigs)
    }
    group.exchanges.push(item)
    groupOf.set(item.exchange.index, group.id)
  }

  for (const group of groups) {
    if (group.basis === 'prefix') {
      const first = group.exchanges[0].call!
      const user = first.messages.find((m) => m.role === 'user')
      const preview = (user?.contentText ?? '').replace(/\s+/g, ' ').trim()
      const model = first.model ?? 'model'
      group.label = preview
        ? `${model} · ${preview.length > 60 ? `${preview.slice(0, 60)}…` : preview}`
        : `${model} call`
    }
  }
  return { ordered, byIndex, groups, ungrouped, groupOf }
}
