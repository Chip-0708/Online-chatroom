import { setTimeout as delay } from 'node:timers/promises'
import { ChatError } from './chat-error.js'

const definitions = [
  { id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', keys: ['DS-KEY', 'DS-key', 'DEEPSEEK_API_KEY'], modelKey: 'DEEPSEEK_MODEL', model: 'deepseek-flash' },
  { id: 'glm', name: 'GLM（智谱）', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', keys: ['GLM_API_KEY', 'ZHIPU_API_KEY'], modelKey: 'GLM_MODEL', model: 'glm-4.7' },
  { id: 'doubao', name: '豆包（火山方舟）', url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', keys: ['ARK_API_KEY', 'DOUBAO_API_KEY'], modelKey: 'DOUBAO_MODEL', model: 'doubao-seed-2-0-lite-260428' },
]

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

  async function complete(id, { system, input, signal, maxTokens = 900, fallback }) {
    signal?.throwIfAborted()
    if (id === demo.id) {
      await delay(260, undefined, { signal })
      return fallback
    }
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
          messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
          thinking: { type: 'disabled' },
          [id === 'doubao' ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
        }),
        signal: requestSignal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        const messages = {
          401: '鉴权失败，请检查服务端 API Key。',
          402: '额度不足，请检查模型账号余额。',
          403: '无权调用该模型，请检查平台权限。',
          404: '找不到模型，请检查模型 ID 或推理接入点。',
          429: '请求过多，请稍后重试。',
        }
        throw new ChatError('MODEL_ERROR', `${provider.name}${messages[response.status] ?? `请求失败（HTTP ${response.status}）。`}`)
      }
      const body = await response.json()
      const text = body?.choices?.[0]?.message?.content
      if (typeof text !== 'string' || !text.trim()) {
        throw new ChatError('MODEL_ERROR', `${provider.name}未返回可显示的文本。`)
      }
      return text.trim()
    } catch (error) {
      if (signal?.aborted || error instanceof ChatError) throw error
      const details = timeout.aborted ? '请求超时，请重试。' : '连接失败，请检查服务端网络。'
      throw new ChatError('MODEL_ERROR', `${provider.name}${details}`)
    } finally {
      active -= 1
    }
  }

  return { catalog, defaultAssistant, complete }
}
