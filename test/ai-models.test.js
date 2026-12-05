import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModels } from '../server/ai-models.js'

test('三家模型使用各自的接口、密钥和模型 ID，目录隐藏密钥', async () => {
  const requests = []
  const models = createModels({
    env: {
      DEEPSEEK_API_KEY: 'test-ds',
      ZHIPU_API_KEY: 'test-glm',
      DOUBAO_API_KEY: 'test-ark',
      DOUBAO_MODEL: 'ep-test',
    },
    async fetcher(url, options) {
      requests.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) })
      return Response.json({ choices: [{ message: { content: '收到' } }] })
    },
  })
  const input = { question: '课程项目如何分工？' }
  for (const id of ['deepseek', 'glm', 'doubao']) {
    assert.equal(await models.complete(id, { system: '任务分工', input, maxTokens: 300 }), '收到')
  }
  assert.deepEqual(requests.map(({ url, auth, body }) => [url, auth, body.model, body.max_tokens, body.max_completion_tokens]), [
    ['https://api.deepseek.com/chat/completions', 'Bearer test-ds', 'deepseek-flash', 300, undefined],
    ['https://open.bigmodel.cn/api/paas/v4/chat/completions', 'Bearer test-glm', 'glm-4.7', 300, undefined],
    ['https://ark.cn-beijing.volces.com/api/v3/chat/completions', 'Bearer test-ark', 'ep-test', undefined, 300],
  ])
  assert.deepEqual(requests[0].body.messages, [
    { role: 'system', content: '任务分工' },
    { role: 'user', content: JSON.stringify(input) },
  ])
  assert.equal(JSON.stringify(models.catalog).includes('test-ark'), false)
  assert.equal(models.defaultAssistant, 'deepseek')
  const noKeys = createModels({ env: {} })
  assert.deepEqual(noKeys.catalog.filter(({ available }) => available).map(({ id }) => id), ['demo'])
  await assert.rejects(noKeys.complete('glm', { system: '', input }), { code: 'MODEL_UNAVAILABLE' })
})

test('OpenAI 兼容模型：工具调用请求带 tools，解析 tool_calls，地址和密钥缺一不可用', async () => {
  const requests = []
  const models = createModels({
    env: {
      OPENAI_COMPAT_API_KEY: 'test-oa',
      OPENAI_COMPAT_BASE_URL: 'https://llm.example.com/v1/',
      OPENAI_COMPAT_MODEL: 'kimi-test',
      OPENAI_COMPAT_NAME: '百炼',
    },
    async fetcher(url, options) {
      requests.push({ url, body: JSON.parse(options.body) })
      return Response.json({ choices: [{ message: {
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_chat_history', arguments: '{"limit":3}' } }],
      } }] })
    },
  })
  assert.equal(models.defaultAssistant, 'openai')
  assert.equal(models.catalog.find(({ id }) => id === 'openai').name, '百炼')
  const tools = [{ type: 'function', function: { name: 'read_chat_history', parameters: { type: 'object', properties: {} } } }]
  const reply = await models.chat('openai', { messages: [{ role: 'user', content: '总结' }], tools, maxTokens: 200 })
  assert.deepEqual(reply, { content: '', toolCalls: [{ id: 'call_1', name: 'read_chat_history', arguments: '{"limit":3}' }] })
  assert.equal(requests[0].url, 'https://llm.example.com/v1/chat/completions')
  assert.equal(requests[0].body.model, 'kimi-test')
  assert.equal(requests[0].body.tool_choice, 'auto')
  assert.equal(requests[0].body.thinking, undefined)
  assert.deepEqual(requests[0].body.tools, tools)

  const missingBase = createModels({ env: { OPENAI_COMPAT_API_KEY: 'k' } })
  assert.equal(missingBase.catalog.find(({ id }) => id === 'openai').available, false)
})
