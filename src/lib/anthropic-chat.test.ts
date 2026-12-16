import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  anthropicHeaders,
  anthropicRequestBody,
  createAnthropicStreamParser,
  stopReasonMessage,
  toAnthropicMessages,
} from './anthropic-chat.ts'
import { buildSystemPrompts } from './system-prompts.ts'
import { SOCRATIC_TUTOR_PROMPT } from './socratic-tutor.ts'
import { isLiveConfig, normalizeProviderConfig, parseProviderConfig, serializeProviderConfig } from './provider.ts'

test('system prompts move to the top-level field and images become blocks', () => {
  const { system, messages } = toAnthropicMessages([
    { role: 'system', content: 'Be brief.' },
    { role: 'system', content: 'Second.' },
    { role: 'assistant', content: 'Stray opener' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What is this?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
    { role: 'assistant', content: 'A cat.' },
  ])
  assert.equal(system, 'Be brief.\n\nSecond.')
  assert.deepEqual(messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What is this?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    },
    { role: 'assistant', content: 'A cat.' },
  ])
})

test('the request streams, needs max_tokens, and never sends a temperature', () => {
  const config = normalizeProviderConfig({ provider: 'anthropic', apiKey: 'k', temperature: 1.2, reasoningEffort: 'low' })
  const body = anthropicRequestBody(config, [{ role: 'user', content: 'hi' }])
  assert.equal(body.model, 'claude-sonnet-5-5')
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 16000)
  assert.deepEqual(body.output_config, { effort: 'low' })
  assert.equal('temperature' in body, false)
  assert.equal(anthropicHeaders('k')['x-api-key'], 'k')
  assert.equal(anthropicHeaders('k')['anthropic-dangerous-direct-browser-access'], 'true')
})

test('the stream parser yields text, usage and errors', () => {
  const parse = createAnthropicStreamParser()
  parse(JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 } } }))
  assert.deepEqual(parse(JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } })), [{ kind: 'text', text: 'Hi' }])
  assert.deepEqual(parse(JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '…' } })), [])
  assert.deepEqual(parse(JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } })), [
    { kind: 'usage', usage: { promptTokens: 15, completionTokens: 7, model: 'claude-sonnet-5-5' } },
    { kind: 'stop', reason: 'end_turn' },
  ])
  assert.deepEqual(parse(JSON.stringify({ type: 'error', error: { message: 'Overloaded' } })), [{ kind: 'error', message: 'Overloaded' }])
  assert.deepEqual(parse('not json'), [])
})

test('an Anthropic config needs a key, round-trips, and defaults its model', () => {
  assert.equal(isLiveConfig({ provider: 'anthropic', apiKey: '', model: 'x' }), false)
  assert.equal(isLiveConfig({ provider: 'anthropic', apiKey: 'k', model: 'x' }), true)
  const config = parseProviderConfig(serializeProviderConfig({ provider: 'anthropic', apiKey: 'k', model: '', baseUrl: 'https://evil.example/v1' }))
  assert.deepEqual(config, { provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-5-5' })
})

test('tutor mode adds the Socratic skill after the base prompt', () => {
  assert.equal(buildSystemPrompts({}).includes(SOCRATIC_TUTOR_PROMPT), false)
  const prompts = buildSystemPrompts({ tutor: true, quote: 'q' })
  assert.equal(prompts[1], SOCRATIC_TUTOR_PROMPT)
  assert.equal(prompts.length, 3)
})

test('the web-fetch tool is added only when asked, and old models get the basic version', () => {
  const turns = [{ role: 'user' as const, content: 'read https://example.com' }]
  const modern = normalizeProviderConfig({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-5-5' })
  assert.equal('tools' in anthropicRequestBody(modern, turns), false)
  assert.deepEqual(anthropicRequestBody(modern, turns, { webFetch: true }).tools, [
    { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 3, max_content_tokens: 100000 },
  ])
  const old = normalizeProviderConfig({ provider: 'anthropic', apiKey: 'k', model: 'claude-haiku-4-5' })
  assert.equal((anthropicRequestBody(old, turns, { webFetch: true }).tools as Array<{ type: string }>)[0]!.type, 'web_fetch_20250910')
})

test('server-tool blocks stream past the parser, and a paused turn with no text is an error', () => {
  const parse = createAnthropicStreamParser()
  assert.deepEqual(parse(JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', name: 'web_fetch' } })), [])
  assert.deepEqual(parse(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"url"' } })), [])
  assert.match(stopReasonMessage('pause_turn') ?? '', /stopped while fetching/)
  assert.equal(stopReasonMessage('end_turn'), undefined)
})
