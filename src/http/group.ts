/**
 * Grouping model calls into conversations, heuristically: the trace has no
 * conversation id. A session id in the request (Claude Code, opencode,
 * Codex, `prompt_cache_key`) decides first; otherwise a call continues the
 * conversation whose latest request is a prefix of its own messages.
 * Everything that is not a model call stays ungrouped.
 */

import type { TraceMessage } from '@/types/trace'
import type { Exchange } from './format'
import { modelCall, type ModelCall } from './vendors'

export interface AnalysedExchange {
  exchange: Exchange
  call: ModelCall | null
}

export interface ConversationGroup {
  id: string
  /** `session` when grouped by a session id, `prefix` by message continuity. */
  basis: 'session' | 'prefix'
  label: string
  exchanges: AnalysedExchange[]
}

export interface Grouping {
  analysed: AnalysedExchange[]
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

export function groupExchanges(exchanges: Exchange[]): Grouping {
  const analysed = exchanges.map((exchange) => ({ exchange, call: modelCall(exchange) }))
  const groups: ConversationGroup[] = []
  const bySession = new Map<string, ConversationGroup>()
  const groupOf = new Map<number, string>()
  const latest = new Map<string, string[]>()
  const ungrouped: AnalysedExchange[] = []

  // Order by start time; the file is in completion order.
  const ordered = [...analysed].sort(
    (a, b) => a.exchange.started_at.localeCompare(b.exchange.started_at) || a.exchange.index - b.exchange.index,
  )

  for (const item of ordered) {
    const call = item.call
    if (!call) {
      ungrouped.push(item)
      continue
    }
    const sigs = call.messages.map(signature)
    let group: ConversationGroup | undefined
    if (call.sessionKey) {
      group = bySession.get(call.sessionKey)
      if (!group) {
        group = { id: `g${groups.length + 1}`, basis: 'session', label: call.sessionKey, exchanges: [] }
        bySession.set(call.sessionKey, group)
        groups.push(group)
      }
    } else {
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
    }
    group.exchanges.push(item)
    latest.set(group.id, sigs)
    groupOf.set(item.exchange.index, group.id)
  }

  for (const group of groups) {
    if (group.basis === 'prefix') {
      const first = group.exchanges[0].call!
      const user = first.messages.find((m) => m.role === 'user')
      const preview = (user?.contentText ?? '').replace(/\s+/g, ' ').trim()
      const model = first.model ?? 'model'
      group.label = preview ? `${model} · ${preview.length > 60 ? `${preview.slice(0, 60)}…` : preview}` : `${model} call`
    }
  }
  return { analysed, groups, ungrouped, groupOf }
}
