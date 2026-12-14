import { describe, expect, it } from 'vitest'
import { readTrace } from './reader'
import { placeholder, redactedFileName, redactSse, redactTrace } from './redact'
import { sseEvents } from './sse'
import { fixture } from './testing'
import { modelCall } from './vendors'

const bytes = (s: string) => new TextEncoder().encode(s).length

describe('placeholder', () => {
  it('keeps the UTF-8 length and line breaks', () => {
    const text = 'héllo 📖\nworld'
    expect(placeholder(text)).not.toMatch(/[a-wyz]/)
    expect(bytes(placeholder(text))).toBe(bytes(text))
    expect(placeholder(text).split('\n')).toHaveLength(2)
  })
})

describe('redactTrace', () => {
  for (const name of ['anthropic.jsonl', 'openai-chat.jsonl', 'openai-responses.jsonl', 'gemini.jsonl', 'blobs.jsonl', 'outcomes.jsonl']) {
    it(`removes message content but keeps structure: ${name}`, () => {
      const original = fixture(name)
      const text = redactTrace(original)
      const redacted = readTrace(text, name)
      expect(redacted.header.redacted).toBe(true)
      expect(redacted.exchanges).toHaveLength(original.exchanges.length)
      expect(redacted.blobCount).toBe(original.blobCount)
      expect(redacted.warnings.map((w) => w.kind)).toEqual(original.warnings.map((w) => w.kind))
      redacted.exchanges.forEach((e, i) => {
        const o = original.exchanges[i]
        expect([e.method, e.url, e.outcome, e.duration_ms, e.headers_ms, e.response?.status]).toEqual([
          o.method,
          o.url,
          o.outcome,
          o.duration_ms,
          o.headers_ms,
          o.response?.status,
        ])
        expect(e.request.headers).toEqual(o.request.headers)
        expect(e.response?.body_meta).toEqual(o.response?.body_meta)
        expect(e.response?.events?.map((r) => r[0])).toEqual(o.response?.events?.map((r) => r[0]))
      })
      for (const secret of ['Forge, a coding agent', 'README', 'reading it', '日本語', 'List files', 'a.txt', 'Patched', 'Fix the bug', 'Pune', 'AAAA', 'BBBB', 'tell me', 'half an ans']) {
        expect(text).not.toContain(secret)
      }
    })
  }

  it('keeps roles, tool names, models and stop reasons, so the adapters still work', () => {
    const redacted = readTrace(redactTrace(fixture('anthropic.jsonl')), 'a')
    const call = modelCall(redacted.exchanges[0])!
    expect(call.model).toBe('claude-sonnet-4-5')
    expect(call.messages.map((m) => m.role)).toEqual(['system', 'user'])
    expect(call.reply!.toolCalls[0].name).toBe('read')
    expect(call.reply!.toolCalls[0].id).toBe('toolu_1')
    expect(call.stopReason).toBe('tool_use')
    expect(bytes(call.reply!.contentText)).toBe(bytes('Sure — reading it 📖 now (日本語).'))
  })

  it('recomputes SSE byte ranges so events still slice cleanly', () => {
    const original = fixture('gemini.jsonl').exchanges[0].response!
    const out = redactSse(original.body as string, original.events)
    const events = sseEvents(out.body, out.events)
    expect(events).toHaveLength(3)
    for (const e of events) expect(() => JSON.parse(e.data)).not.toThrow()
    expect(out.events!.map((r) => r[0])).toEqual([300, 320, 340])
  })

  it('names the copy', () => {
    expect(redactedFileName('20261214T060000.000Z-42.jsonl')).toBe('20261214T060000.000Z-42.redacted.jsonl')
    expect(redactedFileName('trace')).toBe('trace.redacted')
  })
})
