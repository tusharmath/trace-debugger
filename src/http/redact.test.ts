import { describe, expect, it } from 'vitest'
import { groupExchanges } from './group'
import { readTrace } from './reader'
import { placeholder, redactedFileName, redactError, redactTrace, redactUrl } from './redact'
import { sseEvents } from './sse'
import { fixture, fixtureText } from './testing'
import { detectVendor, modelCall } from './vendors'
import { utf8Length } from './utf8'

const bytes = (s: string) => new TextEncoder().encode(s).length

/** Every distinct `LEAK_<n>_<where>` marker in a text. */
function markers(text: string): string[] {
  return [...new Set(text.match(/LEAK_\d+_[a-z0-9]+/g) ?? [])].sort()
}

describe('placeholder', () => {
  it('keeps the UTF-8 length and line breaks', () => {
    const text = 'héllo 📖\r\nworld\u4e16'
    expect(placeholder(text)).toMatch(/^[x\r\n]+$/)
    expect(bytes(placeholder(text))).toBe(bytes(text))
    expect(placeholder(text).split('\r\n')).toHaveLength(2)
  })

  it('measures like TextEncoder, lone surrogates included', () => {
    for (const s of ['', 'a', 'é', '€', '📖', '\ud800', 'a\udc00b', '日本語 ok']) {
      expect(utf8Length(s)).toBe(bytes(s))
      expect(bytes(placeholder(s))).toBe(bytes(s))
    }
  })
})

describe('redactTrace: no marker survives (C1, C2, C3)', () => {
  const original = fixture('leaks.jsonl')
  const text = redactTrace(original)
  const redacted = readTrace(text, 'leaks.jsonl')

  it('has markers in every risky position to begin with', () => {
    expect(markers(fixtureText('leaks.jsonl')).length).toBeGreaterThan(90)
  })

  it('removes every marker', () => {
    expect(markers(text)).toEqual([])
  })

  it('still reads back with the same exchanges, vendors and grouping', () => {
    expect(redacted.warnings).toEqual(original.warnings)
    expect(redacted.exchanges.map(detectVendor)).toEqual(original.exchanges.map(detectVendor))
    const before = groupExchanges(original.exchanges)
    const after = groupExchanges(redacted.exchanges)
    const shape = (g: typeof before) => g.groups.map((x) => [x.basis, x.exchanges.map((a) => a.exchange.index)])
    expect(shape(after)).toEqual(shape(before))
    expect(after.groups[0].label).toBe('x-claude-code-session-id:session-1')
  })

  it('keeps structure: roles, tool names, ids, models, stop reasons, usage', () => {
    const call = modelCall(redacted.exchanges[0])!
    expect(call.model).toBe('claude-sonnet-4-5')
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(call.messages[2].toolCalls.map((c) => [c.id, c.name])).toEqual([
      ['toolu_1', 'write'],
      ['toolu_b', 'write'],
    ])
    expect(call.reply!.toolCalls[0]).toMatchObject({ id: 'toolu_2', name: 'write' })
    expect(call.stopReason).toBe('stop_sequence')
    expect(call.usage).toMatchObject({ input: 3, output: 9 })
    expect(call.sessionKey).toBe('x-claude-code-session-id:session-1')
  })

  it('keeps diagnostic headers and header names; replaces other values', () => {
    const headers = redacted.exchanges[0].response!.headers
    expect(headers).toContainEqual(['content-type', 'text/event-stream'])
    expect(headers).toContainEqual(['anthropic-ratelimit-requests-remaining', '42'])
    expect(headers).toContainEqual(['chatgpt-account-id', '[redacted]'])
    expect(headers).toContainEqual(['set-cookie', '[removed]'])
  })

  it('redacts the URL query, non-model paths, the machine id and errors', () => {
    expect(redacted.header.host).toBe('machine:[redacted]')
    expect(redacted.exchanges[0].url).toBe('https://api.anthropic.com/v1/messages?beta=[redacted]')
    expect(redacted.exchanges[4].url).toBe('https://api.github.com/repos/[redacted]/[redacted]?per_page=[redacted]&token=[redacted]')
    expect(redacted.exchanges[1].error).toBe('connection reset: [redacted]')
  })

  it('keeps SSE events aligned with their byte ranges, every data line prefixed', () => {
    const response = redacted.exchanges[0].response!
    const events = sseEvents(response.body as string, response.events)
    expect(events.map((e) => e.event)).toContain('content_block_start')
    for (const e of events) expect(e.raw.endsWith('\n\n')).toBe(true)
    const lines = (response.body as string).split('\n').filter((l) => l !== '')
    for (const line of lines) expect(line).toMatch(/^(data: |event: |id: |:)/)
    expect(response.events!.map((r) => r[0])).toEqual(original.exchanges[0].response!.events!.map((r) => r[0]))
  })

  it('redacts a blob with the spec of the position it is used at', () => {
    const blob = redacted.source.find((l) => l.value.type === 'blob')!.value.value as { type: string; name: string; input: object }
    expect(blob.type).toBe('tool_use')
    expect(blob.name).toBe('write')
    expect(JSON.stringify(blob.input)).not.toMatch(/LEAK/)
  })
})

describe('redactTrace on the vendor fixtures', () => {
  for (const name of ['anthropic.jsonl', 'openai-chat.jsonl', 'openai-responses.jsonl', 'gemini.jsonl', 'blobs.jsonl', 'outcomes.jsonl']) {
    it(`keeps the shape and removes the text: ${name}`, () => {
      const original = fixture(name)
      const text = redactTrace(original)
      const redacted = readTrace(text, name)
      expect(redacted.header.redacted).toBe(true)
      expect(redacted.exchanges).toHaveLength(original.exchanges.length)
      expect(redacted.blobCount).toBe(original.blobCount)
      expect(redacted.warnings.map((w) => w.kind)).toEqual(original.warnings.map((w) => w.kind))
      redacted.exchanges.forEach((e, i) => {
        const o = original.exchanges[i]
        expect([e.method, e.outcome, e.duration_ms, e.headers_ms, e.response?.status, e.response?.body_meta]).toEqual([
          o.method,
          o.outcome,
          o.duration_ms,
          o.headers_ms,
          o.response?.status,
          o.response?.body_meta,
        ])
        expect(detectVendor(e)).toBe(detectVendor(o))
        expect(e.response?.events?.map((r) => r[0])).toEqual(o.response?.events?.map((r) => r[0]))
      })
      for (const secret of ['Forge, a coding agent', 'README', 'reading it', '日本語', 'List files', 'a.txt', 'Patched', 'Fix the bug', 'Pune', 'AAAA', 'BBBB', 'tell me', 'half an ans', 'tailcallhq', 'Overloaded']) {
        expect(text).not.toContain(secret)
      }
    })
  }

  it('keeps the reply length so sizes still compare', () => {
    const redacted = readTrace(redactTrace(fixture('anthropic.jsonl')), 'a')
    const call = modelCall(redacted.exchanges[0])!
    expect(bytes(call.reply!.contentText)).toBe(bytes('Sure — reading it 📖 now (日本語).'))
  })
})

describe('pieces', () => {
  it('redactUrl keeps model paths and query names only', () => {
    expect(redactUrl('https://h.dev/v1/models/x:streamGenerateContent?alt=sse&key=K', true)).toBe('https://h.dev/v1/models/x:streamGenerateContent?alt=[redacted]&key=[redacted]')
    expect(redactUrl('https://api.github.com/repos/o/r/pulls', false)).toBe('https://api.github.com/repos/[redacted]/[redacted]/[redacted]')
    expect(redactUrl('not a url', false)).toBe('[redacted]')
  })

  it('redactError keeps only a short error class', () => {
    expect(redactError('upstream timed out')).toBe('[redacted]')
    expect(redactError('error sending request: /Users/me/secret')).toBe('error sending request: [redacted]')
    expect(redactError('https://host/path: oops')).toBe('[redacted]')
  })

  it('names the copy', () => {
    expect(redactedFileName('20261214T060000.000Z-42.jsonl')).toBe('20261214T060000.000Z-42.redacted.jsonl')
    expect(redactedFileName('trace')).toBe('trace.redacted')
  })
})
