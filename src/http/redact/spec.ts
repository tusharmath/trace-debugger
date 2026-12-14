import { CALL_TYPES } from '../vendors/openaiResponses'

/**
 * Where structure lives in each vendor's JSON, for redaction.
 *
 * A spec says what to keep at one position. Redaction defaults to removing:
 * any key not named in an object spec falls to that spec's `other`, which
 * is `opaque` unless set (the key name replaced too, numbers zeroed).
 * Request parameters worth seeing (`max_tokens`, `temperature`, `stream`)
 * are listed as `scalar` (numbers and booleans kept, strings replaced). Tool inputs, tool results, schemas and metadata
 * are `opaque`: every string and key replaced, numbers zeroed, only
 * `$blob` references kept.
 */

export type Spec =
  /** Keep a string as it is: roles, block types, models, tool names, ids. */
  | 'keep'
  /** Keep a short identifier-like string (an enum value); replace anything else. */
  | 'enum'
  /** A session id: replaced with a stable pseudonym (`session-1`). */
  | 'session'
  /** Keep numbers, booleans and null; replace strings; nested values are opaque. */
  | 'scalar'
  /** Usage counters: keep keys and numbers at any depth; strings are replaced. */
  | 'numbers'
  /** Replace everything, at any depth, keeping only `$blob` references. */
  | 'opaque'
  | ObjSpec
  | ItemsSpec
  | ByTypeSpec

interface ObjSpec {
  kind: 'obj'
  fields: Record<string, Spec>
  other?: Spec
}

/** An object whose spec depends on its `type` field. */
interface ByTypeSpec {
  kind: 'by-type'
  cases: Record<string, ObjSpec>
  otherwise: ObjSpec
}

interface ItemsSpec {
  kind: 'items'
  item: Spec
}

const obj = (fields: Record<string, Spec>, other?: Spec): ObjSpec => ({ kind: 'obj', fields, other })

/** Request parameters every vendor may send; their numbers and booleans explain a call. */
const PARAMS: Record<string, Spec> = {
  stream: 'scalar',
  max_tokens: 'scalar',
  max_output_tokens: 'scalar',
  max_completion_tokens: 'scalar',
  temperature: 'scalar',
  top_p: 'scalar',
  top_k: 'scalar',
  n: 'scalar',
  seed: 'scalar',
  store: 'scalar',
  parallel_tool_calls: 'scalar',
  presence_penalty: 'scalar',
  frequency_penalty: 'scalar',
}
const items = (item: Spec): ItemsSpec => ({ kind: 'items', item })

/** Error objects: the class is kept, the message is not. */
const error = obj({ type: 'enum', code: 'enum', status: 'enum', message: 'scalar', param: 'scalar' })

/* ---------- Anthropic Messages ---------- */

const cacheControl = obj({ type: 'enum', ttl: 'enum' })
const mediaSource = obj({ type: 'enum', media_type: 'keep', data: 'scalar', url: 'scalar' })

/** A block inside a tool_result: only its kind survives. */
const toolResultBlock = obj({ type: 'keep', text: 'scalar', source: mediaSource, cache_control: cacheControl })

const blockFields: Record<string, Spec> = {
  type: 'keep',
  text: 'scalar',
  thinking: 'scalar',
  signature: 'scalar',
  data: 'scalar',
  input: 'opaque',
  tool_use_id: 'keep',
  content: items(toolResultBlock),
  is_error: 'scalar',
  source: mediaSource,
  cache_control: cacheControl,
  citations: 'opaque',
}

/** Blocks that carry a tool name and call id; on any other block `id`/`name` are content. */
const ANTHROPIC_TOOL_BLOCKS = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use'])

const anthropicBlock: Spec = {
  kind: 'by-type',
  cases: Object.fromEntries([...ANTHROPIC_TOOL_BLOCKS].map((t) => [t, obj({ ...blockFields, id: 'keep', name: 'keep' })])),
  otherwise: obj(blockFields),
}

const anthropicMessage = obj({ role: 'keep', content: items(anthropicBlock) })

const anthropicReply = obj({
  id: 'keep',
  type: 'keep',
  role: 'keep',
  model: 'keep',
  content: items(anthropicBlock),
  stop_reason: 'enum',
  stop_sequence: 'scalar',
  usage: 'numbers',
  error,
})

const ANTHROPIC = {
  request: obj({
    ...PARAMS,
    model: 'keep',
    system: items(anthropicBlock),
    messages: items(anthropicMessage),
    tools: items(obj({ name: 'keep', type: 'keep', description: 'scalar', input_schema: 'opaque', cache_control: cacheControl })),
    tool_choice: obj({ type: 'enum', name: 'keep', disable_parallel_tool_use: 'scalar' }),
    thinking: obj({ type: 'enum', budget_tokens: 'scalar' }),
    metadata: obj({ user_id: 'scalar' }),
    stop_sequences: 'opaque',
    service_tier: 'enum',
    context_management: 'opaque',
  }),
  reply: anthropicReply,
  event: obj({
    type: 'keep',
    index: 'scalar',
    message: anthropicReply,
    content_block: anthropicBlock,
    delta: obj({
      type: 'keep',
      text: 'scalar',
      thinking: 'scalar',
      partial_json: 'scalar',
      signature: 'scalar',
      stop_reason: 'enum',
      stop_sequence: 'scalar',
      citation: 'opaque',
    }),
    usage: 'numbers',
    error,
  }),
}

/* ---------- OpenAI Chat Completions ---------- */

const chatPart = obj({ type: 'keep', text: 'scalar', image_url: obj({ url: 'scalar', detail: 'enum' }), input_audio: 'opaque', file: 'opaque' })
const chatToolCall = obj({ id: 'keep', type: 'keep', index: 'scalar', function: obj({ name: 'keep', arguments: 'scalar' }) })
const chatMessage = obj({
  role: 'keep',
  content: items(chatPart),
  name: 'scalar',
  tool_call_id: 'keep',
  tool_calls: items(chatToolCall),
  reasoning_content: 'scalar',
  reasoning: 'scalar',
  refusal: 'scalar',
})
const chatChoice = obj({ index: 'scalar', finish_reason: 'enum', message: chatMessage, delta: chatMessage, logprobs: 'opaque' })
const chatReply = obj({
  id: 'keep',
  object: 'keep',
  created: 'scalar',
  model: 'keep',
  system_fingerprint: 'keep',
  service_tier: 'enum',
  provider: 'keep',
  choices: items(chatChoice),
  usage: 'numbers',
  error,
})

const OPENAI_CHAT = {
  request: obj({
    ...PARAMS,
    model: 'keep',
    messages: items(chatMessage),
    tools: items(obj({ type: 'keep', function: obj({ name: 'keep', description: 'scalar', parameters: 'opaque', strict: 'scalar' }) })),
    tool_choice: obj({ type: 'enum', function: obj({ name: 'keep' }) }),
    reasoning_effort: 'enum',
    reasoning: obj({ effort: 'enum', enabled: 'scalar', max_tokens: 'scalar' }),
    thinking: obj({ type: 'enum', budget_tokens: 'scalar' }),
    response_format: obj({ type: 'enum' }),
    stream_options: obj({ include_usage: 'scalar' }),
    prompt_cache_key: 'session',
    service_tier: 'enum',
  }),
  reply: chatReply,
  event: chatReply,
}

/* ---------- OpenAI Responses ---------- */

const responsesPart = obj({ type: 'keep', text: 'scalar', annotations: 'opaque', image_url: 'scalar', file_id: 'scalar', detail: 'enum', logprobs: 'opaque' })
const responsesItemFields: Record<string, Spec> = {
  type: 'keep',
  role: 'keep',
  id: 'keep',
  call_id: 'keep',
  status: 'enum',
  content: items(responsesPart),
  arguments: 'scalar',
  input: 'opaque',
  output: 'opaque',
  summary: items(obj({ type: 'keep', text: 'scalar' })),
  encrypted_content: 'scalar',
  action: 'opaque',
}

/** `name` is a tool name only on call items; on a message item it is content. */
const responsesItem: Spec = {
  kind: 'by-type',
  cases: Object.fromEntries([...CALL_TYPES].map((t) => [t, obj({ ...responsesItemFields, name: 'keep' })])),
  otherwise: obj(responsesItemFields),
}
const responsesTool = obj({ type: 'keep', name: 'keep', description: 'scalar', parameters: 'opaque', format: 'opaque', strict: 'scalar' })
const responsesFields: Record<string, Spec> = {
  ...PARAMS,
  id: 'keep',
  object: 'keep',
  model: 'keep',
  status: 'enum',
  instructions: 'scalar',
  input: items(responsesItem),
  output: items(responsesItem),
  tools: items(responsesTool),
  tool_choice: obj({ type: 'enum', name: 'keep' }),
  reasoning: obj({ effort: 'enum', summary: 'enum' }),
  text: obj({ format: obj({ type: 'enum' }), verbosity: 'enum' }),
  include: items('enum'),
  prompt_cache_key: 'session',
  service_tier: 'enum',
  truncation: 'enum',
  usage: 'numbers',
  incomplete_details: obj({ reason: 'enum' }),
  error,
}
const responsesObject = obj(responsesFields)

const OPENAI_RESPONSES = {
  request: responsesObject,
  reply: responsesObject,
  event: obj({
    type: 'keep',
    sequence_number: 'scalar',
    output_index: 'scalar',
    content_index: 'scalar',
    summary_index: 'scalar',
    item_id: 'keep',
    delta: 'scalar',
    text: 'scalar',
    arguments: 'scalar',
    input: 'scalar',
    item: responsesItem,
    part: responsesPart,
    response: responsesObject,
    code: 'enum',
    message: 'scalar',
    obfuscation: 'scalar',
  }),
}

/* ---------- Gemini ---------- */

const geminiCall = obj({ name: 'keep', id: 'keep', args: 'opaque' })
const geminiResponse = obj({ name: 'keep', id: 'keep', response: 'opaque' })
const geminiInline = obj({ mimeType: 'keep', mime_type: 'keep', data: 'scalar' })
const geminiFile = obj({ mimeType: 'keep', mime_type: 'keep', fileUri: 'scalar', file_uri: 'scalar' })
const geminiPart = obj(
  {
    text: 'scalar',
    thought: 'scalar',
    thoughtSignature: 'scalar',
    thought_signature: 'scalar',
    functionCall: geminiCall,
    function_call: geminiCall,
    functionResponse: geminiResponse,
    function_response: geminiResponse,
    inlineData: geminiInline,
    inline_data: geminiInline,
    fileData: geminiFile,
    file_data: geminiFile,
  },
  'opaque',
)
const geminiContent = obj({ role: 'keep', parts: items(geminiPart) })
const geminiDeclaration = obj({ name: 'keep', description: 'scalar', parameters: 'opaque', parametersJsonSchema: 'opaque', parameters_json_schema: 'opaque' })
const geminiReply = obj({
  candidates: items(
    obj({ content: geminiContent, finishReason: 'enum', finish_reason: 'enum', index: 'scalar', safetyRatings: 'opaque', citationMetadata: 'opaque', groundingMetadata: 'opaque' }),
  ),
  usageMetadata: 'numbers',
  usage_metadata: 'numbers',
  modelVersion: 'keep',
  model_version: 'keep',
  responseId: 'keep',
  response_id: 'keep',
  error,
})

const GEMINI = {
  request: obj({
    contents: items(geminiContent),
    systemInstruction: geminiContent,
    system_instruction: geminiContent,
    tools: items(
      obj({ functionDeclarations: items(geminiDeclaration), function_declarations: items(geminiDeclaration) }),
    ),
    toolConfig: obj({ functionCallingConfig: obj({ mode: 'enum', allowedFunctionNames: items('keep') }) }),
    tool_config: obj({ function_calling_config: obj({ mode: 'enum', allowed_function_names: items('keep') }) }),
    generationConfig: obj({ temperature: 'scalar', topP: 'scalar', topK: 'scalar', maxOutputTokens: 'scalar', candidateCount: 'scalar', thinkingConfig: obj({ includeThoughts: 'scalar', thinkingBudget: 'scalar', thinkingLevel: 'enum' }), responseMimeType: 'enum', responseSchema: 'opaque', responseJsonSchema: 'opaque' }),
    generation_config: obj({ temperature: 'scalar', top_p: 'scalar', top_k: 'scalar', max_output_tokens: 'scalar', thinking_config: obj({ include_thoughts: 'scalar', thinking_budget: 'scalar', thinking_level: 'enum' }), response_mime_type: 'enum', response_schema: 'opaque' }),
    safetySettings: items(obj({ category: 'enum', threshold: 'enum' })),
    cachedContent: 'scalar',
  }),
  reply: geminiReply,
  event: geminiReply,
}

export const VENDOR_SPECS = {
  anthropic: ANTHROPIC,
  'openai-chat': OPENAI_CHAT,
  'openai-responses': OPENAI_RESPONSES,
  gemini: GEMINI,
}
