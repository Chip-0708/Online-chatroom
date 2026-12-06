import { setTimeout as delay } from 'node:timers/promises'
import { ChatError } from './chat-error.js'
import { runOmp } from './agents/omp.js'

const definitions = [
  { id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', keys: ['DEEPSEEK_API_KEY'], modelKey: 'DEEPSEEK_MODEL', model: 'deepseek-flash', thinkingSwitch: true },
  { id: 'glm', name: 'GLM（智谱）', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', keys: ['GLM_API_KEY', 'ZHIPU_API_KEY'], modelKey: 'GLM_MODEL', model: 'glm-4.7', thinkingSwitch: true },
  { id: 'doubao', name: '豆包（火山方舟）', url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', keys: ['ARK_API_KEY', 'DOUBAO_API_KEY'], modelKey: 'DOUBAO_MODEL', model: 'doubao-seed-2-0-lite-260428', thinkingSwitch: true },
  // 任意 OpenAI Chat Completions 兼容服务（如百炼、OpenRouter、自建 vLLM），需同时配置地址和密钥。
  { id: 'openai', name: 'OpenAI 兼容', baseKey: 'OPENAI_COMPAT_BASE_URL', nameKey: 'OPENAI_COMPAT_NAME', keys: ['OPENAI_COMPAT_API_KEY'], modelKey: 'OPENAI_COMPAT_MODEL', model: 'gpt-4o-mini' },
]

const statusMessages = {
  400: '拒绝了请求参数（HTTP 400），请确认模型支持工具调用。',
  401: '鉴权失败，请检查服务端 API Key。',
  402: '额度不足，请检查模型账号余额。',
  403: '无权调用该模型，请检查平台权限。',
  404: '找不到模型，请检查模型 ID 或推理接入点。',
  429: '请求过多，请稍后重试。',
}

function resolveProvider(item, env) {
  const apiKey = item.keys.map((key) => env[key]?.trim()).find(Boolean)
  const base = item.baseKey ? env[item.baseKey]?.trim().replace(/\/+$/, '') : null
  const url = item.baseKey ? (base ? `${base}/chat/completions` : null) : item.url
  return {
    ...item,
    apiKey,
    url,
    name: (item.nameKey && env[item.nameKey]?.trim()) || item.name,
    available: Boolean(apiKey && url),
    model: env[item.modelKey]?.trim() || item.model,
  }
}

export function createModels({ env = process.env, fetcher = globalThis.fetch } = {}) {
  const demo = { id: 'demo', name: '本地演示', model: '规则演示', available: true, demo: true }
  const providers = definitions.map((item) => resolveProvider(item, env))
  const catalog = [...providers, demo].map(({ id, name, model, available }) => ({
    id, name, model, available, demo: id === 'demo',
  }))
  const defaultAssistant = catalog.find((item) => item.available && !item.demo)?.id ?? demo.id
  let active = 0
  let activeAgents = 0
  const ompBinary = env.AGENT_OMP_BIN?.trim()

  async function runAgent(id, options) {
    const provider = providers.find((item) => item.id === id && item.available)
    if (!provider) throw new ChatError('MODEL_UNAVAILABLE', '所选模型尚未在服务端配置。')
    if (activeAgents >= 2) throw new ChatError('AI_BUSY', 'Oh My Pi 当前有两个请求在执行，请稍后再试。')
    activeAgents += 1
    try {
      return await runOmp({ ...options, binary: ompBinary, provider })
    } finally {
      activeAgents -= 1
    }
  }

  // 发出一次 Chat Completions 请求，返回 choices[0].message。
  async function post(id, body, signal) {
    const provider = providers.find((item) => item.id === id && item.available)
    if (!provider) throw new ChatError('MODEL_UNAVAILABLE', '所选模型尚未在服务端配置。')
    if (active >= 18) throw new ChatError('AI_BUSY', '模型请求较多，请稍后再试。')
    active += 1
    const timeout = AbortSignal.timeout(40_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const { maxTokens, ...rest } = body
      const response = await fetcher(provider.url, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: provider.model,
          ...rest,
          ...(provider.thinkingSwitch ? { thinking: { type: 'disabled' } } : {}),
          [id === 'doubao' ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
        }),
        signal: requestSignal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new ChatError('MODEL_ERROR', `${provider.name}${statusMessages[response.status] ?? `请求失败（HTTP ${response.status}）。`}`)
      }
      const message = (await response.json())?.choices?.[0]?.message
      if (!message || typeof message !== 'object') {
        throw new ChatError('MODEL_ERROR', `${provider.name}未返回可解析的消息。`)
      }
      return message
    } catch (error) {
      if (signal?.aborted || error instanceof ChatError) throw error
      const details = timeout.aborted ? '请求超时，请重试。' : '连接失败，请检查服务端网络。'
      throw new ChatError('MODEL_ERROR', `${provider.name}${details}`)
    } finally {
      active -= 1
    }
  }

  async function complete(id, { system, input, signal, maxTokens = 900, fallback }) {
    signal?.throwIfAborted()
    if (id === demo.id) {
      await delay(260, undefined, { signal })
      return fallback
    }
    const message = await post(id, {
      messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
      maxTokens,
    }, signal)
    const text = message.content
    if (typeof text !== 'string' || !text.trim()) {
      const name = providers.find((item) => item.id === id)?.name ?? id
      throw new ChatError('MODEL_ERROR', `${name}未返回可显示的文本。`)
    }
    return text.trim()
  }

  // 带工具的一轮对话。返回 { content, toolCalls: [{ id, name, arguments }] }，arguments 为 JSON 字符串。
  // 本地演示由调用方传入 demo(messages) 规划下一步，工具仍由调用方真实执行。
  async function chat(id, { messages, tools, signal, maxTokens = 900, demo: planner }) {
    signal?.throwIfAborted()
    if (id === demo.id) {
      if (!planner) throw new ChatError('MODEL_UNAVAILABLE', '本地演示不支持该功能。')
      await delay(220, undefined, { signal })
      return planner(messages)
    }
    const message = await post(id, {
      messages,
      ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
      maxTokens,
    }, signal)
    const toolCalls = (Array.isArray(message.tool_calls) ? message.tool_calls : [])
      .filter((call) => call?.function?.name)
      .map((call, index) => ({
        id: call.id || `call_${index}`,
        name: call.function.name,
        arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {}),
      }))
    return { content: typeof message.content === 'string' ? message.content.trim() : '', toolCalls }
  }

  return { catalog, defaultAssistant, complete, chat, ...(ompBinary && { runAgent }) }
}
