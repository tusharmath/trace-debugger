import { describe, expect, it } from 'vitest'
import { BlobStore, MissingBlobError } from './blob'
import { readTrace, TraceFormatError } from './reader'
import { sseEvents, sseFrames } from './sse'
import { fixture, fixtureText } from './testing'

const HEADER =
  '{"type":"header","format":"forge-http-trace","version":1,"started_at":"t","forge_version":"1.2.3","host":"local"}'

describe('readTrace', () => {
  it('reads the header and footer', () => {
    const t = fixture('openai-responses.jsonl')
    expect(t.header.host).toBe('machine:m-123')
    expect(t.header.forge_version).toBe('0.9.0')
    expect(t.footer?.exchanges).toBe(1)
    expect(t.exchanges).toHaveLength(1)
    expect(t.warnings).toEqual([])
  })

  it('rejects a file that is not a v1 trace', () => {
    expect(() => readTrace('{"phase":"request","body":{}}\n', 'old.jsonl')).toThrow(/older Forge trace/)
    expect(() => readTrace('{"type":"exchange"}\n', 'x')).toThrow(TraceFormatError)
    expect(() => readTrace(HEADER.replace('"version":1', '"version":2'), 'x')).toThrow(/version 2/)
    expect(() => readTrace(HEADER.replace('forge-http-trace', 'other'), 'x')).toThrow(/format "other"/)
    expect(() => readTrace('\n\n', 'x')).toThrow(/empty/)
    expect(() => readTrace('{"type":"head', 'x')).toThrow(/line 1 is not valid JSON/)
  })

  it('ignores a malformed body_meta and keeps a bad request blob from hiding the response', () => {
    const line = JSON.stringify({
      type: 'exchange',
      id: '1',
      started_at: 't',
      method: 'POST',
      url: 'https://a/b',
      request: { headers: [], body: [{ $blob: 'sha256:nope' }], body_meta: 'junk' },
      response: { status: 200, headers: [], body: { ok: true } },
      duration_ms: 1,
      outcome: 'complete',
    })
    const t = readTrace(`${HEADER}\n${line}\n{"type":"footer","stopped_at":"t","exchanges":1}`, 'x')
    expect(t.exchanges[0].request.body_meta).toBeUndefined()
    expect(t.exchanges[0].response?.body).toEqual({ ok: true })
    expect(t.warnings).toHaveLength(1)
    expect(t.warnings[0].message).toMatch(/request/)
  })

  it('measures body sizes once, counting blobs at their expanded size', () => {
    const t = fixture('blobs.jsonl')
    const expanded = new TextEncoder().encode(JSON.stringify(t.exchanges[0].request.body)).length
    // Sizes count the body as stored: the two escaped `$blob$` keys are one byte longer each.
    expect(t.exchanges[0].sizes.request).toBe(expanded + 2)
    expect(t.exchanges[0].sizes.response).toBeGreaterThan(0)
    expect(fixture('outcomes.jsonl').exchanges[4].sizes.response).toBeNull()
  })

  it('tolerates a missing footer with a warning', () => {
    const t = fixture('outcomes.jsonl')
    expect(t.footer).toBeNull()
    expect(t.exchanges).toHaveLength(8)
    expect(t.warnings.map((w) => w.kind)).toEqual(['missing-footer'])
  })

  it('reports every outcome and keeps body_meta', () => {
    const t = fixture('outcomes.jsonl')
    expect(new Set(t.exchanges.map((e) => e.outcome))).toEqual(
      new Set(['complete', 'dropped', 'timeout', 'aborted', 'error']),
    )
    const png = t.exchanges.find((e) => e.url.endsWith('.png'))!
    expect(png.response?.body).toBeUndefined()
    expect(png.response?.body_meta).toEqual({ content_type: 'image/png', size: 20480, sha256: 'ab'.repeat(32) })
    const timeout = t.exchanges.find((e) => e.outcome === 'timeout')!
    expect(timeout.response).toBeUndefined()
    expect(timeout.error).toBe('upstream timed out')
  })

  it('warns on a half-written last line and a wrong footer count', () => {
    const text = `${HEADER}\n{"type":"footer","stopped_at":"t","exchanges":3}\n{"type":"exch`
    const t = readTrace(text, 'x')
    expect(t.warnings.map((w) => w.kind)).toEqual(['malformed-line', 'footer-count'])
  })

  it('keeps an exchange whose blob is missing, with a warning', () => {
    const line =
      '{"type":"exchange","id":"1","started_at":"t","method":"POST","url":"https://a/b","request":{"headers":[],"body":[{"$blob":"sha256:nope"}]},"duration_ms":1,"outcome":"complete"}'
    const t = readTrace(`${HEADER}\n${line}\n{"type":"footer","stopped_at":"t","exchanges":1}`, 'x')
    expect(t.exchanges).toHaveLength(1)
    expect(t.warnings[0].kind).toBe('missing-blob')
  })
})

describe('blob expansion', () => {
  it('expands nested references and undoes escapes', () => {
    const t = fixture('blobs.jsonl')
    expect(t.blobCount).toBe(2)
    expect(t.warnings).toEqual([])
    const messages = (t.exchanges[0].request.body as { messages: unknown[] }).messages
    // Blob B holds a reference to blob A: both expand.
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'A'.repeat(1100) },
        { type: 'text', text: 'B'.repeat(1100) },
      ],
    })
    // An inner array's element was replaced before its parent.
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'A'.repeat(1100) }] },
        { $blob: 'literal in a prompt' },
      ],
    })
    // `$blob$$` was a literal `$blob$` in the traced prompt.
    expect(messages[3]).toEqual({ role: 'user', content: [{ type: 'text', text: 'escaped twice' }, { $blob$: 1 }] })
    // The same blob in a later exchange is the same expanded value.
    expect((t.exchanges[1].request.body as { messages: unknown[] }).messages[1]).toBe(messages[1])
  })

  it('leaves multi-key $blob objects alone and throws on unknown hashes and cycles', () => {
    const store = new BlobStore()
    expect(store.expand({ $blob: 1, other: 2 })).toEqual({ $blob: 1, other: 2 })
    expect(store.expand({ $blob: 7 })).toEqual({ $blob: 7 })
    expect(() => store.expand([{ $blob: 'sha256:x' }])).toThrow(MissingBlobError)
    store.define('sha256:a', [{ $blob: 'sha256:b' }])
    store.define('sha256:b', [{ $blob: 'sha256:a' }])
    expect(() => store.expand({ $blob: 'sha256:a' })).toThrow(/refers to itself/)
  })
})

describe('sseEvents', () => {
  it('slices events by UTF-8 byte offsets, not string indices', () => {
    // "data: é\n\n" is 10 bytes but 9 UTF-16 units: string slicing would drift.
    const body = 'data: é\n\ndata: 2\r\n\r\ndata: 3'
    const events = sseEvents(body, [
      [20, 0, 10],
      [20, 10, 21],
      [20, 21, 28],
    ])
    expect(events.map((e) => e.data)).toEqual(['é', '2', '3'])
  })

  it('reads multibyte deltas from a recorded stream', () => {
    const t = fixture('anthropic.jsonl')
    const response = t.exchanges[0].response!
    const events = sseEvents(response.body as string, response.events)
    expect(events).toHaveLength(14)
    expect(events[6].data).toContain('日本語')
    expect(events[6].offsetMs).toBe(260)
    expect(fixtureText('anthropic.jsonl')).toContain('📖')
  })

  it('splits a stream that has no recorded ranges', () => {
    const events = sseEvents('event: a\ndata: 1\n\ndata: 2\ndata: 3\n\n')
    expect(events.map((e) => [e.event, e.data])).toEqual([
      ['a', '1'],
      ['message', '2\n3'],
    ])
  })

  it('frames like the recorder: CRLF, CR and LF each end a line (M1)', () => {
    // A single CRLF inside an event must not split it; LF then CRLF closes it.
    const body = 'data: 1\r\ndata: 2\r\n\r\ndata: 3\n\r\ndata: 4\r\rdata: 5'
    expect(sseEvents(body).map((e) => e.data)).toEqual(['1\n2', '3', '4', '5'])
    expect(sseFrames(body)).toEqual(['data: 1\r\ndata: 2\r\n\r\n', 'data: 3\n\r\n', 'data: 4\r\r', 'data: 5'])
  })

  it('skips comment-only and empty events (M1)', () => {
    expect(sseEvents(': keep-alive\n\n\n\ndata: x\n\n').map((e) => e.data)).toEqual(['x'])
    expect(sseEvents(': ping\n\n', [[1, 0, 8]])).toEqual([])
  })
})
