import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@/types/trace'
import type { Exchange } from './format'
import { groupExchanges, type Branch, type Grouping } from './group'
import { readTrace } from './reader'
import { redactTrace } from './redact'
import { isScrubbed } from './session'
import { ancestorKeys, buildTreeRows, describeBranch, reveal } from './tree'

const T0 = Date.parse('2026-12-20T01:00:00.000Z')

interface CallOptions {
  /** Request headers; none by default, so the call has no session. */
  headers?: [string, string][]
  /** `metadata.user_id`, as Claude Code sends it. */
  userId?: string
  system?: string
}

/** An Anthropic call, started `index` seconds after T0, that sends `messages` as alternating user and assistant turns. */
function call(index: number, messages: string[], options: CallOptions = {}): Exchange {
  const body: Record<string, JsonValue> = {
    model: 'claude',
    system: options.system ?? 'sys',
    messages: messages.map((content, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content })),
  }
  if (options.userId) body.metadata = { user_id: options.userId }
  return {
    type: 'exchange',
    id: String(index + 1),
    index,
    line: index + 2,
    started_at: new Date(T0 + index * 1000).toISOString(),
    method: 'POST',
    url: 'https://api.anthropic.com/v1/messages',
    request: { headers: options.headers ?? [], body },
    response: {
      status: 200,
      headers: [['content-type', 'application/json']],
      body: { type: 'message', content: [{ type: 'text', text: 'ok' }] },
    },
    duration_ms: 100,
    outcome: 'complete',
    sizes: { request: 1, response: 1 },
  }
}

const userId = (session: string) => JSON.stringify({ device_id: 'd', account_uuid: 'a', session_id: session })
const REMOVED: [string, string][] = [['x-claude-code-session-id', '[removed]']]

/** Each branch as `id kind parent: call indexes`. */
function shape(g: Grouping): string[] {
  return g.groups.flatMap((group) =>
    group.branches.map(
      (b) => `${b.id} ${b.kind} ${b.parent ?? '-'}: ${b.exchanges.map((a) => a.exchange.index).join(',')}`,
    ),
  )
}

function branch(g: Grouping, id: string): Branch {
  return g.groups.flatMap((group) => group.branches).find((b) => b.id === id)!
}

describe('session ids', () => {
  it('knows a scrubbed value from a real one', () => {
    for (const v of [
      '[removed]',
      '[REDACTED]',
      '<redacted>',
      '***',
      '***REDACTED***',
      '',
      ' ',
      '-',
      'redacted',
      'null',
      'undefined',
      'N/A',
      'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      '00000000-0000-0000-0000-000000000000',
    ]) {
      expect(isScrubbed(v), v).toBe(true)
    }
    for (const v of ['cb92bbe8-37c1-72da-7d98-e5dc9ba60673', 'session-1', 'sess-abc', '0', '00', 'ses_0']) {
      expect(isScrubbed(v), v).toBe(false)
    }
  })

  it('ignores a scrubbed session header and groups by metadata.user_id', () => {
    // The recorder writes `[removed]` for the header on every call: it must not make one conversation of them.
    const g = groupExchanges([
      call(0, ['first'], { headers: REMOVED, userId: userId('aaaa-1111') }),
      call(1, ['second'], { headers: REMOVED, userId: userId('bbbb-2222') }),
      call(2, ['first', 'ok', 'more'], { headers: REMOVED, userId: userId('aaaa-1111') }),
    ])
    expect(g.groups.map((x) => [x.id, x.session, x.exchanges.map((a) => a.exchange.index)])).toEqual([
      ['g1', 'aaaa-1111', [0, 2]],
      ['g2', 'bbbb-2222', [1]],
    ])
    expect(g.groups.map((x) => x.preview)).toEqual(['first', 'second'])
  })

  it('falls back to the messages when a scrubbed header is all there is', () => {
    const g = groupExchanges([
      call(0, ['first'], { headers: REMOVED }),
      call(1, ['second'], { headers: REMOVED }),
      call(2, ['first', 'ok', 'more'], { headers: REMOVED }),
    ])
    expect(g.groups.map((x) => [x.basis, x.exchanges.map((a) => a.exchange.index)])).toEqual([
      ['prefix', [0, 2]],
      ['prefix', [1]],
    ])
  })

  it('keeps a scrubbed prompt_cache_key a placeholder when redacting', () => {
    const header =
      '{"type":"header","format":"forge-http-trace","version":1,"started_at":"t","forge_version":"1","host":"local"}'
    const chat = (id: string, text: string) =>
      JSON.stringify({
        type: 'exchange',
        id,
        started_at: `2026-12-20T01:00:0${id}.000Z`,
        method: 'POST',
        url: 'https://api.openai.com/v1/chat/completions',
        request: {
          headers: [],
          body: { model: 'gpt', prompt_cache_key: '[removed]', messages: [{ role: 'user', content: text }] },
        },
        response: { status: 200, headers: [['content-type', 'application/json']], body: { choices: [] } },
        duration_ms: 1,
        outcome: 'complete',
      })
    const text = [header, chat('1', 'short'), chat('2', 'a longer question')].join('\n') + '\n'
    const redacted = readTrace(redactTrace(readTrace(text, 't')), 't')
    expect(redacted.exchanges[0].request.body).toMatchObject({ prompt_cache_key: '[removed]' })
    expect(groupExchanges(redacted.exchanges).groups).toHaveLength(2)
  })

  it('groups by a session id of "0"', () => {
    const zero = { headers: [['x-claude-code-session-id', '0']] as [string, string][] }
    const g = groupExchanges([call(0, ['q1'], zero), call(1, ['another question'], zero)])
    expect(g.groups.map((x) => x.basis)).toEqual(['session'])
  })

  it('names the messages of a call after its conversation', () => {
    const g = groupExchanges([call(0, ['a'], { userId: userId('aaaa-1111') }), call(1, ['b'])])
    const ids = (index: number) => {
      const c = g.byIndex.get(index)!.call!
      return [...new Set([...c.messages, c.reply!].map((m) => m.conversationId))]
    }
    expect(ids(0)).toEqual(['aaaa-1111'])
    expect(ids(1)).toEqual(['g2'])
  })

  it('keeps a scrubbed session id a placeholder when redacting, in a header or in the body', () => {
    const header =
      '{"type":"header","format":"forge-http-trace","version":1,"started_at":"t","forge_version":"1","host":"local"}'
    const line = (id: string, session: string, text: string) => {
      const exchange = call(Number(id), [text], { headers: REMOVED, userId: userId(session) })
      return JSON.stringify({ ...exchange, id, index: undefined, line: undefined, sizes: undefined })
    }
    const groupsAfterExport = (sessions: [string, string]) => {
      const text =
        [header, line('1', sessions[0], 'short'), line('2', sessions[1], 'a longer question')].join('\n') + '\n'
      const redacted = readTrace(redactTrace(readTrace(text, 't')), 't')
      expect(redacted.exchanges[0].request.headers).toContainEqual(['x-claude-code-session-id', '[removed]'])
      return groupExchanges(redacted.exchanges).groups.map((g) => g.label)
    }
    // A pseudonym for `[removed]` would be one session for both calls; the messages tell them apart instead.
    expect(groupsAfterExport(['aaaa-1111', 'bbbb-2222'])).toEqual([
      'x-claude-code-session-id:session-1',
      'x-claude-code-session-id:session-2',
    ])
    expect(groupsAfterExport(['[removed]', '[removed]'])).toHaveLength(2)
  })
})

describe('branches', () => {
  const session = { userId: userId('aaaa-1111') }

  it('keeps a growing history on one branch', () => {
    const g = groupExchanges([
      call(0, ['q1'], session),
      call(1, ['q1', 'a1', 'q2'], session),
      // A retry sends the same request again.
      call(2, ['q1', 'a1', 'q2'], session),
      call(3, ['q1', 'a1', 'q2', 'a2', 'q3'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1,2,3'])
    expect(g.branchOf.get(3)!.id).toBe('g1.1')
  })

  it('forks where a message was edited, under the call the paths part at', () => {
    const g = groupExchanges([
      call(0, ['q1'], session),
      call(1, ['q1', 'a1', 'q2'], session),
      call(2, ['q1', 'a1', 'q2', 'a2', 'q3'], session),
      // q2 rewritten: the history is kept up to a1.
      call(3, ['q1', 'a1', 'q2 edited'], session),
      call(4, ['q1', 'a1', 'q2 edited', 'a2b', 'q3b'], session),
      // The first path goes on.
      call(5, ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1,2,5', 'g1.2 edit g1.1: 3,4'])
    const fork = branch(g, 'g1.2')
    // sys, q1 and a1 are shared; q2, a2 and q3 are gone; one message is new.
    expect(fork.fork).toEqual({ after: 0, kept: 3, dropped: 3, reused: 0, added: 1 })
    expect(fork.depth).toBe(1)
    expect(describeBranch(fork)).toBe('edited after message 3 · 3 messages dropped · 1 new')
  })

  it('sees a compaction: earlier messages replaced, later ones kept', () => {
    const g = groupExchanges([
      call(0, ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4'], session),
      // a1..a2 summarised into one message; q3, a3 and q4 are still sent.
      call(1, ['q1', 'summary', 'q3', 'a3', 'q4', 'a4', 'q5'], session),
      call(2, ['q1', 'summary', 'q3', 'a3', 'q4', 'a4', 'q5', 'a5', 'q6'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0', 'g1.2 compaction g1.1: 1,2'])
    const fork = branch(g, 'g1.2')
    expect(fork.fork).toEqual({ after: 0, kept: 2, dropped: 3, reused: 3, added: 3 })
    expect(describeBranch(fork)).toBe('compacted · 3 messages dropped · 3 new · first 2 kept')
  })

  it('starts a new thread in the session for a request that shares no message', () => {
    const g = groupExchanges([
      call(0, ['q1'], session),
      // A sub-agent: same session, its own system prompt.
      call(1, ['task'], { ...session, system: 'sub-agent' }),
      // Same system prompt, another first message: nothing but the prompt is shared.
      call(2, ['unrelated'], session),
      call(3, ['q1', 'a1', 'q2'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,3', 'g1.2 root -: 1', 'g1.3 root -: 2'])
  })

  it('forks without a session too, and keeps unrelated calls apart', () => {
    const g = groupExchanges([
      call(0, ['q1']),
      call(1, ['q1', 'a1', 'q2']),
      call(2, ['q1', 'a1', 'q2 edited']),
      // Shares only the system prompt: another conversation.
      call(3, ['other']),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1', 'g1.2 edit g1.1: 2', 'g2.1 root -: 3'])
    expect(g.groupOf.get(2)).toBe('g1')
  })

  it('chains a second compaction to the first', () => {
    const g = groupExchanges([
      call(0, ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4'], session),
      call(1, ['q1', 's1', 'q3', 'a3', 'q4', 'a4', 'q5'], session),
      call(2, ['q1', 's1', 'q3', 'a3', 'q4', 'a4', 'q5', 'a5', 'q6'], session),
      // Shares sys and q1 with both branches: it compacted the latest one.
      call(3, ['q1', 's2', 'q5', 'a5', 'q6', 'a6', 'q7'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0', 'g1.2 compaction g1.1: 1,2', 'g1.3 compaction g1.2: 3'])
    expect(branch(g, 'g1.3').fork).toEqual({ after: 2, kept: 2, dropped: 5, reused: 3, added: 3 })
    // One column, however often the session compacts.
    expect(buildTreeRows(g, g.ordered).map((r) => r.depth)).toEqual([0, 1, 1, 1, 1, 1, 1])
  })

  it('forks from the branch that shares the most, and makes two edits of one message siblings', () => {
    const g = groupExchanges([
      call(0, ['q1'], session),
      call(1, ['q1', 'a1', 'q2'], session),
      call(2, ['q1', 'a1', 'q2', 'a2', 'q3'], session),
      // q1 sent again on its own: a branch with a short latest request.
      call(3, ['q1', 'again'], session),
      // Shares five messages with the first path and two with the short branch.
      call(4, ['q1', 'a1', 'q2', 'a2', 'q3 edited'], session),
      // A second edit of q3: it parts from the first path too, not from the first edit.
      call(5, ['q1', 'a1', 'q2', 'a2', 'q3 edited again'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1,2', 'g1.2 edit g1.1: 3', 'g1.3 edit g1.1: 4', 'g1.4 edit g1.1: 5'])
    expect(branch(g, 'g1.4').fork).toEqual({ after: 1, kept: 5, dropped: 1, reused: 0, added: 1 })
  })

  it('does not take an edit that repeats one later message for a compaction', () => {
    const g = groupExchanges([
      call(0, ['plan it'], session),
      call(1, ['plan it', 'plan', 'fix it'], session),
      call(2, ['plan it', 'plan', 'fix it', 'fixed', 'yes'], session),
      // "yes" was sent before, by chance.
      call(3, ['plan it', 'plan', 'yes'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1,2', 'g1.2 edit g1.1: 3'])
    expect(branch(g, 'g1.2').fork).toEqual({ after: 0, kept: 3, dropped: 3, reused: 0, added: 1 })
  })

  it('keeps a session thread whose start was rewritten, as a compaction', () => {
    const g = groupExchanges([
      call(0, ['q1', 'a1', 'q2', 'a2', 'q3'], session),
      // The system prompt changed, the history did not.
      call(1, ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4'], { ...session, system: 'sys v2' }),
      // The first messages summarised too: only the tail is sent again.
      call(2, ['summary', 'ack', 'q3', 'a3', 'q4', 'a4', 'q5'], { ...session, system: 'sys v2' }),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0', 'g1.2 compaction g1.1: 1', 'g1.3 compaction g1.2: 2'])
    expect(branch(g, 'g1.2').fork).toEqual({ after: 0, kept: 0, dropped: 1, reused: 5, added: 3 })
    expect(branch(g, 'g1.3').fork).toEqual({ after: 1, kept: 1, dropped: 4, reused: 3, added: 4 })
  })

  it('keeps two runs of one prompt apart without a session', () => {
    const g = groupExchanges([
      call(0, ['Summarise the repo']),
      call(1, ['Summarise the repo', 'It is a debugger.', 'Shorter']),
      // The same prompt again: no reply is shared, so it is another conversation.
      call(2, ['Summarise the repo']),
      call(3, ['Summarise the repo', 'A trace viewer.', 'Thanks']),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1', 'g2.1 root -: 2,3'])
  })

  it('keeps two threads of one session apart when they only repeat short messages', () => {
    const agent = { ...session, system: 'agent' }
    const g = groupExchanges([
      call(0, ['Explore auth', 'Reading.', 'continue', 'Done.', 'thanks'], agent),
      call(1, ['Explore billing', 'Reading.', 'continue'], agent),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0', 'g1.2 root -: 1'])
  })

  it('makes two threads that send one history again under new system prompts siblings', () => {
    const g = groupExchanges([
      call(0, ['q1', 'a1', 'q2'], session),
      call(1, ['q1', 'a1', 'q2', 'a2', 'q3'], { ...session, system: 'agent A' }),
      call(2, ['q1', 'a1', 'q2', 'b2', 'r3'], { ...session, system: 'agent B' }),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0', 'g1.2 compaction g1.1: 1', 'g1.3 compaction g1.1: 2'])
    expect(branch(g, 'g1.3').fork).toMatchObject({ dropped: 1, reused: 3 })
  })

  it('continues the branch that shares more, not a stub it extends', () => {
    const g = groupExchanges([
      call(0, ['q1'], session),
      call(1, ['q1', 'a1', 'q2'], session),
      call(2, ['q1', 'a1', 'q2', 'a2', 'q3'], session),
      call(3, ['q1'], session),
      call(4, ['q1', 'a1', 'q2', 'a2', 'q3 edited'], session),
    ])
    expect(shape(g)).toEqual(['g1.1 root -: 0,1,2', 'g1.2 edit g1.1: 3', 'g1.3 edit g1.1: 4'])
  })

  it('keeps each run of one prompt in one conversation when the runs interleave, without a session', () => {
    const g = groupExchanges([
      call(0, ['Summarise the repo']),
      call(1, ['Summarise the repo']),
      call(2, ['Summarise the repo', 'It is a debugger.', 'Shorter']),
      call(3, ['Summarise the repo', 'A trace viewer.', 'Thanks']),
    ])
    expect(g.groupOf.get(3)).toBe(g.groupOf.get(1))
  })

  it('groups and draws a session that compacts on every call', () => {
    // Every call opens with a message of its own and sends the last two of the call before again.
    const g = groupExchanges(
      Array.from({ length: 3000 }, (_, k) =>
        call(k, [`start ${k}`, `x${k}`, `y${k}`, `x${k + 1}`, `y${k + 1}`], session),
      ),
    )
    expect(g.groups[0].branches).toHaveLength(3000)
    expect(g.groups[0].branches[2999]).toMatchObject({ kind: 'compaction', parent: 'g1.2999', depth: 2999 })
    const rows = buildTreeRows(g, g.ordered)
    expect(rows).toHaveLength(1 + 3000 + 2999)
    // In line: one column, however long the chain.
    expect(Math.max(...rows.map((r) => r.depth))).toBe(1)
  })

  it('never throws on calls without messages', () => {
    const empty = call(0, [], session)
    empty.request.body = { model: 'claude', messages: [], metadata: { user_id: session.userId } }
    const g = groupExchanges([empty, call(1, [], { system: '' }), call(2, ['q1'], session)])
    expect(g.groups.map((x) => x.exchanges.length)).toEqual([2, 1])
  })
})

describe('tree rows', () => {
  const session = { userId: userId('aaaa-1111') }
  const exchanges = [
    call(0, ['q1'], session),
    call(1, ['q1', 'a1', 'q2'], session),
    call(2, ['q1', 'a1', 'q2 edited'], session),
    call(3, ['q1', 'a1', 'q2', 'a2', 'q3'], session),
    // Compaction of the first path, after its last call: a1 summarised, the rest still sent.
    call(4, ['q1', 'summary', 'q2', 'a2', 'q3', 'a3', 'q4'], session),
    call(5, ['solo']),
    { ...call(6, []), method: 'GET', url: 'https://example.com/health' },
  ]
  const g = groupExchanges(exchanges)
  const render = (rows: ReturnType<typeof buildTreeRows>) =>
    rows.map((r) => `${'  '.repeat(r.depth)}${r.type === 'exchange' ? `#${r.item.exchange.index}` : r.key}`)

  it('nests an edit under the call it left from and keeps a closing compaction in line', () => {
    expect(render(buildTreeRows(g, g.ordered))).toEqual([
      'g1',
      '  #0',
      // The edit kept the history of call 0, so it hangs there, one level in.
      '  g1.2',
      '    #2',
      '  #1',
      '  #3',
      // Nothing of the first path follows the compaction: its calls stay at the same level.
      '  g1.3',
      '  #4',
      'g2',
      '  #5',
      'other',
      '  #6',
    ])
  })

  it('nests a compaction that its parent outlives', () => {
    const outlived = groupExchanges([...exchanges, call(7, ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4'], session)])
    expect(render(buildTreeRows(outlived, outlived.ordered)).slice(4, 9)).toEqual([
      '  #1',
      '  #3',
      '  g1.3',
      '    #4',
      '  #7',
    ])
  })

  it('folds rows and leaves out what the filters hide', () => {
    expect(render(buildTreeRows(g, g.ordered, new Set(['g1.2', 'g2', 'other'])))).toEqual([
      'g1',
      '  #0',
      '  g1.2',
      '  #1',
      '  #3',
      '  g1.3',
      '  #4',
      'g2',
      'other',
    ])
    // Only the edited call passes: its branch and conversation stay, everything else goes.
    const rows = buildTreeRows(g, [g.byIndex.get(2)!])
    expect(render(rows)).toEqual(['g1', '  g1.2', '    #2'])
    expect(rows[0]).toMatchObject({ type: 'group', calls: 1 })
  })

  it('puts the calls of an in-line compaction one level below its row', () => {
    const rows = buildTreeRows(g, g.ordered)
    const at = rows.findIndex((r) => r.key === 'g1.3')
    expect(rows.slice(at, at + 2).map((r) => [r.key, r.depth, r.level])).toEqual([
      ['g1.3', 1, 2],
      ['x4', 1, 3],
    ])
  })

  it('unfolds the rows above an exchange and nothing else', () => {
    const folded = new Set(['g1', 'g1.2', 'g2'])
    expect([...reveal(g, 2, folded)]).toEqual(['g2'])
    expect([...reveal(g, 1, folded)]).toEqual(['g1.2', 'g2'])
    // Nothing above it is folded: the same set, so nothing re-renders.
    expect(reveal(g, 6, folded)).toBe(folded)
  })

  it('lists the rows above an exchange', () => {
    expect(ancestorKeys(g, 2)).toEqual(['g1', 'g1.1', 'g1.2'])
    expect(ancestorKeys(g, 5)).toEqual(['g2', 'g2.1'])
    expect(ancestorKeys(g, 6)).toEqual(['other'])
  })
})
