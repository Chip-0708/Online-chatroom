import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAgentNodes } from '../server/agent-nodes.js'
import { startAgentNode } from '../agent/node.js'
import { defaultTools } from '../agent/tools.js'
import { MUTSUMI } from '../shared/ai.js'
import { login, password, startOverlay } from './overlay-fixture.js'

const agentDone = (event) => event.type === 'ai:agent' && ['done', 'error'].includes(event.status)

test('Agent 节点经覆盖网络接入，若叶睦只能调用请求者自己的节点', { timeout: 60_000 }, async (t) => {
  const share = await mkdtemp(join(tmpdir(), 'agent-share-'))
  t.after(() => rm(share, { recursive: true, force: true }))
  await writeFile(join(share, 'todo.txt'), '周五交报告')

  const overlay = await startOverlay(t)
  const [alice, bob] = await Promise.all([overlay.openClient(), overlay.openClient()])
  for (const [client, name] of [[alice, 'Alice'], [bob, 'Bob']]) {
    assert.equal((await client.request('register', { name, password })).ok, true)
    await login(client, name)
  }

  const tools = await defaultTools(share)
  const calls = []
  const agent = await startAgentNode({
    server: overlay.server.url, module: overlay.module, user: 'Alice', password, name: 'lab-omen', tools,
    log: (line) => calls.push(line),
  })
  t.after(() => agent.close())

  // 节点不进入在线列表；所有者收到节点清单，地址是节点在覆盖网络中的租约。
  const listed = await alice.waitFor((event) => event.type === 'nodes' && event.nodes.length === 1)
  assert.equal(listed.nodes[0].name, 'lab-omen')
  assert.equal(listed.nodes[0].ip, agent.lease.ip)
  assert.deepEqual(listed.nodes[0].tools.map(({ name }) => name), ['system_status', 'list_directory', 'read_text_file'])
  assert.equal(bob.events.some((event) => event.type === 'nodes'), false)
  const presence = alice.events.filter((event) => event.type === 'presence').at(-1)
  assert.deepEqual(presence.users.map(({ name }) => name).sort(), ['Alice', 'Bob'])

  await alice.request('send', { to: MUTSUMI.id, text: '看看 lab-omen 的状态', assistantProvider: 'demo' })
  const run = await alice.waitFor(agentDone)
  assert.equal(run.status, 'done', run.error)
  assert.deepEqual(run.steps.map(({ name, status }) => [name, status]), [
    ['list_nodes', 'ok'], ['call_node_tool', 'ok'], ['post_message', 'ok'],
  ])
  assert.equal(typeof run.steps[1].result.result.hostname, 'string')
  assert.equal(calls.length, 1)

  // Bob 看不到 Alice 的节点。
  await bob.request('send', { to: MUTSUMI.id, text: '看看 lab-omen 的状态', assistantProvider: 'demo' })
  const other = await bob.waitFor(agentDone)
  assert.deepEqual(other.steps[0].result.nodes, [])
  const reply = await bob.waitFor((event) => event.type === 'message' && event.message.sender.id === MUTSUMI.id)
  assert.match(reply.message.text, /没有在线的节点/)

  // 节点下线后从所有者的清单中移除。
  const from = alice.events.length
  await agent.close()
  await alice.waitFor((event) => event.type === 'nodes' && event.nodes.length === 0, from)
})

test('节点工具只读且限制在共享目录内', async (t) => {
  const share = await mkdtemp(join(tmpdir(), 'agent-share-'))
  t.after(() => rm(share, { recursive: true, force: true }))
  await writeFile(join(share, 'note.md'), '# 笔记\n内容')
  const tools = Object.fromEntries((await defaultTools(share)).map((tool) => [tool.name, tool]))
  assert.deepEqual((await tools.list_directory.run({})).entries.map(({ name }) => name), ['note.md'])
  assert.equal((await tools.read_text_file.run({ path: 'note.md' })).content, '# 笔记\n内容')
  await assert.rejects(tools.list_directory.run({ path: '..' }), /超出共享目录/)
  await assert.rejects(tools.read_text_file.run({ path: '../../etc/passwd' }), /超出共享目录|ENOENT/)
})

test('聊天内确认由 Rustack 节点执行一次，凭据与执行结果仅在对应边界内流转', async (t) => {
  let executions = 0
  const issuedToken = 'fixture-node-confirmation'
  const requestedArgs = { service: 'fixture-service' }
  const models = {
    catalog: [{ id: 'mock', name: '测试模型', model: 'fixture', available: true }],
    defaultAssistant: 'mock',
    async chat(_id, { messages }) {
      if (messages.at(-1)?.role === 'tool') {
        assert.doesNotMatch(JSON.stringify(messages), new RegExp(issuedToken))
        return { content: '请查看操作状态。', toolCalls: [] }
      }
      return { content: '', toolCalls: [{ id: 'fixture-tool', name: 'call_node_tool', arguments: JSON.stringify({
        capability: 'fixture', tool: 'fixture_change', arguments: requestedArgs,
      }) }] }
    },
  }
  const overlay = await startOverlay(t, { models })
  const [alice, bob, carol] = await Promise.all(['Alice', 'Bob', 'Carol'].map(async (name) => {
    const client = await overlay.openClient()
    assert.equal((await client.request('register', { name, password })).ok, true)
    await login(client, name)
    return client
  }))
  const agent = await startAgentNode({
    server: overlay.server.url, module: overlay.module, user: 'Alice', password, name: 'lab-fixture', capabilities: ['fixture'],
    tools: [{ name: 'fixture_change', inputSchema: { type: 'object', properties: { token: { type: 'string' } } },
      async run({ token, ...args }) {
        assert.deepEqual(args, requestedArgs)
        if (!token) return { needs_confirmation: true, token: issuedToken, summary: '更新测试服务', expires_in_seconds: 120 }
        assert.equal(token, issuedToken)
        executions++
        return { changed: true, detail: 'fixture-owner-result' }
      } }],
  })
  t.after(() => agent.close())

  assert.equal((await alice.request('send', { to: null, text: '@若叶睦 更新测试服务', assistantProvider: 'mock' })).ok, true)
  const pending = await alice.waitFor(({ message }) => message?.nodeOperation?.status === 'pending', 0, 2000)
  const { id, expiresAt, node, tool, summary } = pending.message.nodeOperation
  assert.ok(id)
  assert.ok(expiresAt > Date.now())
  assert.equal(node, 'lab-fixture')
  assert.equal(tool, 'fixture_change')
  assert.equal(summary, '更新测试服务')
  assert.equal(executions, 0)

  for (const [type, details] of [
    ['agentos:invoke', {}],
    ['agentos:acp_task', { task: 'fixture_change' }],
  ]) {
    const response = await alice.request(type, { ...details, node, tool, arguments: { ...requestedArgs, token: issuedToken } })
    assert.equal(response.code ?? response.result.output.code, 'INVALID_ARGUMENTS')
  }
  assert.equal(executions, 0)
  const unrelated = await bob.request('agentos:confirm', { id })
  assert.equal(unrelated.code, 'CONFIRMATION_NOT_FOUND')
  const outcomes = await Promise.all([alice.request('agentos:confirm', { id }), alice.request('agentos:confirm', { id })])
  assert.equal(outcomes.filter(({ ok }) => ok).length, 1)
  const done = await alice.waitFor(({ message }) => message?.nodeOperation?.status === 'completed')
  assert.equal(done.message.messageId, pending.message.messageId)
  assert.deepEqual(done.message.nodeOperation.result, { changed: true, detail: 'fixture-owner-result' })
  assert.equal(executions, 1)

  for (const client of [alice, bob, carol]) {
    const run = await client.waitFor(agentDone)
    assert.equal(run.status, 'done')
    assert.doesNotMatch(JSON.stringify(client.events), new RegExp(issuedToken))
  }
  for (const client of [bob, carol]) {
    assert.ok(!client.events.some(({ message }) => message?.nodeOperation))
    assert.doesNotMatch(JSON.stringify(client.events), /fixture-owner-result|fixture-service|lab-fixture/)
  }
})

test('过期确认与已重新连接的节点均不执行原操作', async () => {
  let now = 0
  const requests = []
  const registry = createAgentNodes({ now: () => now })
  const owner = { id: 'user-one' }
  const spec = { name: 'lab', mode: 'on-demand', tools: [{ name: 'change' }] }
  const session = { send: (event) => requests.push(event) }
  registry.attach(session, owner, spec)
  async function prepare(token) {
    const requested = registry.callDetailed(owner.id, spec.name, 'change')
    registry.result(session, { callId: requests.at(-1).callId, ok: true,
      result: { needs_confirmation: true, token, expires_in_seconds: 120 } })
    const { node, result } = await requested
    return registry.prepareConfirmation(owner.id, { node, tool: 'change', args: {}, result })
  }
  const outdated = await prepare('outdated')
  now = outdated.expiresAt
  assert.equal(registry.confirm(owner.id, outdated.id).status, 'expired')
  assert.equal(requests.length, 1)

  const beforeReconnect = await prepare('before-reconnect')
  registry.detach(session, { keepDormant: true })
  registry.attach({ send: (event) => requests.push(event) }, owner, spec)
  assert.equal(registry.confirm(owner.id, beforeReconnect.id).status, 'expired')
  assert.equal(requests.length, 2)
})
