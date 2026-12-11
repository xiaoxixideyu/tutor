import { it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatRuntime, OutputLimitError, type ModelSettings } from '../src/runtime/chat.ts'
import { SessionLog } from '../src/runtime/session.ts'
import { normalizeUsage, type ReportedUsage } from '../src/core/cost.ts'
import type { LlmRequest, LlmResult, LlmTransport } from '../src/runtime/llm.ts'

const MODEL: ModelSettings = { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model',
  thinking: 'default', contextWindow: 262144, maxOutputTokens: 8192, requestsPerMinute: 8, researchDeadlineMs: 480_000 }

function runtimeWith(transport: LlmTransport, sessionsRoot: string): ChatRuntime {
  return new ChatRuntime({ model: MODEL, sessionsRoot, workspace: sessionsRoot, env: { ...process.env, TUTOR_MODEL_RATE_LIMIT_FILE: path.join(sessionsRoot, 'limits.sqlite') },
    transport, rateLimiter: new DisabledLimiter() as never })
}

// 测试不触碰真实 SQLite 队列；acquire/cooldown 由调度测试单独覆盖。
class DisabledLimiter {
  async acquire(): Promise<void> {}
  async cooldown(_signal: AbortSignal, retryAfterMs = 0): Promise<number> { return Math.max(61_000, retryAfterMs) }
}

it('委托工具的核验时间不挤占主模型生成时限，工具返回后可继续生成', async t => {
  const directory = tmp(t)
  const first: LlmResult = { finish: 'tool_calls', text: '', toolCalls: [{ id: 'delegate', type: 'function',
    function: { name: 'wait_for_content', arguments: '{}' } }] }
  const runtime = runtimeWith(queueTransport([first, { finish: 'stop', text: '完成' }]), directory)
  const chat = await runtime.createChat({ deadlineMs: 100, toolset: {
    definitions: async () => [{ name: 'wait_for_content', parameters: { type: 'object' } }],
    call: async () => { await new Promise(resolve => setTimeout(resolve, 300)); return { text: '已取得核验结果', isError: false } },
  } })
  assert.equal(await chat!.ask('准备下一步'), '完成')
})

function tmp(t: { after(cb: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tutor-chat-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function queueTransport(results: LlmResult[], onCall?: (request: LlmRequest) => void): LlmTransport {
  let index = 0
  return async (request, _signal, onChunk) => {
    onCall?.(request)
    const result = results[index++]
    if (!result) throw new Error('不应发起额外请求')
    if (result.finish !== 'error') onChunk(true)
    return result
  }
}

const stop = (usage: ReportedUsage | undefined, text: string): LlmResult => ({ finish: 'stop', text, ...(usage ? { usage } : {}) })
const length = (usage: ReportedUsage): LlmResult => ({ finish: 'length', text: '', usage })
const failure = (code: string, message: string, extras: { providerRetryAfterMs?: number; usage?: ReportedUsage } = {}): LlmResult => {
  const { usage, ...error } = extras
  return { finish: 'error', error: { code, message, ...error }, ...(usage ? { usage } : {}) }
}

it('传输用量与缓存输入互不重叠，统一累计且拒绝无效计数', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 5 }),
    { inputTokens: 60, outputTokens: 5 })
  assert.equal(normalizeUsage({ inputTokens: NaN, outputTokens: 0 }), null)
  assert.equal(normalizeUsage({ inputTokens: 1, outputTokens: 0, cacheReadTokens: -1 }), null)
  assert.equal(normalizeUsage(undefined), null)
})

it('真实截断/重试用量计入同一回合，重复读取和下一回合不重复累计', async (t) => {
  const root = tmp(t)
  const runtime = runtimeWith(queueTransport([
    length({ inputTokens: 1390, outputTokens: 2048 }),
    stop({ inputTokens: 1266, cacheReadTokens: 1344, outputTokens: 1424 }, '评分完成'),
    stop({ inputTokens: 10, outputTokens: 2 }, '下一次'),
  ]), root)
  const chat = (await runtime.createChat())!
  assert.equal(await chat.ask('评分'), '评分完成')
  assert.deepEqual(chat.lastTurnUsage(), { inputTokens: 4000, outputTokens: 3472 })
  assert.deepEqual(chat.totalUsage(), { inputTokens: 4000, outputTokens: 3472 })
  assert.deepEqual(chat.totalUsage(), { inputTokens: 4000, outputTokens: 3472 })
  await chat.ask('下一次')
  assert.deepEqual(chat.lastTurnUsage(), { inputTokens: 10, outputTokens: 2 })
  assert.deepEqual(chat.totalUsage(), { inputTokens: 4010, outputTokens: 3474 })
})

it('恢复会话计入已报告的失败尝试用量，最终失败也不清掉成本', async (t) => {
  const root = tmp(t)
  const log = new SessionLog(root, root)
  log.messages.push({ role: 'user', content: '历史请求' })
  log.messages.push({ role: 'assistant', content: '历史回复' })
  log.persistMessages()
  log.appendEvent('assistant/attempt', { usage: { inputTokens: 10, cacheWriteTokens: 20, outputTokens: 3 } })
  const runtime = runtimeWith(queueTransport([
    failure('PI_AI_ERROR', '网关错误', { usage: { inputTokens: 100, outputTokens: 20 } }),
    length({ inputTokens: 200, outputTokens: 30 }),
  ]), root)
  const chat = (await runtime.createChat({ resumeSessionId: log.id }))!
  assert.deepEqual(chat.totalUsage(), { inputTokens: 30, outputTokens: 3 })
  assert.deepEqual(chat.lastTurnUsage(), { inputTokens: 0, outputTokens: 0 })
  await assert.rejects(chat.ask('失败'), /模型回合失败/)
  await chat.flush()
  assert.deepEqual(chat.lastTurnUsage(), { inputTokens: 300, outputTokens: 50 })
  assert.deepEqual(chat.totalUsage(), { inputTokens: 330, outputTokens: 53 })
})

it('主动中止不会自动重启模型回合，已产生的用量仍被保留', async (t) => {
  const root = tmp(t)
  const transport: LlmTransport = async () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError', usage: { inputTokens: 30, outputTokens: 8 } })
  }
  const chat = (await runtimeWith(transport, root).createChat())!
  await assert.rejects(chat.ask('中途取消'), { name: 'AbortError' })
  assert.deepEqual(chat.totalUsage(), { inputTokens: 30, outputTokens: 8 })
})

it('空正文属于失败回合，仅重试一次并保留两次用量，且不重复写入学员消息', async (t) => {
  const root = tmp(t)
  const requests: LlmRequest[] = []
  const chat = (await runtimeWith(queueTransport([
    stop({ inputTokens: 10, outputTokens: 20 }, ''),
    stop({ inputTokens: 15, outputTokens: 25 }, '有效正文'),
  ], (request) => requests.push(request)), root).createChat())!
  assert.equal(await chat.ask('请求'), '有效正文')
  assert.deepEqual(chat.totalUsage(), { inputTokens: 25, outputTokens: 45 })
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.deepEqual(request.messages.filter((message) => message.role === 'user').map((message) => message.content), ['请求'])
  }
})

it('工具调用会把 reasoning_content 带入下一轮请求', async (t) => {
  const root = tmp(t)
  const requests: LlmRequest[] = []
  const toolCall: LlmResult = { finish: 'tool_calls', text: '', reasoningContent: '先调用搜索。',
    toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'web_fetch', arguments: '{}' } }] }
  const chat = (await runtimeWith(queueTransport([toolCall, stop(undefined, '完成')], request => requests.push(request)), root).createChat())!
  assert.equal(await chat.ask('请求'), '完成')
  assert.equal(requests.length, 2)
  const assistant = requests[1].messages.find(message => message.role === 'assistant' && message.tool_calls)
  assert.equal(assistant?.reasoning_content, '先调用搜索。')
})

it('普通回复的 reasoning_content 会持久化并在下一轮回传', async (t) => {
  const root = tmp(t)
  const requests: LlmRequest[] = []
  const chat = (await runtimeWith(queueTransport([
    { finish: 'stop', text: '第一轮回答', reasoningContent: '第一轮思考' },
    stop(undefined, '第二轮回答'),
  ], request => requests.push(request)), root).createChat())!
  assert.equal(await chat.ask('第一问'), '第一轮回答')
  assert.equal(await chat.ask('第二问'), '第二轮回答')
  const assistant = requests[1].messages.find(message => message.role === 'assistant' && message.content === '第一轮回答')
  assert.equal(assistant?.reasoning_content, '第一轮思考')
})

it('审查截断不重复原请求，404 等永久错误不重试，失败用量仍可读', async (t) => {
  const root = tmp(t)
  const lengthChat = (await runtimeWith(queueTransport([length({ inputTokens: 10, outputTokens: 4096 })]), root).createChat({ retryOnLength: false }))!
  await assert.rejects(lengthChat.ask('审查'), OutputLimitError)
  assert.equal(lengthChat.totalUsage().outputTokens, 4096)
  const unavailable = (await runtimeWith(queueTransport([failure('PI_AI_ERROR', '404 model is not found')]), root).createChat())!
  await assert.rejects(unavailable.ask('请求'), /404 model is not found/)
  const noChannel = (await runtimeWith(queueTransport([{
    finish: 'error',
    error: { code: 'SERVER', status: 503, message: '503: {"error":{"message":"No available channel for model deepseek-v4-flash","code":"model_not_found"}}' },
  }]), root).createChat())!
  // 若回合层错误地重试，queueTransport 会因为第二次请求抛出“不应发起额外请求”。
  await assert.rejects(noChannel.ask('请求'), /model_not_found/)
  for (const code of [401, 403, 404]) {
    const denied = (await runtimeWith(queueTransport([failure('PI_AI_ERROR', `${code}: unavailable`)]), root).createChat())!
    await assert.rejects(denied.ask('请求'), new RegExp(String(code)))
  }
})

it('已观察到的网关路由 404 走恢复退避，仍记录失败尝试费用；持续失败有明确上限', async (t) => {
  const root = tmp(t)
  const route: LlmResult = failure('PI_AI_ERROR', '404: {"message":"404 Route Not Found","type":"bad_response_status_code"}')
  const chat = (await runtimeWith(queueTransport([route, stop({ inputTokens: 3, outputTokens: 4 }, '恢复')]), root).createChat())!
  assert.equal(await chat.ask('请求'), '恢复')
  assert.deepEqual(chat.totalUsage(), { inputTokens: 3, outputTokens: 4 })
  const attempts = Array.from({ length: 9 }, () => route)
  const failed = (await runtimeWith(queueTransport(attempts), root).createChat())!
  await assert.rejects(failed.ask('持续失败'), /未恢复/)
})

it('请求总时限触发后中止在途请求并收敛，下一请求不会叠加旧回合', async (t) => {
  const root = tmp(t)
  let running = false
  let cancelled = 0
  const transport: LlmTransport = async (_request, signal) => {
    assert.equal(running, false)
    running = true
    return new Promise<LlmResult>((_resolve, reject) => {
      signal.addEventListener('abort', () => { cancelled++; running = false; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
    })
  }
  const chat = (await runtimeWith(transport, root).createChat({ deadlineMs: 20 }))!
  await assert.rejects(chat.ask('第一次'), /总时限/)
  await assert.rejects(chat.ask('第二次'), /总时限/)
  assert.equal(cancelled, 2)
  assert.equal(running, false)
})

it('小上下文窗口会裁剪历史并限制输出 token', async (t) => {
  const root = tmp(t)
  const log = new SessionLog(root, root)
  for (let index = 0; index < 6; index++) {
    log.messages.push({ role: 'user', content: `第${index}轮：${'甲'.repeat(2000)}` })
    log.messages.push({ role: 'assistant', content: `回答${index}：${'乙'.repeat(2000)}` })
  }
  log.appendEvent('turn/end', { reason: { kind: 'completed' } })
  log.persistMessages()
  let captured: LlmRequest | undefined
  const runtime = new ChatRuntime({
    model: { ...MODEL, contextWindow: 4096 }, sessionsRoot: root, workspace: root,
    env: { ...process.env, TUTOR_MODEL_RATE_LIMIT_FILE: path.join(root, 'limits.sqlite') },
    transport: async (request) => { captured = request; return stop(undefined, '回复') },
    rateLimiter: new DisabledLimiter() as never,
  })
  const chat = (await runtime.createChat({ resumeSessionId: log.id }))!
  assert.equal(await chat.ask('最新问题'), '回复')
  assert.ok(captured)
  assert.equal(captured.messages[0].role, 'system')
  assert.match(String(captured.messages[0].content), /上下文预算/)
  assert.deepEqual(captured.messages.filter((message) => message.role === 'user').map((message) => message.content), ['最新问题'])
  assert.equal(captured.maxTokens, 1536)
})

it('按模型设置的最大输出申请 token，不再固定为 8192', async (t) => {
  const root = tmp(t)
  let captured: LlmRequest | undefined
  const runtime = new ChatRuntime({
    model: { ...MODEL, contextWindow: 1_000_000, maxOutputTokens: 384_000 }, sessionsRoot: root, workspace: root,
    env: { ...process.env, TUTOR_MODEL_RATE_LIMIT_FILE: path.join(root, 'limits.sqlite') },
    transport: async (request) => { captured = request; return stop(undefined, '回复') },
    rateLimiter: new DisabledLimiter() as never,
  })
  const chat = (await runtime.createChat())!
  assert.equal(await chat.ask('写一段长回答'), '回复')
  assert.ok(captured)
  assert.equal(captured.maxTokens, 384_000)
})

it('模型设置热更新：下一回合用新渠道，渠道按设置缓存且会话与用量连续', async (t) => {  const root = tmp(t)
  const builtTransports: string[] = []
  const builtLimiters: string[] = []
  let current: ModelSettings = MODEL
  const runtime = new ChatRuntime({
    model: MODEL, sessionsRoot: root, workspace: root,
    env: { ...process.env, TUTOR_MODEL_RATE_LIMIT_FILE: path.join(root, 'limits.sqlite') },
    resolveModel: () => current,
    transportFactory: (settings) => {
      builtTransports.push(settings.model)
      // 任意回合数都可用：用于验证"设置未变不重建渠道"
      return async (_request, _signal, onChunk) => { onChunk(true); return stop({ inputTokens: 1, outputTokens: 1 }, `${settings.model} 回复`) }
    },
    limiterFactory: (settings) => { builtLimiters.push(settings.model); return new DisabledLimiter() as never },
  })
  const chat = (await runtime.createChat())!
  assert.equal(chat.model, 'fixture-model')
  assert.equal(await chat.ask('一'), 'fixture-model 回复')
  // 保存新设置：下一回合立即生效（无需重启流程）
  current = { ...MODEL, model: 'fixture-model-b', requestsPerMinute: 5 }
  assert.equal(chat.model, 'fixture-model-b')
  assert.equal(await chat.ask('二'), 'fixture-model-b 回复')
  assert.deepEqual(builtTransports, ['fixture-model', 'fixture-model-b'])
  assert.deepEqual(builtLimiters, ['fixture-model', 'fixture-model-b'])
  // 设置未再变化：继续复用（不重建），会话历史与用量连续
  assert.equal(await chat.ask('三'), 'fixture-model-b 回复')
  assert.deepEqual(builtTransports, ['fixture-model', 'fixture-model-b'])
  assert.deepEqual(chat.totalUsage(), { inputTokens: 3, outputTokens: 3 })
  // 固定注入的 transport/limiter 始终优先：热更新不会绕过测试替身
  const fixedRuntime = runtimeWith(queueTransport([stop(undefined, '固定通道')]), root)
  fixedRuntime.modelNow()
  assert.equal(await (await fixedRuntime.createChat())!.ask('请求'), '固定通道')
})

it('搜索服务热更新：下一步用新 MCP 设置，工具按设置缓存不重建', async (t) => {
  const root = tmp(t)
  let current: { url: string; token: string } | undefined
  const built: string[] = []
  const requests: LlmRequest[] = []
  const runtime = new ChatRuntime({
    model: MODEL, sessionsRoot: root, workspace: root,
    env: { ...process.env, TUTOR_MODEL_RATE_LIMIT_FILE: path.join(root, 'limits.sqlite') },
    transport: queueTransport([stop(undefined, '无工具回合'), stop(undefined, '新搜索服务回合'), stop(undefined, '复用回合')], (request) => requests.push(request)),
    rateLimiter: new DisabledLimiter() as never,
    resolveSearch: () => current,
    researchToolsFactory: (settings) => {
      built.push(settings.url)
      return {
        definitions: async () => [{ name: 'mcp__searchix__probe-search', description: 'probe', parameters: { type: 'object', properties: {} } }],
        call: async () => ({ text: 'ok', isError: false }),
        close: async () => {},
      }
    },
  })
  const chat = (await runtime.createChat({ tools: 'research' }))!
  // 初始没有搜索配置：只广告 web_fetch
  await chat.ask('一')
  assert.deepEqual((requests[0].tools ?? []).map((tool) => tool.name), ['web_fetch'])
  // 保存新搜索服务：下一步立即生效（无需新流程）
  current = { url: 'https://search-a.invalid/mcp', token: 'tok-a' }
  await chat.ask('二')
  assert.deepEqual((requests[1].tools ?? []).map((tool) => tool.name), ['web_fetch', 'mcp__searchix__probe-search'])
  assert.deepEqual(built, ['https://search-a.invalid/mcp'])
  // 设置未变：工具复用，不重复重建
  await chat.ask('三')
  assert.deepEqual(built, ['https://search-a.invalid/mcp'])
  await chat.flush()
})

it('工具循环中途异常回滚悬空 tool_calls，且多渠道缓存交替访问不反复重建', async (t) => {
  const root = tmp(t)
  const requests: LlmRequest[] = []
  let calls = 0
  const transport: LlmTransport = async (request) => {
    requests.push(request)
    calls++
    if (calls === 1) {
      return {
        finish: 'tool_calls',
        text: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'boom', arguments: '{}' } }],
      }
    }
    return stop(undefined, '恢复正常')
  }
  const runtime = runtimeWith(transport, root)
  const chat = (await runtime.createChat({
    toolset: {
      definitions: async () => [{ name: 'boom', parameters: { type: 'object' } }],
      call: async () => {
        throw new Error('tool boom')
      },
    },
  }))!
  assert.equal(await chat.ask('触发工具异常'), '恢复正常')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].messages.some((m) => m.role === 'assistant' && m.tool_calls), false)

  // 多渠道交替解析不抖动重建
  const built: string[] = []
  const multi = new ChatRuntime({
    model: MODEL,
    sessionsRoot: root,
    workspace: root,
    transportFactory: (s) => {
      built.push(s.model)
      return async () => stop(undefined, 'ok')
    },
    limiterFactory: () => new DisabledLimiter() as never,
  })
  const alt = { ...MODEL, baseUrl: 'https://judge.invalid/v1', model: 'jev-1' }
  multi.transportNow(MODEL)
  multi.transportNow(alt)
  multi.transportNow(MODEL)
  multi.transportNow(alt)
  assert.deepEqual(built, [MODEL.model, 'jev-1'])
})
