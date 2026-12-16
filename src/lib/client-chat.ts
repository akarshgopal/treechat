import type { ConnectConnectionAdapter } from '@tanstack/ai-react'
import { EventType, type StreamChunk } from '@tanstack/ai'
import {
  ANTHROPIC_API_URL,
  chatCompletionsUrl,
  DEFAULT_OPENROUTER_MODEL,
  isAnthropic,
  isLiveConfig,
  isOpenRouter,
  loadProviderConfig,
  providerName,
  type ClientProviderConfig,
} from './provider.ts'
import { CITATIONS_EVENT, mockChatStream, textFromMessage } from './mock-stream.ts'
import { buildSystemPrompts } from './system-prompts.ts'
import { clearRunCitations, parseCitations, recordRunCitations } from './citations.ts'
import { clearRunUsage, recordRunUsage, usageFromChunk } from './usage.ts'
import { applyWebSearch, createWebCitationCollector, isWebSearch } from './web-search.ts'
import { applySummaryToRequest } from './compaction.ts'
import { withDocumentNote, withDocuments } from './documents/rag.ts'
import { describeImagesInBackground } from './attachments/describe.ts'
import { parseAttachments } from './attachments/parse.ts'
import { prepareRequestMessages, type RequestImage } from './attachments/request.ts'
import { claimNextModel } from './alternates.ts'
import { runKeyForRequest } from './run-key.ts'
import { unreadLinksIn } from './link-reader.ts'
import {
  anthropicHeaders,
  anthropicRequestBody,
  createAnthropicStreamParser,
  stopReasonMessage,
} from './anthropic-chat.ts'

export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions'
const OPENROUTER_APP_TITLE = 'TreeChat'

/** Replies come from the configured provider (OpenRouter or a custom server), else from the in-page demo. */
type ChatBackend = 'live' | 'mock'

type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

type OpenAIChatMessage = {
  role: 'system' | 'user' | 'assistant'
  /** Parts only when a user turn carries images. */
  content: string | OpenAIContentPart[]
}

type RunChatInput = {
  messages: unknown[]
  data?: Record<string, unknown>
  forwardedProps?: Record<string, unknown>
  threadId: string
  runId: string
  signal?: AbortSignal
  /** Model override for this one request (the background model). */
  model?: string
}

export function resolveChatBackend(config: ClientProviderConfig | null = loadProviderConfig()): ChatBackend {
  return isLiveConfig(config) ? 'live' : 'mock'
}

function requestUrl(config: ClientProviderConfig): string {
  if (isAnthropic(config)) return ANTHROPIC_API_URL
  return isOpenRouter(config) || !config.baseUrl ? OPENROUTER_CHAT_URL : chatCompletionsUrl(config.baseUrl)
}

function requestHeaders(
  config: ClientProviderConfig,
  origin = defaultOrigin(),
): Record<string, string> {
  if (isAnthropic(config)) return anthropicHeaders(config.apiKey)
  if (isOpenRouter(config)) {
    return {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': origin,
      'X-Title': OPENROUTER_APP_TITLE,
    }
  }
  // Local servers take no key. Custom headers come last so a gateway that
  // wants `api-key: …` instead of a Bearer token can replace Authorization.
  return {
    'Content-Type': 'application/json',
    ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    ...(config.headers ?? {}),
  }
}

type ChatRequestBody = {
  model: string
  messages: OpenAIChatMessage[]
  stream: true
  temperature?: number
  max_tokens?: number
  session_id?: string
  usage?: { include: true }
  stream_options?: { include_usage: true }
  [extra: string]: unknown
}

function requestBody(
  config: ClientProviderConfig,
  messages: OpenAIChatMessage[],
  sessionId?: string,
): ChatRequestBody {
  const openRouter = isOpenRouter(config)
  const body: ChatRequestBody = {
    // A custom server's body starts from the user's extras, so they can add
    // options but never replace the model, the messages or streaming.
    ...(openRouter ? {} : { stream_options: { include_usage: true as const }, ...(config.extraBody ?? {}) }),
    model: config.model.trim() || DEFAULT_OPENROUTER_MODEL,
    messages,
    stream: true,
    // OpenRouter: tokens and cost on the last chunk, shown beside the reply.
    ...(openRouter ? { usage: { include: true as const } } : {}),
  }
  if (typeof config.temperature === 'number') body.temperature = config.temperature
  if (typeof config.maxTokens === 'number') body.max_tokens = config.maxTokens
  // Each API names it its own way. Unset, nothing is sent: some servers reject the field.
  if (config.reasoningEffort) {
    if (openRouter) body.reasoning = { effort: config.reasoningEffort }
    else body.reasoning_effort = config.reasoningEffort
  }
  // Sticky routing is an OpenRouter feature; other servers may reject the field.
  if (sessionId && openRouter) body.session_id = sessionId.slice(0, 256)
  return body
}

function defaultOrigin(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin
  }
  return 'https://treechat.cc'
}

function toOpenAIChatMessages(messages: unknown[]): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = (message as Record<string, unknown>).role
    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue
    const text = textFromMessage(message)
    // A reply that failed before its first word leaves an empty assistant
    // turn in the engine; providers reject it or answer oddly.
    if (role === 'assistant' && !text.trim()) continue
    const images = (message as { requestImages?: RequestImage[] }).requestImages
    if (role === 'user' && images?.length) {
      out.push({
        role,
        content: [
          ...(text.trim() ? [{ type: 'text' as const, text }] : []),
          ...images.map((image) => ({ type: 'image_url' as const, image_url: { url: image.url } })),
        ],
      })
      continue
    }
    out.push({ role, content: text })
  }
  return out
}

function buildChatMessages(
  messages: unknown[],
  forwardedProps: Record<string, unknown> = {},
): OpenAIChatMessage[] {
  const system = buildSystemPrompts(forwardedProps).map((content) => ({
    role: 'system' as const,
    content,
  }))
  return [...system, ...toOpenAIChatMessages(messages)]
}

function contentDeltaFromOpenAIData(payload: string): string | null {
  const trimmed = payload.trim()
  if (!trimmed || trimmed === '[DONE]') return null
  try {
    const parsed = JSON.parse(trimmed) as {
      choices?: Array<{ delta?: { content?: unknown } }>
    }
    const content = parsed.choices?.[0]?.delta?.content
    return typeof content === 'string' && content.length > 0 ? content : null
  } catch {
    return null
  }
}

function mergeForwarded(
  data?: Record<string, unknown>,
  forwardedProps?: Record<string, unknown>,
): Record<string, unknown> {
  return { ...(forwardedProps ?? {}), ...(data ?? {}) }
}

function now() {
  return Date.now()
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  )
}

function finishStopped(
  messageId: string,
  threadId: string,
  runId: string,
): StreamChunk[] {
  return [
    { type: EventType.TEXT_MESSAGE_END, messageId, timestamp: now() },
    {
      type: EventType.RUN_FINISHED,
      threadId,
      runId,
      timestamp: now(),
      outcome: { type: 'success' },
    },
  ]
}

async function* readSseDataLines(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter((entry) => entry.startsWith('data:')).map((line) => line.replace(/^data: ?/, '')).join('\n')
        if (data) yield data
      }
    }
    buffer += decoder.decode()
    const trailing = buffer.split(/\r?\n/).filter((entry) => entry.startsWith('data:')).map((line) => line.replace(/^data: ?/, '')).join('\n')
    if (trailing) yield trailing
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function errorMessageFromProvider(status: number, body: string, provider = 'OpenRouter'): string {
  // The provider's own text for a bad key is cryptic (OpenRouter: "User not found.").
  if (status === 401) return `${provider} did not accept the API key. Check it in Settings.`
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string } | string
      message?: string
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error
    if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      typeof parsed.error.message === 'string' &&
      parsed.error.message.trim()
    ) {
      return parsed.error.message
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message
    }
  } catch {
    // fall through
  }
  const trimmed = body.trim()
  if (trimmed && trimmed.length < 280) return trimmed
  return `${provider} request failed (${status})`
}

/** A failed `fetch` says only "Failed to fetch"; for a custom server, say what usually causes it. */
function networkErrorMessage(config: ClientProviderConfig): string {
  // The browser's own text ("Failed to fetch", "network error") says nothing useful.
  if (isOpenRouter(config)) return 'Could not reach OpenRouter. Check your connection and try again.'
  if (isAnthropic(config)) return 'Could not reach Anthropic. Check your connection and try again.'
  const name = providerName(config)
  return `Could not reach ${name}. Check the URL and that the server is running; it must also allow requests from this page (CORS), and an https page cannot call plain http on another machine.`
}

export async function* providerChatStream(input: {
  messages: unknown[]
  config: ClientProviderConfig
  forwardedProps?: Record<string, unknown>
  threadId: string
  runId: string
  signal?: AbortSignal
}): AsyncGenerator<StreamChunk> {
  const { config, threadId, runId, signal } = input
  const name = providerName(config)
  const key = runKeyForRequest(threadId, input.forwardedProps)
  const messageId = crypto.randomUUID()
  const openaiMessages = buildChatMessages(
    input.messages,
    input.forwardedProps ?? {},
  )

  yield { type: EventType.RUN_STARTED, threadId, runId, timestamp: now() }

  let response: Response
  try {
    const body = requestBody(config, openaiMessages,
      typeof input.forwardedProps?.cacheSessionId === 'string' ? input.forwardedProps.cacheSessionId : threadId,
    )
    response = await fetch(requestUrl(config), {
      method: 'POST',
      headers: requestHeaders(config),
      // Web search is OpenRouter's plugin; other servers get a plain request.
      body: JSON.stringify(
        isAnthropic(config)
          ? anthropicRequestBody(config, openaiMessages, {
              // A link the browser could not read: let Claude fetch it.
              webFetch: unreadLinksIn(input.messages as Array<Record<string, unknown>>, textFromMessage).length > 0,
            })
          : isOpenRouter(config) ? applyWebSearch(body, input.forwardedProps) : body,
      ),
      signal,
    })
  } catch (error) {
    if (isAbortError(error, signal)) return
    yield {
      type: EventType.RUN_ERROR,
      message: networkErrorMessage(config),
      code: 'network',
      timestamp: now(),
    }
    return
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    yield {
      type: EventType.RUN_ERROR,
      message: errorMessageFromProvider(response.status, body, name),
      code: String(response.status),
      timestamp: now(),
    }
    return
  }

  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: 'assistant',
    timestamp: now(),
  }

  if (!response.body) {
    yield { type: EventType.RUN_ERROR, message: 'The provider returned no response. Try regenerating.', code: 'empty_response', timestamp: now() }
    return
  }

  let receivedText = false
  const webCitations = createWebCitationCollector()
  const parseAnthropic = isAnthropic(config) ? createAnthropicStreamParser() : null
  try {
    for await (const payload of readSseDataLines(response.body, signal)) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (parseAnthropic) {
        for (const item of parseAnthropic(payload)) {
          if (item.kind === 'error') {
            yield { type: EventType.RUN_ERROR, message: item.message, code: 'provider', timestamp: now() }
            return
          }
          if (item.kind === 'usage') recordRunUsage(key, item.usage)
          if (item.kind === 'stop') {
            const declined = stopReasonMessage(item.reason)
            if (declined && !receivedText) {
              yield { type: EventType.RUN_ERROR, message: declined, code: 'refusal', timestamp: now() }
              return
            }
          }
          if (item.kind === 'text') {
            receivedText = true
            yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: item.text, timestamp: now() }
          }
        }
        continue
      }
      if (payload.trim() === '[DONE]') break
      let event: { error?: unknown; choices?: Array<{ finish_reason?: string }> } | undefined
      try { event = JSON.parse(payload) } catch { /* Ignore non-JSON heartbeat frames. */ }
      if (event?.error || event?.choices?.[0]?.finish_reason === 'error') {
        yield { type: EventType.RUN_ERROR, message: event.error ? errorMessageFromProvider(response.status, payload, name) : 'The provider stopped with an error. Try regenerating.', code: 'provider', timestamp: now() }
        return
      }
      if (webCitations.add(event)) recordRunCitations(key, webCitations.citations())
      const usage = usageFromChunk(event)
      if (usage) recordRunUsage(key, usage)
      const delta = contentDeltaFromOpenAIData(payload)
      if (!delta) continue
      receivedText = true
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
        timestamp: now(),
      }
    }
  } catch (error) {
    if (isAbortError(error, signal)) {
      for (const chunk of finishStopped(messageId, threadId, runId)) yield chunk
      return
    }
    yield {
      type: EventType.RUN_ERROR,
      message: error instanceof Error ? error.message : `${name} stream failed`,
      code: 'stream',
      timestamp: now(),
    }
    return
  }

  if (!receivedText) {
    yield { type: EventType.RUN_ERROR, message: 'The provider returned no text. Try regenerating or choose another model.', code: 'empty_response', timestamp: now() }
    return
  }
  yield { type: EventType.TEXT_MESSAGE_END, messageId, timestamp: now() }
  yield {
    type: EventType.RUN_FINISHED,
    threadId,
    runId,
    timestamp: now(),
    outcome: { type: 'success' },
  }
}

export async function* runChat(input: RunChatInput): AsyncGenerator<StreamChunk> {
  const key = runKeyForRequest(input.threadId, input.forwardedProps)
  clearRunCitations(key)
  clearRunUsage(key)
  // The demo's sources arrive as a CUSTOM event; they belong to the
  // thread's run, not to the chat engine's message stream.
  for await (const chunk of routeChat(input)) {
    if (chunk.type === EventType.CUSTOM && chunk.name === CITATIONS_EVENT) {
      const citations = parseCitations(chunk.value)
      if (citations) recordRunCitations(key, citations)
      continue
    }
    yield chunk
  }
}

async function* routeChat(input: RunChatInput): AsyncGenerator<StreamChunk> {
  const config = loadProviderConfig()
  // "Try another model" asks for one reply from a model other than Settings'.
  const key = runKeyForRequest(input.threadId, input.forwardedProps)
  const model = input.model ?? claimNextModel(key)
  // Documents attached to the chat add an excerpts section and citations.
  // Retrieval reads the full transcript; compaction then trims what is sent.
  // Both happen here so every backend below gets the same request, while the
  // UI keeps the full transcript.
  const retrieved = await withDocuments({
    messages: input.messages,
    forwardedProps: mergeForwarded(input.data, input.forwardedProps),
    threadId: input.threadId,
    runKey: key,
  })
  const { citations } = retrieved
  const { messages, forwardedProps } = applySummaryToRequest(input.messages, retrieved.forwardedProps)
  const backend = resolveChatBackend(config)
  // Attachments are resolved from IndexedDB last, per backend: only the
  // browser's live path sends images; the demo gets them by name.
  const imagesInline = backend === 'live'
  const prepared = await prepareRequestMessages(messages, {
    imagesInline,
    anchorAttachments: parseAttachments(forwardedProps.anchorAttachments),
  })
  if (imagesInline && forwardedProps.describing !== true) describeImagesInBackground(prepared.sentImages)
  const requestMessages = prepared.messages

  if (backend === 'live' && config) {
    yield* providerChatStream({
      messages: requestMessages,
      config: model ? { ...config, model } : config,
      forwardedProps,
      threadId: input.threadId,
      runId: input.runId,
      signal: input.signal,
    })
    return
  }

  yield* withDocumentNote(mockChatStream({
    messages: requestMessages,
    threadId: input.threadId,
    runId: input.runId,
    quote:
      typeof forwardedProps.quote === 'string' ? forwardedProps.quote : undefined,
    webSearch: isWebSearch(forwardedProps),
    model,
    signal: input.signal,
  }), citations)
}

/** The reply's text, once it ends; `onText` sees it grow along the way. */
export async function collectAssistantText(
  stream: AsyncIterable<StreamChunk>,
  onText?: (text: string) => void,
): Promise<string> {
  let text = ''
  for await (const chunk of stream) {
    if (chunk.type === EventType.TEXT_MESSAGE_CONTENT && chunk.delta) {
      text += chunk.delta
      onText?.(text)
    } else if (chunk.type === EventType.RUN_ERROR) {
      throw new Error(chunk.message || 'Chat request failed')
    }
  }
  return text.trim()
}

export const treeChatConnection: ConnectConnectionAdapter = {
  async *connect(messages, data, abortSignal, runContext) {
    yield* runChat({
      messages,
      data,
      forwardedProps: runContext?.forwardedProps,
      threadId: runContext?.threadId ?? crypto.randomUUID(),
      runId: runContext?.runId ?? crypto.randomUUID(),
      signal: abortSignal,
    })
  },
}
