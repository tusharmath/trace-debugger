import { describe, expect, it } from 'vitest'
import { groupExchanges } from './group'
import type { Exchange } from './format'
import { readTrace } from './reader'
import { fixture } from './testing'
import { detectVendor, modelCall } from './vendors'

describe('vendor detection', () => {
  it('picks the vendor by host and path', () => {
    expect(detectVendor(fixture('anthropic.jsonl').exchanges[0])).toBe('anthropic')
    expect(detectVendor(fixture('openai-chat.jsonl').exchanges[0])).toBe('openai-chat')
    expect(detectVendor(fixture('openai-responses.jsonl').exchanges[0])).toBe('openai-responses')
    expect(detectVendor(fixture('gemini.jsonl').exchanges[0])).toBe('gemini')
  })

  it('falls back to the body shape and ignores non-model calls', () => {
    const [github, png, mcp] = fixture('outcomes.jsonl').exchanges
    expect(detectVendor(github)).toBeNull()
    expect(detectVendor(png)).toBeNull()
    expect(detectVendor(mcp)).toBeNull()
    const base = fixture('openai-chat.jsonl').exchanges[0]
    expect(detectVendor({ ...base, url: 'https://gateway.local/llm' })).toBe('openai-chat')
    const anthropic = fixture('anthropic.jsonl').exchanges[0]
    expect(detectVendor({ ...anthropic, url: 'https://proxy.local/x' })).toBe('anthropic')
    const gemini = fixture('gemini.jsonl').exchanges[0]
    expect(detectVendor({ ...gemini, url: 'https://proxy.local/x' })).toBe('gemini')
  })
})

describe('Anthropic adapter', () => {
  it('reassembles a streamed reply with thinking, text and a tool call', () => {
    const call = modelCall(fixture('anthropic.jsonl').exchanges[0])!
    expect(call.model).toBe('claude-sonnet-4-5')
    expect(call.streamed).toBe(true)
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user'])
    expect(call.messages[0].contentText).toBe('You are Forge, a coding agent.')
    expect(call.tools).toEqual([expect.objectContaining({ name: 'read', description: 'Read a file' })])
    const reply = call.reply!
    expect(reply.contentText).toBe('Sure — reading it 📖 now (日本語).')
    expect(reply.toolCalls).toEqual([
      expect.objectContaining({ id: 'toolu_1', name: 'read', args: { path: 'README.md' } }),
    ])
    expect(reply.events[0]).toMatchObject({ kind: 'reasoning', detail: 'Need the file first.' })
    expect(call.stopReason).toBe('tool_use')
    expect(call.usage).toMatchObject({ input: 120, output: 42, total: 262, cacheRead: 100 })
    expect(call.sessionKey).toBe('x-claude-code-session-id:sess-abc')
  })

  it('links tool results to calls and reads a JSON reply', () => {
    const call = modelCall(fixture('anthropic.jsonl').exchanges[1])!
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(call.messages[2].toolCalls[0]).toMatchObject({ status: 'ok', result: '# Trace debugger\nA viewer.' })
    expect(call.reply!.contentText).toBe('It is a viewer for traces.')
    expect(call.stopReason).toBe('end_turn')
    expect(call.streamed).toBe(false)
    expect(call.reply!.parentId).toBe(call.messages[3].id)
  })

  it('keeps a partial reply from a dropped stream and explains errors', () => {
    const t = fixture('outcomes.jsonl')
    const dropped = modelCall(t.exchanges[3])!
    expect(dropped.reply!.contentText).toBe('half an ans')
    expect(dropped.reply!.errors.join()).toMatch(/dropped/)
    const overloaded = modelCall(t.exchanges[7])!
    expect(overloaded.reply).toBeNull()
    expect(overloaded.replyNote).toBe('overloaded_error: Overloaded')
    const timeout = modelCall(t.exchanges[4])!
    expect(timeout.replyNote).toMatch(/No response: timeout/)
  })
})

describe('OpenAI chat adapter', () => {
  it('accumulates streamed text and tool-call argument fragments', () => {
    const call = modelCall(fixture('openai-chat.jsonl').exchanges[0])!
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user'])
    expect(call.tools[0]).toMatchObject({ name: 'shell', description: 'Run a command' })
    expect(call.reply!.contentText).toBe('Running ls…')
    expect(call.reply!.toolCalls[0]).toMatchObject({ id: 'call_1', name: 'shell', args: { cmd: 'ls' } })
    expect(call.stopReason).toBe('tool_calls')
    expect(call.usage).toMatchObject({ input: 50, output: 12, total: 62 })
  })

  it('reads tool messages and a JSON reply', () => {
    const call = modelCall(fixture('openai-chat.jsonl').exchanges[1])!
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(call.messages[2].toolCalls[0]).toMatchObject({ status: 'ok', result: 'a.txt\nb.txt' })
    expect(call.reply!.contentText).toBe('Two files: a.txt and b.txt.')
    expect(call.stopReason).toBe('stop')
  })
})

describe('OpenAI Responses adapter', () => {
  it('maps input items and the completed response', () => {
    const call = modelCall(fixture('openai-responses.jsonl').exchanges[0])!
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    const assistant = call.messages[2]
    expect(assistant.events[0]).toMatchObject({ kind: 'reasoning', detail: 'Looked at code' })
    expect(assistant.toolCalls[0]).toMatchObject({
      id: 'fc_1',
      name: 'shell',
      args: { command: ['cat', 'a.rs'] },
      status: 'ok',
      result: 'fn main() {}',
    })
    expect(call.reply!.contentText).toBe('Patched it ✅')
    expect(call.usage).toMatchObject({ input: 300, output: 20, cacheRead: 256 })
    expect(call.stopReason).toBe('completed')
    // A session header wins over prompt_cache_key.
    expect(call.sessionKey).toBe('session_id:codex-sess-1')
  })
})

describe('Gemini adapter', () => {
  it('reads contents, matches function responses by name and joins streamed parts', () => {
    const call = modelCall(fixture('gemini.jsonl').exchanges[0])!
    expect(call.model).toBe('gemini-2.5-pro')
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(call.messages[2].toolCalls[0]).toMatchObject({
      name: 'weather',
      args: { city: 'Pune' },
      status: 'ok',
      result: { temp: 31 },
    })
    expect(call.tools[0]).toMatchObject({ name: 'weather' })
    expect(call.reply!.contentText).toBe('It is 31°C in Pune.')
    expect(call.reply!.events[0]).toMatchObject({ kind: 'reasoning' })
    expect(call.stopReason).toBe('STOP')
    expect(call.usage).toMatchObject({ input: 40, output: 7, total: 47 })
  })
})

describe('groupExchanges', () => {
  it('groups by session id first', () => {
    const g = groupExchanges(fixture('anthropic.jsonl').exchanges)
    expect(g.groups).toHaveLength(1)
    expect(g.groups[0]).toMatchObject({ basis: 'session', label: 'x-claude-code-session-id:sess-abc' })
    expect(g.groups[0].exchanges).toHaveLength(2)
  })

  it('groups by message-prefix continuity without a session', () => {
    const g = groupExchanges(fixture('openai-chat.jsonl').exchanges)
    expect(g.groups).toHaveLength(1)
    expect(g.groups[0].basis).toBe('prefix')
    expect(g.groups[0].label).toBe('gpt-4.1 · List files')
    expect(g.groups[0].exchanges).toHaveLength(2)
  })

  it('keeps non-model calls ungrouped and unrelated calls apart', () => {
    const g = groupExchanges(fixture('outcomes.jsonl').exchanges)
    expect(g.ungrouped.map((a) => a.exchange.index)).toEqual([0, 1, 2])
    // Five model calls with different first messages: five groups.
    expect(g.groups).toHaveLength(5)
  })
})

const HEADER =
  '{"type":"header","format":"forge-http-trace","version":1,"started_at":"t","forge_version":"1","host":"local"}'

/** A trace of one streamed exchange to `url`, with SSE `events` given as [event, data] pairs. */
function streamed(
  url: string,
  request: object,
  events: [string | null, object | string][],
  outcome = 'complete',
): Exchange {
  let body = ''
  const ranges: [number, number, number][] = []
  const enc = (s: string) => new TextEncoder().encode(s).length
  events.forEach(([name, data], i) => {
    const start = enc(body)
    body += `${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
    ranges.push([10 * (i + 1), start, enc(body)])
  })
  const line = {
    type: 'exchange',
    id: '1',
    started_at: 't',
    method: 'POST',
    url,
    request: { headers: [['content-type', 'application/json']], body: request },
    response: { status: 200, headers: [['content-type', 'text/event-stream']], body, events: ranges },
    duration_ms: 1,
    outcome,
  }
  return readTrace(`${HEADER}\n${JSON.stringify(line)}\n`, 'x').exchanges[0]
}

describe('cut-short streams', () => {
  it('Anthropic keeps tool_use arguments that arrived before the cut (M5)', () => {
    const e = streamed(
      'https://api.anthropic.com/v1/messages',
      { model: 'm', messages: [{ role: 'user', content: 'q' }] },
      [
        [
          'content_block_start',
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} },
          },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"query":"rust"}' },
          },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'content_block_start',
          {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 't1', name: 'read', input: {} },
          },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"path":"a.rs"}' },
          },
        ],
      ],
      'dropped',
    )
    const reply = modelCall(e)!.reply!
    expect(reply.toolCalls.map((c) => [c.name, c.args])).toEqual([
      ['web_search', { query: 'rust' }],
      ['read', { path: 'a.rs' }],
    ])
  })

  it('Anthropic usage total includes cache tokens', () => {
    const call = modelCall(fixture('anthropic.jsonl').exchanges[0])!
    expect(call.usage!.total).toBe(120 + 42 + 100)
  })

  it('Responses accumulates items by output_index when there is no final response (M6)', () => {
    const e = streamed(
      'https://api.openai.com/v1/responses',
      { model: 'm', input: 'q' },
      [
        [
          'response.output_item.added',
          { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', summary: [] } },
        ],
        [
          'response.reasoning_summary_text.delta',
          { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Think' },
        ],
        [
          'response.reasoning_summary_text.delta',
          { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'ing' },
        ],
        [
          'response.output_item.added',
          {
            type: 'response.output_item.added',
            output_index: 1,
            item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '' },
          },
        ],
        [
          'response.function_call_arguments.delta',
          { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"cmd":' },
        ],
        [
          'response.function_call_arguments.delta',
          { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"ls"}' },
        ],
        [
          'response.output_item.done',
          {
            type: 'response.output_item.done',
            output_index: 1,
            item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' },
          },
        ],
        [
          'response.output_item.added',
          {
            type: 'response.output_item.added',
            output_index: 2,
            item: { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: '' },
          },
        ],
        [
          'response.custom_tool_call_input.delta',
          { type: 'response.custom_tool_call_input.delta', output_index: 2, delta: '*** Begin' },
        ],
        [
          'response.output_item.added',
          {
            type: 'response.output_item.added',
            output_index: 3,
            item: { type: 'message', role: 'assistant', content: [] },
          },
        ],
        [
          'response.content_part.added',
          {
            type: 'response.content_part.added',
            output_index: 3,
            content_index: 0,
            part: { type: 'output_text', text: '' },
          },
        ],
        [
          'response.output_text.delta',
          { type: 'response.output_text.delta', output_index: 3, content_index: 0, delta: 'Half an ' },
        ],
        [
          'response.output_text.delta',
          { type: 'response.output_text.delta', output_index: 3, content_index: 0, delta: 'answer' },
        ],
      ],
      'dropped',
    )
    const call = modelCall(e)!
    const reply = call.reply!
    expect(reply.contentText).toBe('Half an answer')
    expect(reply.events[0]).toMatchObject({ kind: 'reasoning', detail: 'Thinking' })
    expect(reply.toolCalls.map((c) => [c.name, c.args])).toEqual([
      ['shell', { cmd: 'ls' }],
      ['apply_patch', '*** Begin'],
    ])
    expect(call.stopReason).toBeUndefined()
  })

  it('Responses uses the accumulated items when the final response has no output (M6)', () => {
    const e = streamed('https://api.openai.com/v1/responses', { model: 'm', input: 'q' }, [
      [
        'response.output_text.delta',
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'kept' },
      ],
      [
        'response.completed',
        {
          type: 'response.completed',
          response: { model: 'm', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 2 } },
        },
      ],
    ])
    const call = modelCall(e)!
    expect(call.reply!.contentText).toBe('kept')
    expect(call.usage).toMatchObject({ input: 1, output: 2 })
  })
})

describe('Gemini details', () => {
  it('coalesces streamed thought parts and reads snake_case parts and errors', () => {
    const e = streamed(
      'https://x.googleapis.com/v1/models/g:streamGenerateContent?alt=sse',
      { contents: [{ role: 'user', parts: [{ text: 'q' }] }] },
      [
        [null, { candidates: [{ content: { role: 'model', parts: [{ text: 'a', thought: true }] } }] }],
        [
          null,
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'b', thought: true }, { function_call: { name: 'f', args: { x: 1 } } }],
                },
              },
            ],
          },
        ],
        [
          null,
          {
            candidates: [{ content: { parts: [{ text: 'done' }] }, finish_reason: 'STOP' }],
            usage_metadata: { prompt_token_count: 3 },
          },
        ],
      ],
    )
    const call = modelCall(e)!
    expect(call.reply!.events.filter((ev) => ev.kind === 'reasoning').map((ev) => ev.detail)).toEqual(['ab'])
    expect(call.reply!.toolCalls[0]).toMatchObject({ name: 'f', args: { x: 1 } })
    expect(call.stopReason).toBe('STOP')
    expect(call.usage!.input).toBe(3)
  })

  it('explains array-wrapped and string errors', () => {
    const base = fixture('gemini.jsonl').exchanges[0]
    const wrap = (body: unknown) => ({
      ...base,
      response: {
        status: 429,
        headers: [['content-type', 'application/json']] as [string, string][],
        body: body as never,
      },
    })
    expect(modelCall(wrap([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } }]))!.replyNote).toBe(
      'RESOURCE_EXHAUSTED: quota',
    )
    expect(modelCall(wrap({ error: 'bad key' }))!.replyNote).toBe('bad key')
  })
})

describe('non-model endpoints', () => {
  it('a messages array needs chat roles to count as a model call', () => {
    const base = fixture('openai-chat.jsonl').exchanges[1]
    const at = (body: object) => ({
      ...base,
      url: 'https://svc.example.com/rpc',
      request: { ...base.request, body: body as never },
    })
    expect(detectVendor(at({ messages: [{ role: 'user', content: 'x' }] }))).toBe('openai-chat')
    expect(detectVendor(at({ messages: [{ id: 1, text: 'chat log' }] }))).toBeNull()
    expect(detectVendor(at({ messages: [] }))).toBeNull()
  })

  it('reads a bare {detail} error', () => {
    const base = fixture('openai-responses.jsonl').exchanges[0]
    const call = modelCall({
      ...base,
      response: {
        status: 400,
        headers: [['content-type', 'application/json']],
        body: { detail: 'model not supported' },
      },
    })!
    expect(call.replyNote).toBe('model not supported')
  })

  it('embeddings, moderations and token counts are not model calls', () => {
    const base = fixture('openai-chat.jsonl').exchanges[1]
    for (const path of ['/v1/embeddings', '/v1/moderations', '/v1/messages/count_tokens']) {
      expect(detectVendor({ ...base, url: `https://api.example.com${path}` })).toBeNull()
    }
    expect(detectVendor({ ...base, url: 'https://g.googleapis.com/v1/models/e:embedContent' })).toBeNull()
  })
})

describe('ordering (M2)', () => {
  it('orders by started_at, then numeric id, then file position; looks up by index', () => {
    const t = fixture('outcomes.jsonl')
    const at = (e: Exchange, started_at: string, id: string): Exchange => ({ ...e, started_at, id })
    const [a, b, c, d] = t.exchanges
    // File order is completion order: a finished first but started last.
    const exchanges = [
      at(a, '2026-01-01T00:00:03.000Z', '1'),
      at(b, '2026-01-01T00:00:01.000Z', '10'),
      at(c, '2026-01-01T00:00:01.000Z', '9'),
      at(d, '2026-01-01T00:00:02.000Z', '2'),
    ]
    const g = groupExchanges(exchanges)
    expect(g.ordered.map((x) => x.exchange.index)).toEqual([2, 1, 3, 0])
    expect(g.byIndex.get(0)!.exchange.id).toBe('1')
    expect(g.byIndex.get(2)!.exchange.id).toBe('9')
  })
})
