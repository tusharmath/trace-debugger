import { describe, expect, it } from 'vitest'
import { groupExchanges } from './group'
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
    expect(reply.toolCalls).toEqual([expect.objectContaining({ id: 'toolu_1', name: 'read', args: { path: 'README.md' } })])
    expect(reply.events[0]).toMatchObject({ kind: 'reasoning', detail: 'Need the file first.' })
    expect(call.stopReason).toBe('tool_use')
    expect(call.usage).toMatchObject({ input: 120, output: 42, total: 162, cacheRead: 100 })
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
    expect(assistant.toolCalls[0]).toMatchObject({ id: 'fc_1', name: 'shell', args: { command: ['cat', 'a.rs'] }, status: 'ok', result: 'fn main() {}' })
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
    expect(call.messages[2].toolCalls[0]).toMatchObject({ name: 'weather', args: { city: 'Pune' }, status: 'ok', result: { temp: 31 } })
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
