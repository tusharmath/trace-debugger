/**
 * The exchange list as a tree: conversations, the branches inside them and
 * their calls, flattened to the rows the list renders.
 *
 * A branch's calls sit one level below the row that names it, and a fork
 * sits right under the call it left from, so two paths that part read as
 * siblings. A compaction that ends its parent (nothing of the parent comes
 * after it) keeps the parent's level instead: a long session that compacts
 * ten times stays one column, not ten.
 */

import { previewOf, type AnalysedExchange, type Branch, type ConversationGroup, type Grouping } from './group'

/** Fields every row has. `depth` is how far it is indented; `level` is its 1-based level in the tree. */
interface RowBase {
  key: string
  depth: number
  level: number
}

/** A row that folds the rows below it; `calls` counts the shown exchanges it holds. */
interface NodeBase extends RowBase {
  open: boolean
  calls: number
}

export type TreeRow =
  | (NodeBase & { type: 'group'; group: ConversationGroup })
  | (NodeBase & { type: 'branch'; branch: Branch })
  /** Exchanges outside every conversation. */
  | (NodeBase & { type: 'other' })
  | (RowBase & { type: 'exchange'; item: AnalysedExchange })

export const OTHER_KEY = 'other'

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** What a branch is, in a few words: `compacted · 21 messages dropped · 4 new · first 2 kept`. */
export function describeBranch(branch: Branch): string {
  const fork = branch.fork
  if (!fork) {
    const first = branch.exchanges[0]?.call
    const preview = first ? previewOf(first) : ''
    return preview ? `thread · ${preview}` : 'thread'
  }
  const parts = [branch.kind === 'compaction' ? 'compacted' : `edited after message ${fork.kept}`]
  if (fork.dropped > 0) parts.push(`${plural(fork.dropped, 'message')} dropped`)
  if (fork.added > 0) parts.push(`${fork.added} new`)
  if (branch.kind === 'compaction') parts.push(`first ${fork.kept} kept`)
  return parts.join(' · ')
}

/** The keys of the rows that hold an exchange, outermost first: collapse any and its row is hidden. */
export function ancestorKeys(grouping: Grouping, index: number): string[] {
  const branch = grouping.branchOf.get(index)
  if (!branch) return [OTHER_KEY]
  const group = grouping.groups.find((g) => g.id === branch.group)
  const byId = new Map(group?.branches.map((b) => [b.id, b]))
  const keys: string[] = []
  for (let b: Branch | undefined = branch; b; b = b.parent === null ? undefined : byId.get(b.parent)) keys.push(b.id)
  keys.push(branch.group)
  return keys.reverse()
}

/**
 * The rows of the tree for `items` (the exchanges to show, in any order).
 * Conversations and branches without a shown call are left out, and the
 * rows under a key in `collapsed` are too.
 */
export function buildTreeRows(
  grouping: Grouping,
  items: AnalysedExchange[],
  collapsed: ReadonlySet<string> = new Set(),
): TreeRow[] {
  const shown = new Set(items.map((a) => a.exchange.index))
  const rows: TreeRow[] = []
  const counts = new Map<Branch, number>()
  /** Shown calls in a branch and the branches below it. */
  const count = (branch: Branch): number => {
    let n = counts.get(branch)
    if (n === undefined) {
      n = branch.exchanges.filter((a) => shown.has(a.exchange.index)).length
      for (const child of branch.children) n += count(child)
      counts.set(branch, n)
    }
    return n
  }

  /** A branch's own calls at `depth`, each followed by the branches that left from it. */
  const emitCalls = (branch: Branch, depth: number, level: number) => {
    const last = branch.exchanges[branch.exchanges.length - 1]
    for (const item of branch.exchanges) {
      const index = item.exchange.index
      if (shown.has(index)) rows.push({ type: 'exchange', key: `x${index}`, depth, level, item })
      const forks = branch.children.filter((c) => c.fork?.after === index)
      forks.forEach((child, i) => {
        // Nothing of this branch follows a compaction after its last call: it continues in line.
        const inline = child.kind === 'compaction' && item === last && i === forks.length - 1
        emitBranch(child, depth, inline ? depth : depth + 1, level)
      })
    }
  }

  /** A branch's row, with its calls at `callDepth`; they are one level below the row wherever they are drawn. */
  const emitBranch = (branch: Branch, depth: number, callDepth: number, level: number) => {
    const calls = count(branch)
    if (calls === 0) return
    const open = !collapsed.has(branch.id)
    rows.push({ type: 'branch', key: branch.id, depth, level, open, calls, branch })
    if (open) emitCalls(branch, callDepth, level + 1)
  }

  for (const group of grouping.groups) {
    const roots = group.branches.filter((b) => b.parent === null)
    const calls = roots.reduce((n, b) => n + count(b), 0)
    if (calls === 0) continue
    const open = !collapsed.has(group.id)
    rows.push({ type: 'group', key: group.id, depth: 0, level: 1, open, calls, group })
    if (!open) continue
    roots.forEach((root, i) => {
      // The first thread is the conversation itself; a later one gets a row of its own.
      if (i === 0) emitCalls(root, 1, 2)
      else emitBranch(root, 1, 2, 2)
    })
  }

  const other = grouping.ungrouped.filter((a) => shown.has(a.exchange.index))
  if (other.length > 0) {
    const open = !collapsed.has(OTHER_KEY)
    rows.push({ type: 'other', key: OTHER_KEY, depth: 0, level: 1, open, calls: other.length })
    if (open) {
      for (const item of other)
        rows.push({ type: 'exchange', key: `x${item.exchange.index}`, depth: 1, level: 2, item })
    }
  }
  return rows
}

/** `collapsed` without the keys that hide exchange `index`; the same set when none does. */
export function reveal(grouping: Grouping, index: number, collapsed: ReadonlySet<string>): ReadonlySet<string> {
  const above = ancestorKeys(grouping, index)
  if (!above.some((key) => collapsed.has(key))) return collapsed
  return new Set([...collapsed].filter((key) => !above.includes(key)))
}
