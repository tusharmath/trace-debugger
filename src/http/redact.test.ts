import { describe, expect, it } from 'vitest'
import { groupExchanges } from './group'
import { readTrace } from './reader'
import { meetSpecs, VENDOR_SPECS, type MeetMemo } from './redact/spec'
import { placeholder, redactContentType, redactedFileName, redactError, redactTrace, redactUrl } from './redact'
import { sseEvents } from './sse'
import { fixture, fixtureText } from './testing'
import { detectVendor, modelCall } from './vendors'
import { utf8Length } from './utf8'
import { userIdSession } from './session'

const bytes = (s: string) => new TextEncoder().encode(s).length

/** Every distinct `LEAK_<n>_<where>` marker in a text. */
function markers(text: string): string[] {
  return [...new Set((text.match(/leak_\d+_[a-z0-9]+/gi) ?? []).map((m) => m.toUpperCase()))].sort()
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
    expect(markers(fixtureText('leaks.jsonl')).length).toBeGreaterThan(130)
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

  it('keeps diagnostic header names and values only; other names are numbered (M3)', () => {
    const headers = redacted.exchanges[0].response!.headers
    expect(headers).toContainEqual(['content-type', 'text/event-stream; charset=utf-8'])
    expect(headers).toContainEqual(['anthropic-ratelimit-requests-remaining', '42'])
    expect(headers).toContainEqual(['set-cookie', '[removed]'])
    // A rate-limit header holding an email, and a name that only contains "ratelimit".
    expect(headers).toContainEqual(['x-ratelimit-owner', '[redacted]'])
    const names = headers.map(([n]) => n)
    expect(names).not.toContain('chatgpt-account-id')
    expect(names).not.toContain('x-my-ratelimit-thing')
    for (const n of names)
      expect(n).toMatch(/^(content-type|set-cookie|x-ratelimit-owner|anthropic-ratelimit-[a-z-]+|x-redacted-\d+)$/)
    // The same unknown name gets the same number across exchanges (x-custom-auth, referer, user-agent).
    const req = (i: number) => redacted.exchanges[i].request.headers.map(([n]) => n)
    expect(req(0).slice(3, 6)).toEqual(req(7).slice(3, 6))
    expect(req(0)[7]).not.toBe(req(7)[7])
    expect(req(0)).toContain('x-claude-code-session-id')
    expect(req(0)).toContain('authorization')
  })

  it('drops unknown envelope fields on every line type (M1)', () => {
    const allowed: Record<string, string[]> = {
      header: ['type', 'format', 'version', 'started_at', 'forge_version', 'host', 'redacted'],
      blob: ['type', 'hash', 'value'],
      exchange: [
        'type',
        'id',
        'started_at',
        'method',
        'url',
        'request',
        'response',
        'headers_ms',
        'first_byte_ms',
        'duration_ms',
        'outcome',
        'error',
      ],
      footer: ['type', 'stopped_at', 'exchanges'],
    }
    for (const raw of text.trim().split('\n')) {
      const line = JSON.parse(raw) as Record<string, unknown>
      for (const k of Object.keys(line)) expect(allowed[line.type as string]).toContain(k)
      if (line.type !== 'exchange') continue
      for (const part of [line.request, line.response] as (Record<string, unknown> | undefined)[]) {
        if (!part) continue
        for (const k of Object.keys(part)) expect(['status', 'headers', 'body', 'body_meta', 'events']).toContain(k)
        const meta = part.body_meta as Record<string, unknown> | undefined
        if (meta) expect(Object.keys(meta).sort()).toEqual(['content_type', 'sha256', 'size'])
      }
    }
    expect(redacted.exchanges[8].response!.body_meta!.content_type).toBe('image/png')
    expect(redacted.exchanges[8].response!.headers).toContainEqual(['content-type', 'image/png'])
  })

  it('redacts ids in model URLs, valueless query tokens and secret first segments (M2)', () => {
    expect(redacted.exchanges[8].url).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/[redacted]/locations/[redacted]/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=[redacted]&[redacted]',
    )
    expect(redacted.exchanges[9].url).toBe(
      'https://contoso.openai.azure.com/openai/deployments/[redacted]/chat/completions?api-version=[redacted]',
    )
    expect(redacted.exchanges[10].url).toBe(
      'https://llm.gateway.dev/tenants/[redacted]/orgs/[redacted]/v1/chat/completions',
    )
    expect(redacted.exchanges[11].url).toBe('https://files.example.com/[redacted]?[redacted]')
    expect(redacted.exchanges[12].url).toBe('https://files.example.com/[redacted]/[redacted]')
  })

  it('keeps no host, port or address from errors (M5)', () => {
    expect(redacted.exchanges[8].error).toBe('error trying to connect: [redacted]')
    expect(redacted.exchanges[9].error).toBe('[redacted]')
    expect(redacted.exchanges[10].error).toBe('connect error: [redacted]')
  })

  it('redacts the URL query, non-model paths, the machine id and errors', () => {
    expect(redacted.header.host).toBe('machine:[redacted]')
    expect(redacted.exchanges[0].url).toBe('https://api.anthropic.com/v1/messages?beta=[redacted]')
    expect(redacted.exchanges[4].url).toBe(
      'https://api.github.com/repos/[redacted]/[redacted]?per_page=[redacted]&token=[redacted]',
    )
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
    const blob = redacted.source.find((l) => l.value.type === 'blob')!.value.value as {
      type: string
      name: string
      input: object
    }
    expect(blob.type).toBe('tool_use')
    expect(blob.name).toBe('write')
    expect(JSON.stringify(blob.input)).not.toMatch(/LEAK/)
  })
})

describe('redactTrace on the vendor fixtures', () => {
  for (const name of [
    'anthropic.jsonl',
    'openai-chat.jsonl',
    'openai-responses.jsonl',
    'gemini.jsonl',
    'blobs.jsonl',
    'outcomes.jsonl',
  ]) {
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
      for (const secret of [
        'Forge, a coding agent',
        'README',
        'reading it',
        '日本語',
        'List files',
        'a.txt',
        'Patched',
        'Fix the bug',
        'Pune',
        'AAAA',
        'BBBB',
        'tell me',
        'half an ans',
        'tailcallhq',
        'Overloaded',
      ]) {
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
    expect(redactUrl('https://h.dev/v1/models/x:streamGenerateContent?alt=sse&key=K', true)).toBe(
      'https://h.dev/v1/models/x:streamGenerateContent?alt=[redacted]&key=[redacted]',
    )
    expect(redactUrl('https://api.github.com/repos/o/r/pulls', false)).toBe(
      'https://api.github.com/repos/[redacted]/[redacted]/[redacted]',
    )
    expect(redactUrl('not a url', false)).toBe('[redacted]')
    expect(redactUrl('https://api.github.com/repos', false)).toBe('https://api.github.com/repos')
    expect(redactUrl('https://h.dev/abcdef1234567', false)).toBe('https://h.dev/[redacted]')
    expect(redactUrl('https://h.dev/hunter', false)).toBe('https://h.dev/[redacted]')
    expect(redactUrl('https://h.dev/v1/x?a%20b=1&ok=2&=3', true)).toBe(
      'https://h.dev/v1/x?[redacted]&ok=[redacted]&[redacted]',
    )
  })

  it('redactError keeps only a short error class', () => {
    expect(redactError('upstream timed out')).toBe('[redacted]')
    expect(redactError('error sending request: /Users/me/secret')).toBe('error sending request: [redacted]')
    expect(redactError('https://host/path: oops')).toBe('[redacted]')
    expect(redactError('api.example.com:443: refused')).toBe('[redacted]')
    expect(redactError('10.0.0.1:443')).toBe('[redacted]')
    expect(redactError('dns error: failed to lookup')).toBe('dns error: [redacted]')
  })

  it('redactContentType keeps the MIME type and charset only', () => {
    expect(redactContentType('Text/Event-Stream; Charset=UTF-8; boundary=abc')).toBe('text/event-stream; charset=utf-8')
    expect(redactContentType('multipart/form-data; boundary=secret')).toBe('multipart/form-data')
    expect(redactContentType('secret stuff')).toBe('[redacted]')
  })

  it('names the copy', () => {
    expect(redactedFileName('20261214T060000.000Z-42.jsonl')).toBe('20261214T060000.000Z-42.redacted.jsonl')
    expect(redactedFileName('trace')).toBe('trace.redacted')
  })
})

describe('metadata.user_id sessions (M4)', () => {
  const HEADER =
    '{"type":"header","format":"forge-http-trace","version":1,"started_at":"2026-12-14T06:00:00.000Z","forge_version":"1","host":"local"}'
  const anthropic = (id: string, userId: string, text: string) =>
    JSON.stringify({
      type: 'exchange',
      id,
      started_at: `2026-12-14T06:00:0${id}.000Z`,
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages',
      request: {
        headers: [['content-type', 'application/json']],
        body: { model: 'm', max_tokens: 5, metadata: { user_id: userId }, messages: [{ role: 'user', content: text }] },
      },
      duration_ms: 1,
      outcome: 'complete',
    })
  const uuid = (n: number) => `0000000${n}-aaaa-bbbb-cccc-dddddddddddd`

  for (const [form, make] of [
    [
      'JSON',
      (n: number) => JSON.stringify({ device_id: 'LEAK_DEVICE', account_uuid: 'LEAK_ACCOUNT', session_id: uuid(n) }),
    ],
    ['underscore', (n: number) => `user_LEAKHASH_account_LEAKACCOUNT_session_${uuid(n)}`],
  ] as const) {
    it(`keeps calls grouped only by user_id in one group after redaction (${form} form)`, () => {
      // Different first messages: only the session can group calls 1 and 3.
      const lines = [
        HEADER,
        anthropic('1', make(1), 'first'),
        anthropic('2', make(2), 'other'),
        anthropic('3', make(1), 'third'),
      ]
      const original = readTrace(lines.join('\n') + '\n', 'u')
      const redactedText = redactTrace(original)
      expect(redactedText).not.toMatch(/LEAK|aaaa-bbbb/)
      const redacted = readTrace(redactedText, 'u')
      const shape = (t: typeof original) =>
        groupExchanges(t.exchanges).groups.map((g) => [g.label, g.exchanges.map((a) => a.exchange.index)])
      expect(shape(original).map(([, x]) => x)).toEqual([[0, 2], [1]])
      expect(shape(redacted)).toEqual([
        ['x-claude-code-session-id:session-1', [0, 2]],
        ['x-claude-code-session-id:session-2', [1]],
      ])
      // Redacting the redacted file is stable.
      expect(redactTrace(redacted)).toBe(redactedText)
    })
  }

  it('parses every form, including its own pseudonyms', () => {
    expect(userIdSession(JSON.stringify({ session_id: 'session-3' }))).toBe('session-3')
    expect(userIdSession('user_ab_account_cd_session_1234-5678')).toBe('1234-5678')
    expect(userIdSession('nothing here')).toBeUndefined()
    expect(userIdSession('{"session_id":1}')).toBeUndefined()
  })
})

describe('schema details', () => {
  const HEADER =
    '{"type":"header","format":"forge-http-trace","version":1,"started_at":"2026-12-14T06:00:00.000Z","forge_version":"1","host":"local"}'
  const one = (body: object) =>
    readTrace(
      `${HEADER}\n${JSON.stringify({ type: 'exchange', id: '1', started_at: '2026-12-14T06:00:01.000Z', method: 'POST', url: 'https://api.anthropic.com/v1/messages', request: { headers: [['content-type', 'application/json']], body }, duration_ms: 1, outcome: 'complete' })}\n`,
      'x',
    )
  const redactedBody = (body: object) =>
    readTrace(redactTrace(one(body)), 'x').exchanges[0].request.body as Record<string, unknown>

  it('keeps id and name only on tool blocks', () => {
    const body = redactedBody({
      model: 'm',
      max_tokens: 64,
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 't', id: 'LEAKID1', name: 'LEAKNAME1' },
            { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} },
          ],
        },
      ],
    })
    const blocks = (body.messages as { content: Record<string, unknown>[] }[])[0].content
    // On a text block id and name are unknown keys: opaque, names included.
    expect(blocks[0]).toEqual({ type: 'text', text: 'x', xx: 'xxxxxxx', xxxx: 'xxxxxxxxx' })
    expect(blocks[1]).toMatchObject({ id: 'toolu_1', name: 'read' })
    expect(body.max_tokens).toBe(64)
  })

  it('treats unknown keys on a known object as opaque: key replaced, numbers zeroed', () => {
    const body = redactedBody({ model: 'm', messages: [], LEAKKEY: { n: 42, s: 'LEAKVAL' } })
    expect(JSON.stringify(body)).not.toMatch(/LEAK|42/)
    expect(body.xxxxxxx).toEqual({ x: 0, 'x#2': 'xxxxxxx' })
  })
})

describe('follow-up minors', () => {
  const HEADER =
    '{"type":"header","format":"forge-http-trace","version":1,"started_at":"2026-12-14T06:00:00.000Z","forge_version":"1","host":"local"}'
  const trace = (...exchanges: object[]) =>
    readTrace(
      [
        HEADER,
        ...exchanges.map((e, i) =>
          JSON.stringify({
            type: 'exchange',
            id: String(i + 1),
            started_at: `2026-12-14T06:00:0${i + 1}.000Z`,
            method: 'POST',
            duration_ms: 1,
            outcome: 'complete',
            ...e,
          }),
        ),
      ].join('\n') + '\n',
      'x',
    )
  const json = [['content-type', 'application/json']]

  it('a body with contents is Gemini only when every item has parts (1)', () => {
    const t = trace(
      { url: 'https://svc.example.com/rpc', request: { headers: json, body: { contents: ['LEAK_DOC'] } } },
      {
        url: 'https://svc.example.com/rpc',
        request: { headers: json, body: { contents: [{ role: 'user', parts: [{ text: 'q' }] }] } },
      },
      { url: 'https://svc.example.com/rpc', request: { headers: json, body: { contents: [] } } },
    )
    expect(t.exchanges.map(detectVendor)).toEqual([null, 'gemini', null])
  })

  it('redacts unknown thinkingConfig keys and keeps the known ones (2)', () => {
    const t = trace({
      url: 'https://g.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
      request: {
        headers: json,
        body: {
          contents: [{ role: 'user', parts: [{ text: 'q' }] }],
          generationConfig: {
            thinkingConfig: { includeThoughts: true, thinkingBudget: 512, thinkingLevel: 'high', LEAKKEY: 'LEAKVAL' },
          },
          generation_config: {
            thinking_config: { include_thoughts: false, thinking_budget: 64, thinking_level: 'low', leak_key: 7 },
          },
        },
      },
    })
    const text = redactTrace(t)
    expect(text).not.toMatch(/LEAK|leak_key/)
    const body = readTrace(text, 'x').exchanges[0].request.body as Record<
      string,
      Record<string, Record<string, unknown>>
    >
    expect(body.generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 512,
      thinkingLevel: 'high',
      xxxxxxx: 'xxxxxxx',
    })
    expect(body.generation_config.thinking_config).toEqual({
      include_thoughts: false,
      thinking_budget: 64,
      thinking_level: 'low',
      xxxxxxxx: 0,
    })
  })

  it('redacts a Vertex endpoint id but keeps the :method, so it is still Gemini (3)', () => {
    const url =
      'https://us-central1-aiplatform.googleapis.com/v1/projects/LEAKPROJ/locations/us-central1/endpoints/LEAKENDPOINT:streamGenerateContent?alt=sse'
    const t = trace({ url, request: { headers: json, body: { contents: [{ role: 'user', parts: [{ text: 'q' }] }] } } })
    const redacted = readTrace(redactTrace(t), 'x').exchanges[0]
    expect(redacted.url).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/[redacted]/locations/[redacted]/endpoints/[redacted]:streamGenerateContent?alt=[redacted]',
    )
    expect(detectVendor(redacted)).toBe('gemini')
  })

  it('keeps name only on Responses call items (4)', () => {
    const t = trace({
      url: 'https://api.openai.com/v1/responses',
      request: {
        headers: json,
        body: {
          model: 'm',
          input: [
            { type: 'message', role: 'user', name: 'LEAKNAME', content: [{ type: 'input_text', text: 'q' }] },
            { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' },
            { type: 'mcp_call', id: 'm1', name: 'search' },
          ],
        },
      },
    })
    const text = redactTrace(t)
    expect(text).not.toContain('LEAKNAME')
    const input = (readTrace(text, 'x').exchanges[0].request.body as { input: Record<string, unknown>[] }).input
    expect(input[0]).not.toHaveProperty('name')
    expect(input[1].name).toBe('shell')
    expect(input[2].name).toBe('search')
  })

  it("keeps a '[removed]' header's name only for the recorder's credential headers (5)", () => {
    const t = trace({
      url: 'https://api.anthropic.com/v1/messages',
      request: {
        headers: [
          ...json,
          ['x-leakname-token', '[removed]'],
          ['authorization', '[removed]'],
          ['chatgpt-account-id', '[removed]'],
        ],
        body: { model: 'm', messages: [{ role: 'user', content: 'q' }] },
      },
    })
    const headers = readTrace(redactTrace(t), 'x').exchanges[0].request.headers
    expect(headers).toEqual([
      ['content-type', 'application/json'],
      ['x-redacted-1', '[redacted]'],
      ['authorization', '[removed]'],
      ['chatgpt-account-id', '[removed]'],
    ])
  })

  it('drops a body_meta without a numeric size (6)', () => {
    const t = trace({
      url: 'https://example.com/f',
      request: { headers: [], body_meta: {} },
      response: {
        status: 200,
        headers: [],
        body_meta: { content_type: 'image/png', size: 3, sha256: 'ab'.repeat(32) },
      },
    })
    const raw = JSON.parse(redactTrace(t).trim().split('\n')[1]) as { request: object; response: { body_meta: object } }
    expect(raw.request).toEqual({ headers: [] })
    expect(raw.response.body_meta).toEqual({ content_type: 'image/png', size: 3, sha256: 'ab'.repeat(32) })
  })
})

describe('a blob used at positions with different specs', () => {
  const HEADER =
    '{"type":"header","format":"forge-http-trace","version":1,"started_at":"2026-12-14T06:00:00.000Z","forge_version":"1","host":"local"}'
  const json = [['content-type', 'application/json']]
  const exchange = (id: number, url: string, body: object) =>
    JSON.stringify({
      type: 'exchange',
      id: String(id),
      started_at: `2026-12-14T06:00:0${id}.000Z`,
      method: 'POST',
      url,
      request: { headers: json, body },
      duration_ms: 1,
      outcome: 'complete',
    })
  /**
   * One text block (blob b1) used as an Anthropic content block and as an
   * OpenAI chat content part. It also carries fields only one side keeps:
   * `cache_control` (Anthropic), `image_url` (chat) and a `citations`-like
   * field opaque on one side.
   */
  const block = {
    type: 'text',
    text: 'LEAK_TEXT shared text',
    cache_control: { type: 'ephemeral', ttl: '5m' },
    image_url: { url: 'https://LEAK_IMAGE.example.com/x.png', detail: 'LEAK_DETAIL' },
    source: { type: 'LEAK_SOURCE', media_type: 'LEAK_MEDIA' },
  }
  const lines = [
    HEADER,
    JSON.stringify({ type: 'blob', hash: 'sha256:b1', value: block }),
    exchange(1, 'https://api.anthropic.com/v1/messages', {
      model: 'claude',
      max_tokens: 1,
      messages: [{ role: 'user', content: [{ $blob: 'sha256:b1' }] }],
    }),
    exchange(2, 'https://gateway.example.com/v1/chat/completions', {
      model: 'gpt',
      messages: [{ role: 'user', content: [{ $blob: 'sha256:b1' }] }],
    }),
  ]
  const original = readTrace(lines.join('\n') + '\n', 'shared')
  const text = redactTrace(original)
  const redactedBlob = JSON.parse(text.trim().split('\n')[1]).value as Record<string, unknown>

  it('keeps the structure both specs keep', () => {
    expect(redactedBlob.type).toBe('text')
    expect(redactedBlob.text).toBe(placeholder(block.text))
    const back = readTrace(text, 'shared')
    expect(back.exchanges.map((e) => modelCall(e)!.messages[0].contentText)).toEqual([
      placeholder(block.text),
      placeholder(block.text),
    ])
  })

  it('drops what only one spec keeps, field names included', () => {
    expect(markers(text)).toEqual([])
    expect(text).not.toMatch(/cache_control|image_url|ephemeral|5m|media_type|source/)
    // The one-sided fields are still there, as opaque placeholders.
    expect(Object.keys(redactedBlob)).toHaveLength(5)
  })

  it('is the same whichever position is seen first', () => {
    const swapped = [
      lines[0],
      lines[1],
      lines[3].replace('"id":"2"', '"id":"1"').replace(':02.', ':01.'),
      lines[2].replace('"id":"1"', '"id":"2"').replace(':01.', ':02.'),
    ]
    const other = redactTrace(readTrace(swapped.join('\n') + '\n', 'shared'))
    expect(JSON.parse(other.trim().split('\n')[1]).value).toEqual(redactedBlob)
  })
})

describe('meetSpecs', () => {
  const m = (): MeetMemo => new Map()
  it('fails closed', () => {
    const memo = m()
    expect(meetSpecs('opaque', 'keep', memo)).toBe('opaque')
    expect(meetSpecs('keep', 'enum', memo)).toBe('enum')
    expect(meetSpecs('keep', 'scalar', memo)).toBe('scalar')
    expect(meetSpecs('enum', 'session', memo)).toBe('scalar')
    expect(meetSpecs('keep', { kind: 'items', item: 'keep' }, memo)).toBe('opaque')
    expect(meetSpecs({ kind: 'items', item: 'keep' }, { kind: 'obj', fields: {} }, memo)).toBe('opaque')
    const a = {
      kind: 'obj' as const,
      fields: { type: 'keep' as const, only_a: 'keep' as const, both: 'scalar' as const },
    }
    const b = { kind: 'obj' as const, fields: { type: 'enum' as const, both: 'opaque' as const } }
    expect(meetSpecs(a, b, memo)).toEqual({ kind: 'obj', fields: { type: 'enum', both: 'opaque' } })
  })

  it('keeps a field opaque on one side opaque after the meet (1)', () => {
    const a = { kind: 'obj' as const, fields: { type: 'keep' as const, secret: 'opaque' as const } }
    const b = { kind: 'obj' as const, fields: { type: 'keep' as const, secret: 'keep' as const } }
    const c = { kind: 'obj' as const, fields: { type: 'keep' as const } }
    expect(meetSpecs(a, b, m())).toEqual({ kind: 'obj', fields: { type: 'keep', secret: 'opaque' } })
    // Named on one side only: left out, so it is an unknown key, which is opaque.
    expect(meetSpecs(b, c, m())).toEqual({ kind: 'obj', fields: { type: 'keep' } })
  })

  it('caches both orders within one memo, and nothing across memos (2)', () => {
    const a = { kind: 'obj' as const, fields: { x: 'keep' as const } }
    const b = { kind: 'obj' as const, fields: { x: 'enum' as const } }
    const memo = m()
    const ab = meetSpecs(a, b, memo)
    expect(meetSpecs(b, a, memo)).toBe(ab)
    expect(meetSpecs(a, b, memo)).toBe(ab)
    const other = meetSpecs(a, b, m())
    expect(other).toEqual(ab)
    expect(other).not.toBe(ab)
  })

  it('freezes the vendor specs deeply (2)', () => {
    expect(Object.isFrozen(VENDOR_SPECS)).toBe(true)
    expect(Object.isFrozen(VENDOR_SPECS.anthropic)).toBe(true)
    const stack: unknown[] = [VENDOR_SPECS]
    const seen = new Set<unknown>()
    while (stack.length) {
      const v = stack.pop()
      if (v === null || typeof v !== 'object' || seen.has(v)) continue
      seen.add(v)
      expect(Object.isFrozen(v)).toBe(true)
      stack.push(...Object.values(v))
    }
    expect(seen.size).toBeGreaterThan(20)
  })
})

describe('id segments with a colon (3)', () => {
  it('redacts a domain-scoped project id whole', () => {
    expect(
      redactUrl(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/acme.com:LEAKSECRET/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent',
        true,
      ),
    ).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/[redacted]/locations/[redacted]/publishers/google/models/gemini-2.5-pro:generateContent',
    )
  })
  it('redacts a colon tenant id whole', () => {
    expect(redactUrl('https://gw.dev/tenants/LEAKTENANT:LEAKSUB/v1/chat/completions', true)).toBe(
      'https://gw.dev/tenants/[redacted]/v1/chat/completions',
    )
    expect(redactUrl('https://h.dev/v1/projects/p1:batch/x', true)).toBe('https://h.dev/v1/projects/[redacted]/x')
  })
  it('keeps only a known model RPC suffix on the last segment', () => {
    expect(redactUrl('https://h.dev/v1/endpoints/LEAKID:LEAKRPC', true)).toBe('https://h.dev/v1/endpoints/[redacted]')
    expect(redactUrl('https://h.dev/v1/endpoints/LEAKID:rawPredict', true)).toBe(
      'https://h.dev/v1/endpoints/[redacted]:rawPredict',
    )
  })
})
