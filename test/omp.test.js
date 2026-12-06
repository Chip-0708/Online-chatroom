import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runOmp } from '../server/agents/omp.js'

async function runtime(t, script) {
  const dir = await mkdtemp(join(tmpdir(), 'lain-omp-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const binary = join(dir, 'omp.mjs')
  await writeFile(binary, `#!${process.execPath}
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
assert.ok(args.includes('--no-tools'))
assert.ok(args.includes('--no-extensions'))
assert.ok(args.includes('--no-session'))
assert.equal(process.env.LAIN_OMP_MODEL_KEY, 'unit-model-key')
const config = JSON.parse(await readFile(process.env.PI_CODING_AGENT_DIR + '/models.yml', 'utf8'))
assert.equal(config.providers.lain.apiKey, 'LAIN_OMP_MODEL_KEY')
assert.equal(config.providers.lain.baseUrl, 'https://example.com/v1')
assert.equal(config.providers.lain.models[0].id, 'unit-model')
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const event = JSON.parse(line)
  ${script}
}
`)
  await chmod(binary, 0o700)
  return {
    binary,
    provider: { url: 'https://example.com/v1/chat/completions', model: 'unit-model', apiKey: 'unit-model-key' },
    system: '工具权限说明',
    input: '/research 这是聊天文本',
    tools: [{ type: 'function', function: { name: 'read_chat_history', description: '读取授权记录', parameters: { type: 'object' } } }],
    signal: AbortSignal.timeout(5000),
  }
}

test('OMP 以 RPC 注册现有人设工具，返回真实回调结果并读取最终答复', async (t) => {
  const configuration = await runtime(t, `
    if (event.type === 'set_host_tools') {
      assert.deepEqual(event.tools.map((tool) => [tool.name, tool.loadMode]), [['read_chat_history', 'essential']])
      emit({ type: 'response', command: event.type, id: event.id, success: true })
    }
    if (event.type === 'prompt') {
      assert.equal(event.message.startsWith('/'), false)
      assert.match(event.message, /这是聊天文本/)
      emit({ type: 'response', command: event.type, id: event.id, success: true })
      emit({ type: 'host_tool_call', id: 'host_1', toolCallId: 'tool_1', toolName: 'read_chat_history', arguments: { limit: 2 } })
    }
    if (event.type === 'host_tool_result') {
      assert.equal(event.id, 'host_1')
      assert.deepEqual(JSON.parse(event.result.content[0].text), { messages: ['授权内容'] })
      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '内部推理' }, { type: 'text', text: '已读取。' }] } })
      emit({ type: 'prompt_result', id: 'turn', status: 'completed' })
    }
  `)
  const actual = await runOmp({ ...configuration, async invoke(call) {
    assert.deepEqual(call, { id: 'tool_1', name: 'read_chat_history', args: { limit: 2 } })
    return { value: { messages: ['授权内容'] }, isError: false }
  } })
  assert.equal(actual, '已读取。')
})

test('OMP 进程断开时，错误消息不包含运行时输出和凭据', async (t) => {
  const configuration = await runtime(t, `
    process.stderr.write(process.env.LAIN_OMP_MODEL_KEY)
    process.exit(7)
  `)
  await assert.rejects(runOmp(configuration), { message: 'Oh My Pi 进程在答复完成前退出。' })
})

test('取消 OMP 等待会退出子进程并返回取消原因', async (t) => {
  const configuration = await runtime(t, `
    if (event.type === 'set_host_tools') emit({ type: 'response', command: event.type, id: event.id, success: true })
  `)
  const controller = new AbortController()
  const pending = runOmp({ ...configuration, signal: controller.signal })
  const timer = setTimeout(() => controller.abort(), 120)
  try {
    await assert.rejects(pending, { name: 'AbortError' })
  } finally {
    clearTimeout(timer)
  }
})
