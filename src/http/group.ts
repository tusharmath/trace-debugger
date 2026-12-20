/**
 * Ordering exchanges and grouping model calls into conversations,
 * heuristically: the trace has no conversation id. A session id in the
 * request (Claude Code, opencode, Codex, `prompt_cache_key`) decides first;
 * otherwise a call joins the conversation it shares its opening messages
 * with. Everything that is not a model call stays ungrouped.
 *
 * Inside a conversation the calls form a tree of branches. A call that
 * extends the latest request of a branch continues it; one that keeps only
 * the start of that request opens a child branch: an `edit` when nothing
 * after that point is sent again, a `compaction` when later messages still
 * are (the history in between was dropped or summarised).
 */

import type { TraceMessage } from '@/types/trace'
import type { Exchange } from './format'
import { modelCall, type ModelCall } from './vendors'

export interface AnalysedExchange {
  exchange: Exchange
  call: ModelCall | null
}

/**
 * - `root`: shares no message with an earlier branch of its conversation.
 * - `edit`: the history was cut at a message and continued differently.
 * - `compaction`: messages in the middle were dropped or replaced, later ones kept.
 */
export type BranchKind = 'root' | 'edit' | 'compaction'

/** How a branch left its parent, counted in messages of the two requests. */
export interface BranchFork {
  /** `index` of the parent branch's call this branch hangs under. */
  after: number
  /** Leading messages both requests share. */
  kept: number
  /** Parent messages after those that this branch no longer sends. */
  dropped: number
  /** Parent messages after those that this branch still sends. */
  reused: number
  /** Messages after those that the parent never sent. */
  added: number
}

export interface Branch {
  /** `g1.1`, `g1.2`, …: the conversation's id and the branch's number in it. */
  id: string
  group: string
  /** Id of the branch this one forked from; `null` for a root. */
  parent: string | null
  kind: BranchKind
  fork: BranchFork | null
  /** 0 for a root, one more per fork. */
  depth: number
  /** Its own calls, in start order. */
  exchanges: AnalysedExchange[]
  /** Branches forked from it, in start order. */
  children: Branch[]
}

export interface ConversationGroup {
  id: string
  /** `session` when grouped by a session id, `prefix` by message continuity. */
  basis: 'session' | 'prefix'
  label: string
  /** The session id itself, without the name of the header it came from. */
  session?: string
  /** The start of the first user message, on one line; empty when there is none. */
  preview: string
  exchanges: AnalysedExchange[]
  /** Every branch, in start order; the roots are those without a parent. */
  branches: Branch[]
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
  /** Branch per exchange index. */
  branchOf: Map<number, Branch>
}

/** Two independent 32-bit hashes of a text, so equal results mean equal text in practice. */
function hash(text: string): string {
  let a = 0x811c9dc5
  let b = 5381
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = (Math.imul(b, 33) + c) | 0
  }
  return `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`
}

/**
 * A message's identity for matching histories: role, text and tool calls.
 * The text is hashed: every call repeats its whole history, so keeping the
 * text would hold a long session once per call.
 */
function signature(m: TraceMessage): string {
  const calls = m.toolCalls.map((c) => `${c.name}(${c.id ?? ''})`).join(',')
  return `${m.role}\u0000${m.contentText.length}\u0000${hash(m.contentText)}\u0000${calls}`
}

/** How many leading entries two lists share. */
function sharedPrefix(a: string[], b: string[]): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i++
  return i
}

/** How many of `mine` appear in `theirs`, in the same order. */
function reusedInOrder(mine: string[], theirs: string[]): number {
  let from = 0
  let count = 0
  for (const s of mine) {
    const at = theirs.indexOf(s, from)
    if (at === -1) continue
    count++
    from = at + 1
  }
  return count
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

/** The start of the first user message of a call, on one line. */
export function previewOf(call: ModelCall): string {
  const user = call.messages.find((m) => m.role === 'user')
  const text = (user?.contentText ?? '').replace(/\s+/g, ' ').trim()
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

/** The best branch for a request among `branches`, and how many leading messages they share. */
interface Match {
  branch: Branch
  shared: number
  /** The branch's latest request is a prefix of this one. */
  extends: boolean
}

export function groupExchanges(exchanges: Exchange[]): Grouping {
  const ordered = exchanges
    .map((exchange) => ({ exchange, call: modelCall(exchange) }))
    .sort((a, b) => compareExchanges(a.exchange, b.exchange))
  const byIndex = new Map(ordered.map((a) => [a.exchange.index, a]))
  const groups: ConversationGroup[] = []
  const groupById = new Map<string, ConversationGroup>()
  const bySession = new Map<string, ConversationGroup>()
  const groupOf = new Map<number, string>()
  const branchOf = new Map<number, Branch>()
  /** Signatures of the latest request in each branch. */
  const tips = new Map<Branch, string[]>()
  /** How many messages each grouped call sent, per exchange index. */
  const sent = new Map<number, number>()
  const ungrouped: AnalysedExchange[] = []

  /** The branch that shares the longest start with `sigs`; one it extends wins, then the earliest. */
  const match = (branches: Branch[], sigs: string[]): Match | undefined => {
    let best: Match | undefined
    for (const branch of branches) {
      const tip = tips.get(branch) ?? []
      const shared = sharedPrefix(tip, sigs)
      const candidate = { branch, shared, extends: tip.length > 0 && shared === tip.length }
      if (
        !best ||
        (candidate.extends && !best.extends) ||
        (candidate.extends === best.extends && candidate.shared > best.shared)
      )
        best = candidate
    }
    return best
  }

  const newGroup = (basis: ConversationGroup['basis'], label: string, session?: string): ConversationGroup => {
    const group: ConversationGroup = {
      id: `g${groups.length + 1}`,
      basis,
      label,
      session,
      preview: '',
      exchanges: [],
      branches: [],
    }
    groups.push(group)
    groupById.set(group.id, group)
    return group
  }

  const newBranch = (group: ConversationGroup, parent: Branch | null, kind: BranchKind, fork: BranchFork | null) => {
    const branch: Branch = {
      id: `${group.id}.${group.branches.length + 1}`,
      group: group.id,
      parent: parent?.id ?? null,
      kind,
      fork,
      depth: parent ? parent.depth + 1 : 0,
      exchanges: [],
      children: [],
    }
    group.branches.push(branch)
    parent?.children.push(branch)
    return branch
  }

  /** A branch off `parent` for a request that keeps only its first `kept` messages. */
  const fork = (group: ConversationGroup, parent: Branch, kept: number, sigs: string[]): Branch => {
    const tip = tips.get(parent) ?? []
    const reused = reusedInOrder(sigs.slice(kept), tip.slice(kept))
    const kind: BranchKind = reused > 0 ? 'compaction' : 'edit'
    const last = parent.exchanges[parent.exchanges.length - 1]
    // An edit hangs under the last call that sent no more than what was kept: where the paths part.
    // A compaction rewrites the history the branch ended with, so it hangs under the last call.
    const from =
      kind === 'compaction'
        ? last
        : (parent.exchanges.findLast((a) => (sent.get(a.exchange.index) ?? 0) <= kept) ?? parent.exchanges[0])
    return newBranch(group, parent, kind, {
      after: from.exchange.index,
      kept,
      dropped: tip.length - kept - reused,
      reused,
      added: sigs.length - kept - reused,
    })
  }

  for (const item of ordered) {
    const call = item.call
    if (!call) {
      ungrouped.push(item)
      continue
    }
    const sigs = call.messages.map(signature)
    /** Shared messages beyond the system prompt: what makes two requests one conversation. */
    const sharesHistory = (shared: number) => call.messages.slice(0, shared).some((m) => m.role !== 'system')
    let group: ConversationGroup | undefined
    let branch: Branch | undefined
    if (call.sessionKey) {
      group = bySession.get(call.sessionKey)
      if (!group) {
        const session = call.sessionKey.slice(call.sessionKey.indexOf(':') + 1)
        group = newGroup('session', call.sessionKey, session)
        bySession.set(call.sessionKey, group)
      }
      const found = match(group.branches, sigs)
      if (found?.extends) branch = found.branch
      else if (found && sharesHistory(found.shared)) branch = fork(group, found.branch, found.shared, sigs)
    } else {
      const found = match(
        groups.flatMap((g) => (g.basis === 'prefix' ? g.branches : [])),
        sigs,
      )
      if (found && (found.extends || sharesHistory(found.shared))) {
        group = groupById.get(found.branch.group)!
        branch = found.extends ? found.branch : fork(group, found.branch, found.shared, sigs)
      } else {
        group = newGroup('prefix', '')
      }
    }
    branch ??= newBranch(group, null, 'root', null)
    tips.set(branch, sigs)
    sent.set(item.exchange.index, sigs.length)
    branch.exchanges.push(item)
    group.exchanges.push(item)
    groupOf.set(item.exchange.index, group.id)
    branchOf.set(item.exchange.index, branch)
  }

  for (const group of groups) {
    const first = group.exchanges[0].call!
    group.preview = previewOf(first)
    if (group.basis === 'prefix') {
      const model = first.model ?? 'model'
      group.label = group.preview ? `${model} · ${group.preview}` : `${model} call`
    }
    // The messages of a call belong to its conversation: the session id when the trace has one.
    const conversationId = group.session ?? group.id
    for (const { call } of group.exchanges) {
      for (const m of call!.messages) m.conversationId = conversationId
      if (call!.reply) call!.reply.conversationId = conversationId
    }
  }
  return { ordered, byIndex, groups, ungrouped, groupOf, branchOf }
}
