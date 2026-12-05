import { setTimeout as delay } from 'node:timers/promises'
import { ChatError } from './chat-error.js'

const definitions = [
  { id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', keys: ['DS-KEY', 'DS-key', 'DEEPSEEK_API_KEY'], modelKey: 'DEEPSEEK_MODEL', model: 'deepseek-flash' },
  { id: 'glm', name: 'GLM（智谱）', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', keys: ['GLM_API_KEY', 'ZHIPU_API_KEY'], modelKey: 'GLM_MODEL', model: 'glm-4.7' },
  { id: 'doubao', name: '豆包（火山方舟）', url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', keys: ['ARK_API_KEY', 'DOUBAO_API_KEY'], modelKey: 'DOUBAO_MODEL', model: 'doubao-seed-2-0-lite-260428' },
]

const providerIdPattern = /^[a-zA-Z0-9_.:-]{1,128}$/

export function createModels({ env = process.env, fetcher = globalThis.fetch } = {}) {
  const demo = { id: 'demo', name: '本地演示', model: '规则演示', available: true, demo: true }
  const providers = definitions.map((item) => {
    const apiKey = item.keys.map((key) => env[key]?.trim()).find(Boolean)
    return { ...item, apiKey, available: Boolean(apiKey), model: env[item.modelKey]?.trim() || item.model }
  })
  const catalog = [...providers, demo].map(({ id, name, model, available }) => ({
    id, name, model, available, demo: id === 'demo',
  }))
  const defaultAssistant = catalog.find((item) => item.available && !item.demo)?.id ?? demo.id
  let active = 0

  async function requestCompletion(id, { messages, signal, maxTokens, tool, tools }) {
    signal?.throwIfAborted()
    const provider = providers.find((item) => item.id === id && item.available)
    if (!provider) throw new ChatError('MODEL_UNAVAILABLE', '所选模型尚未在服务端配置。')
    if (active >= 18) throw new ChatError('AI_BUSY', '模型请求较多，请稍后再试。')
    active += 1
    const timeout = AbortSignal.timeout(40_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const response = await fetcher(provider.url, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: provider.model,
          messages,
          thinking: { type: 'disabled' },
          [id === 'doubao' ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
          ...(tool && { tools, tool_choice: { type: 'function', function: { name: tool } } }),
        }),
        signal: requestSignal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        const errors = {
          401: '鉴权失败，请检查服务端 API Key。',
          402: '额度不足，请检查模型账号余额。',
          403: '无权调用该模型，请检查平台权限。',
          404: '找不到模型，请检查模型 ID 或推理接入点。',
          429: '请求过多，请稍后重试。',
        }
        throw new ChatError('MODEL_ERROR', `${provider.name}${errors[response.status] ?? `请求失败（HTTP ${response.status}）。`}`)
      }
      return await response.json()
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
    const body = await requestCompletion(id, {
      messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
      signal,
      maxTokens,
    })
    const answer = body?.choices?.[0]?.message?.content
    if (typeof answer !== 'string' || !answer.trim()) {
      const provider = providers.find((item) => item.id === id)
      throw new ChatError('MODEL_ERROR', `${provider.name}未返回可显示的文本。`)
    }
    return answer.trim()
  }

  async function callTool({ messages, tools, tool, signal, maxTokens }) {
    const body = await requestCompletion('deepseek', { messages, tools, tool, signal, maxTokens })
    const choice = body?.choices?.[0]
    const calls = choice?.message?.tool_calls
    const call = calls?.[0]
    if (choice?.finish_reason !== 'tool_calls' || !Array.isArray(calls) || calls.length !== 1 ||
        call?.type !== 'function' || call.function?.name !== tool || typeof call.function.arguments !== 'string' ||
        call.function.arguments.length > 24_000 || typeof call.id !== 'string' || !providerIdPattern.test(call.id) ||
        typeof body.id !== 'string' || !providerIdPattern.test(body.id)) {
      throw new ChatError('MODEL_TOOL_ERROR', `DeepSeek 未返回有效的 ${tool} 调用。`)
    }
    return {
      responseId: body.id,
      model: body.model,
      message: { role: 'assistant', content: choice.message.content ?? null, tool_calls: [call] },
    }
  }

  return { catalog, defaultAssistant, complete, callTool }
}
