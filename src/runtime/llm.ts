// OpenAI 兼容 Chat Completions 客户端：流式 SSE、工具调用、用量映射与错误分类。
// 与网关的传输细节集中在这里；上层（chat.ts）只关心结构化的 LlmResult 与 LlmFailure。
import type { ReportedUsage } from '../core/cost.ts'
import type { ReasoningLevel } from '../core/reasoning.ts'

export interface ApiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ApiToolCall[]
  tool_call_id?: string
  // DeepSeek 思考模式要求把上一轮 assistant 的 reasoning_content 原样回传；
  // 旧会话没有这个字段时，请求层会补空串，不能省略。
  reasoning_content?: string
}

export interface ApiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ApiToolDef {
  name: string
  description?: string
  parameters?: Record<string, unknown>
}

export interface LlmRequest {
  messages: ApiMessage[]
  maxTokens?: number
  tools?: ApiToolDef[]
}

export interface LlmFailure {
  code: string
  message: string
  status?: number
  providerRetryAfterMs?: number
}

export type LlmResult =
  | { finish: 'stop' | 'tool_calls' | 'length'; text: string; toolCalls?: ApiToolCall[]; usage?: ReportedUsage; reasoningContent?: string }
  | { finish: 'error'; error: LlmFailure; usage?: ReportedUsage }

// onChunk 在每个流式帧到达时调用；参数为 true 表示正文文本增量（用于首字延迟诊断）。
export type LlmTransport = (request: LlmRequest, signal: AbortSignal, onChunk: (text: boolean) => void) => Promise<LlmResult>

export interface LlmTransportOptions {
  baseUrl: string
  apiKey: string
  model: string
  thinking: ReasoningLevel
  fetchImpl?: typeof fetch
}

// OpenAI/DeepSeek 的缓存字段互不重叠：prompt_tokens 含缓存命中/写入，input 只保留未缓存部分。
// 与 Harness 的计数语义一致（normalizeUsage 再把缓存加回总输入）。
export function mapOpenAiUsage(raw: unknown): ReportedUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const usage = raw as Record<string, unknown>
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined
  const output = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined
  if (prompt === undefined || output === undefined) return undefined
  const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>
  const cacheRead = firstNumber([details.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens]) ?? 0
  const cacheWrite = firstNumber([details.cache_write_tokens]) ?? 0
  const input = Math.max(0, prompt - cacheRead - cacheWrite)
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

function firstNumber(values: unknown[]): number | undefined {
  for (const value of values) if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

export function parseRetryAfterMs(headers: Headers): number | undefined {
  const ms = headers.get('retry-after-ms')
  if (ms !== null) {
    const parsed = Number(ms)
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed, 1_800_000)
  }
  const seconds = headers.get('retry-after')
  if (seconds !== null) {
    const parsed = Number(seconds)
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed * 1000, 1_800_000)
  }
  return undefined
}

export function classifyHttpFailure(status: number, body: string, headers?: Headers): LlmFailure {
  const detail = body.replace(/\s+/g, ' ').trim().slice(0, 700)
  const message = `${status}: ${detail || '请求失败'}`
  const providerRetryAfterMs = headers ? parseRetryAfterMs(headers) : undefined
  let code: string
  if (/insufficient_quota|billing_hard_limit|credit balance is too low/i.test(detail)) code = 'QUOTA_EXCEEDED'
  else if (status === 401 || status === 403) code = 'AUTH'
  else if (status === 429 || /rate.?limit/i.test(detail)) code = 'RATE_LIMIT'
  else if (status === 413 || status === 400 || status === 422) code = 'INVALID_REQUEST'
  else if (status >= 500) code = 'SERVER'
  else code = 'PI_AI_ERROR'
  return { code, message, status, ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}) }
}

export function classifyTransportFailure(error: unknown): LlmFailure {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''
  if (name === 'AbortError' || name === 'TimeoutError') return { code: 'TIMEOUT', message }
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return { code: 'TIMEOUT', message }
  return { code: 'TRANSPORT', message }
}

interface StreamDelta {
  content?: string | null
  reasoning_content?: string | null
  reasoning?: string | null
  tool_calls?: {
    index?: number
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }[]
}

interface StreamChunk {
  choices?: { delta?: StreamDelta; finish_reason?: string | null;
    message?: { content?: string | null; tool_calls?: ApiToolCall[]; reasoning_content?: string | null; reasoning?: string | null } }[]
  usage?: unknown
  error?: { message?: string; code?: string | number; type?: string }
}

// 推理控制按模型族生效：不同厂商用不同参数名和档位表达"推理强度"。
// - minimax-*：reasoning_effort（minimal < low < medium）；更高档回落到 medium。
// - deepseek-*：reasoning_effort（minimal/low→low，medium/high→high，max→max）；官方 V4.1 文档为 low/high/max，
//   当前网关还接受 thinking 开关。网关 v 系列/flash 路由只发 thinking 时不下推理，因此同时下发两种参数。
// - 其他模型：把所选档位按 OpenAI 兼容的 reasoning_effort 下发；不支持该参数的模型需用设置里的“测试模型”确认。
// - default：不注入参数，跟随渠道默认；off：优先关闭 thinking/给出最低档。
export function thinkingRequestParams(model: string, level: ReasoningLevel): Record<string, unknown> {
  if (/^minimax/i.test(model)) {
    // 该渠道的"服务默认"会把输出预算烧在推理上；default 仍对齐到 low，保留原有保护。
    const effort = level === 'default' || level === 'low' ? 'low' : level === 'off' || level === 'minimal' ? 'minimal' : 'medium'
    return { reasoning_effort: effort }
  }
  if (level === 'default') return {}
  if (/^deepseek/i.test(model)) {
    if (level === 'off') return { thinking: { type: 'disabled' } }
    const effort = level === 'max' ? 'max' : level === 'minimal' || level === 'low' ? 'low' : 'high'
    return { thinking: { type: 'enabled' }, reasoning_effort: effort }
  }
  if (level === 'off') return { thinking: { type: 'disabled' } }
  return { reasoning_effort: level }
}

// DeepSeek 思考模式要求历史里的每个 assistant 消息都带 reasoning_content；
// 旧会话（或由其他模型创建的会话）没有这个字段时补空串。只在思考模式注入，
// 关闭思考时保持原样，避免把非标准字段发给不认识的渠道。
export function normalizeApiMessages(messages: ApiMessage[], model: string, thinking: ReasoningLevel): ApiMessage[] {
  if (thinking === 'off' || !/deepseek/i.test(model)) return messages
  let changed = false
  const normalized = messages.map((message) => {
    if (message.role !== 'assistant' || typeof message.reasoning_content === 'string') return message
    changed = true
    return { ...message, reasoning_content: '' }
  })
  return changed ? normalized : messages
}

function buildRequestBody(options: LlmTransportOptions, request: LlmRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    messages: normalizeApiMessages(request.messages, options.model, options.thinking),
    stream: true,
    stream_options: { include_usage: true },
  }
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens
  if (request.tools && request.tools.length > 0) body.tools = request.tools.map(tool => ({ type: 'function', function: tool }))
  Object.assign(body, thinkingRequestParams(options.model, options.thinking))
  return body
}

function parseCompletionBody(text: string): LlmResult | null {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return null }
  const chunk = parsed as StreamChunk
  if (chunk.error) return { finish: 'error', error: { code: 'PI_AI_ERROR', message: chunk.error.message ?? '网关返回错误' } }
  const choice = chunk.choices?.[0]
  if (!choice) return null
  const message = choice.message ?? { content: choice.delta?.content,
    reasoning_content: choice.delta?.reasoning_content, reasoning: choice.delta?.reasoning }
  const finishReason = choice.finish_reason ?? null
  const toolCalls = message.tool_calls?.length ? message.tool_calls : undefined
  const usage = mapOpenAiUsage(chunk.usage)
  const reasoningContent = typeof message.reasoning_content === 'string' ? message.reasoning_content
    : typeof message.reasoning === 'string' ? message.reasoning : undefined
  const reasoning = reasoningContent ? { reasoningContent } : {}
  if (finishReason === 'length') return { finish: 'length', text: message.content ?? '', ...(usage ? { usage } : {}), ...reasoning }
  if (toolCalls) return { finish: 'tool_calls', text: message.content ?? '', toolCalls, ...(usage ? { usage } : {}), ...reasoning }
  return { finish: 'stop', text: message.content ?? '', ...(usage ? { usage } : {}), ...reasoning }
}

export function openaiTransport(options: LlmTransportOptions): LlmTransport {
  const fetchImpl = options.fetchImpl ?? fetch
  const url = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${options.apiKey}`,
    accept: 'text/event-stream',
  }
  return async (request, signal, onChunk) => {
    let response: Response
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(buildRequestBody(options, request)), signal })
    } catch (error) {
      if (signal.aborted) throw error
      return { finish: 'error', error: classifyTransportFailure(error) }
    }
    if (!response.ok) {
      let detail = ''
      try { detail = await response.text() } catch { /* 响应体不可读时只保留状态码 */ }
      return { finish: 'error', error: classifyHttpFailure(response.status, detail, response.headers) }
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      const result = parseCompletionBody(await response.text())
      return result ?? { finish: 'error', error: { code: 'TRANSPORT', message: '网关返回了无法解析的 JSON 响应' } }
    }
    if (!response.body) return { finish: 'error', error: { code: 'TRANSPORT', message: '网关响应没有正文流' } }

    let text = ''
    let reasoningContent = ''
    let usage: ReportedUsage | undefined
    let finishReason: string | null = null
    let sawDone = false
    let failure: LlmFailure | undefined
    const toolCalls: ApiToolCall[] = []
    const decoder = new TextDecoder()
    const reader = response.body.getReader()
    let buffer = ''
    const consumeLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) return
      const payload = trimmed.slice('data:'.length).trim()
      if (payload === '[DONE]') { sawDone = true; return }
      if (payload === '') return
      let chunk: StreamChunk
      try { chunk = JSON.parse(payload) as StreamChunk } catch { return }
      if (chunk.error) {
        failure = { code: 'PI_AI_ERROR', message: chunk.error.message ?? '流式响应中返回错误' }
        return
      }
      const mapped = mapOpenAiUsage(chunk.usage)
      if (mapped) usage = mapped
      const choice = chunk.choices?.[0]
      if (!choice) return
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishReason = choice.finish_reason
      const delta = choice.delta
      if (!delta) return
      if (typeof delta.content === 'string' && delta.content !== '') {
        text += delta.content
        onChunk(true)
      }
      // reasoning_content 与正文可能出现在同一帧；不能写成 else if，否则会丢掉思考内容。
      // 它不是展示正文，但下一轮请求必须原样带回（DeepSeek 思考模式的硬要求）。
      const reasoningDelta = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : ''
      if (reasoningDelta !== '') {
        reasoningContent += reasoningDelta
        onChunk(false)
      }
      for (const call of delta.tool_calls ?? []) {
        const index = call.index ?? toolCalls.length
        while (toolCalls.length <= index) toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } })
        const target = toolCalls[index]
        if (call.id) target.id = call.id
        if (call.function?.name) target.function.name += call.function.name
        if (call.function?.arguments) target.function.arguments += call.function.arguments
        onChunk(false)
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        onChunk(false)
        buffer += decoder.decode(value, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          consumeLine(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') consumeLine(buffer)
    } catch (error) {
      if (signal.aborted) throw error
      return { finish: 'error', error: classifyTransportFailure(error), ...(usage ? { usage } : {}) }
    }
    if (failure) return { finish: 'error', error: failure, ...(usage ? { usage } : {}) }
    // 正常 SSE 应以 finish_reason 收尾；连 [DONE] 都没有，说明网关/中转在生成完成前断流。
    // 不能按 stop 接受半截正文，否则会把截断内容当成完整结果发布。
    // 兼容只发 [DONE] 而不发 finish_reason 的中转：有明确结束标记时仍按完整回复处理。
    if (finishReason === null && !sawDone) {
      return { finish: 'error', error: {
        code: 'TRANSPORT',
        message: '模型流在 finish_reason 或 [DONE] 之前结束，响应可能被截断',
      }, ...(usage ? { usage } : {}) }
    }
    if (finishReason === 'content_filter') return { finish: 'error', error: { code: 'PI_AI_ERROR', message: '网关按内容策略拦截了本次回复（content_filter）' }, ...(usage ? { usage } : {}) }
    const completeCalls = toolCalls.filter(call => call.id !== '' || call.function.name !== '')
    const reasoning = reasoningContent ? { reasoningContent } : {}
    if (finishReason === 'length') return { finish: 'length', text, ...(usage ? { usage } : {}), ...reasoning }
    if (finishReason === 'tool_calls' || finishReason === 'function_call' || completeCalls.length > 0) {
      // 网关声明 tool_calls 却没有给出任何有效调用时不能继续循环：
      // 上层会把它当成"模型要求调用工具"，导致空转直到超时。
      if (completeCalls.length === 0) {
        return { finish: 'error', error: { code: 'PI_AI_ERROR', message: '模型返回 tool_calls 但没有可执行的工具调用' }, ...(usage ? { usage } : {}) }
      }
      return { finish: 'tool_calls', text, toolCalls: completeCalls, ...(usage ? { usage } : {}), ...reasoning }
    }
    return { finish: 'stop', text, ...(usage ? { usage } : {}), ...reasoning }
  }
}
