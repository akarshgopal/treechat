import type { MessageUsage } from '@/types'
import { parseUsage } from './usage.ts'
import { DEFAULT_ANTHROPIC_MODEL, type ClientProviderConfig } from './provider.ts'

/**
 * Claude's own Messages API (`POST /v1/messages`), called straight from the
 * browser. The request shape differs from OpenAI's: `system` is a top-level
 * field, images are `image` blocks, and the stream is made of typed events.
 */

const ANTHROPIC_VERSION = '2023-06-01'
/** Streaming responses have no HTTP timeout to worry about, so leave room. */
const DEFAULT_MAX_TOKENS = 16000

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }

export type AnthropicMessage = { role: 'user' | 'assistant'; content: string | AnthropicContentBlock[] }

/** What the shared chat code produces: system prompts plus user/assistant turns. */
export type ChatTurn = {
  role: 'system' | 'user' | 'assistant'
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>
}

export function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    // Required for a key used from a web page; the key stays in this browser.
    'anthropic-dangerous-direct-browser-access': 'true',
  }
}

function imageBlock(url: string): AnthropicContentBlock | null {
  const data = /^data:([^;,]+);base64,(.*)$/s.exec(url)
  if (data) return { type: 'image', source: { type: 'base64', media_type: data[1]!, data: data[2]! } }
  return /^https?:\/\//.test(url) ? { type: 'image', source: { type: 'url', url } } : null
}

/** System prompts move to the top-level `system`; the rest become messages. */
export function toAnthropicMessages(turns: ChatTurn[]): { system?: string; messages: AnthropicMessage[] } {
  const system: string[] = []
  const messages: AnthropicMessage[] = []
  for (const turn of turns) {
    if (turn.role === 'system') {
      const text = typeof turn.content === 'string' ? turn.content : turn.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
      if (text.trim()) system.push(text)
      continue
    }
    if (typeof turn.content === 'string') {
      if (turn.content.trim()) messages.push({ role: turn.role, content: turn.content })
      continue
    }
    const blocks = turn.content.flatMap((part): AnthropicContentBlock[] => {
      if (part.type === 'text') return part.text.trim() ? [{ type: 'text', text: part.text }] : []
      const block = imageBlock(part.image_url.url)
      return block ? [block] : []
    })
    if (blocks.length > 0) messages.push({ role: turn.role, content: blocks })
  }
  // The API wants the first turn to be the user's.
  while (messages[0]?.role === 'assistant') messages.shift()
  return { ...(system.length > 0 ? { system: system.join('\n\n') } : {}), messages }
}

/** Anthropic's own page-fetching tool; the pages are read on their servers, not here. */
const MAX_FETCHES = 3
const MAX_FETCH_TOKENS = 100_000

/** The dynamic-filtering fetch tool needs Claude 4.6 or later; older models take the basic one. */
function webFetchTool(model: string): Record<string, unknown> {
  const modern = /claude-(?:opus|sonnet|haiku|fable|mythos)-(?:5|4-[6-9])/.test(model)
  return {
    type: modern ? 'web_fetch_20260318' : 'web_fetch_20250910',
    name: 'web_fetch',
    max_uses: MAX_FETCHES,
    max_content_tokens: MAX_FETCH_TOKENS,
  }
}

export function anthropicRequestBody(
  config: ClientProviderConfig,
  turns: ChatTurn[],
  options: { webFetch?: boolean } = {},
): Record<string, unknown> {
  const { system, messages } = toAnthropicMessages(turns)
  const model = config.model.trim() || DEFAULT_ANTHROPIC_MODEL
  return {
    model,
    max_tokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    ...(system ? { system } : {}),
    messages,
    ...(options.webFetch ? { tools: [webFetchTool(model)] } : {}),
    // Newer Claude models reject a custom temperature, so it is never sent.
    // Thinking is left to the model; effort tunes how much it does.
    ...(config.reasoningEffort ? { output_config: { effort: config.reasoningEffort } } : {}),
  }
}

export type AnthropicStreamEvent =
  | { kind: 'text'; text: string }
  | { kind: 'usage'; usage: MessageUsage }
  | { kind: 'error'; message: string }
  | { kind: 'stop'; reason: string | null }

/** Claude's stream tracks input tokens on `message_start` and output on `message_delta`. */
export function createAnthropicStreamParser() {
  let model: string | undefined
  let input = 0
  let output = 0
  return (payload: string): AnthropicStreamEvent[] => {
    let event: Record<string, any>
    try {
      event = JSON.parse(payload)
    } catch {
      return []
    }
    if (!event || typeof event !== 'object') return []
    const out: AnthropicStreamEvent[] = []
    const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const report = () => {
      const usage = parseUsage({ promptTokens: input, completionTokens: output, model })
      if (usage) out.push({ kind: 'usage', usage })
    }
    switch (event.type) {
      case 'message_start': {
        const message = event.message ?? {}
        if (typeof message.model === 'string') model = message.model
        const usage = message.usage ?? {}
        input = count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens)
        output = count(usage.output_tokens)
        break
      }
      case 'content_block_delta':
        if (event.delta?.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text) {
          out.push({ kind: 'text', text: event.delta.text })
        }
        break
      case 'message_delta':
        if (event.usage) output = count(event.usage.output_tokens) || output
        report()
        out.push({ kind: 'stop', reason: typeof event.delta?.stop_reason === 'string' ? event.delta.stop_reason : null })
        break
      case 'error':
        out.push({ kind: 'error', message: typeof event.error?.message === 'string' && event.error.message ? event.error.message : 'The provider stopped with an error. Try regenerating.' })
        break
    }
    return out
  }
}

/** Shown when Claude declines or cuts a reply short. */
export function stopReasonMessage(reason: string | null): string | undefined {
  if (reason === 'refusal') return 'Claude declined to answer this. Try rephrasing, or choose another model.'
  // The fetch tool ran out of turns before Claude wrote anything.
  if (reason === 'pause_turn') return 'Claude stopped while fetching a page. Try regenerating, or paste the text instead.'
  return undefined
}
