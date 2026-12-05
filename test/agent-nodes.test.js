import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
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
