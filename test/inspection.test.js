import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startAgentNode } from '../agent/node.js'
import { MUTSUMI } from '../shared/ai.js'
import { login, password, startOverlay } from './overlay-fixture.js'

const card = (event) => event.message?.inspection
const finished = (event) => card(event) && card(event).status !== 'running'

function startNode(overlay, user, name, tool, run) {
  return startAgentNode({ server: overlay.server.url, module: overlay.module, user, password, name, tools: [{ name: tool, run }] })
}

test('巡检通过三个 Rustack 节点并行执行，逐项更新，并隔离其他账号和失败分支', async (t) => {
  const overlay = await startOverlay(t)
  const [owner, other] = await Promise.all([overlay.openClient(), overlay.openClient()])
  for (const [client, name] of [[owner, 'Alice'], [other, 'Bob']]) {
    assert.equal((await client.request('register', { name, password })).ok, true)
    await login(client, name)
  }
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const started = new Set()
  const gated = (kind, result) => async () => {
    started.add(kind)
    if (started.size === 3) entered.resolve()
    await release.promise
    return result()
  }
  let otherCalls = 0
  const nodes = await Promise.all([
    startNode(overlay, 'Alice', 'ops', 'system_status', gated('system', () => ({ cpu: { loadAverage: [0.2] }, memory: { usedPercent: 42 } }))),
    startNode(overlay, 'Alice', 'lab', 'h100_ondemand_status', gated('gpu', () => { throw new Error('fixture node failure') })),
    startNode(overlay, 'Alice', 'mac', 'pnp_list', gated('schedule', () => [{ title: '仅所有者可见', due: '2026-12-07' }])),
    startNode(overlay, 'Bob', 'foreign-gpu', 'slurm_cluster_status', async () => { otherCalls++; return { nodeCount: 0, runningJobs: 0, pendingJobs: 0 } }),
  ])
  t.after(async () => { release.resolve(); await Promise.all(nodes.map((node) => node.close())) })
  assert.equal((await owner.request('send', { to: null, text: '/巡检' })).ok, true)
  const before = await owner.waitFor(card)
  assert.equal(card(before).status, 'running')
  await Promise.race([entered.promise, new Promise((_, reject) => {
    setTimeout(() => reject(new Error('三个节点未并行启动')), 2000).unref()
  })])
  const parallel = await owner.waitFor((event) => card(event)?.steps.every((step) => step.status === 'running'))
  assert.deepEqual(card(parallel).steps.map((step) => step.node), ['ops', 'lab', 'mac'])
  release.resolve()
  const done = await owner.waitFor(finished)
  assert.equal(done.message.messageId, before.message.messageId)
  assert.equal(card(done).status, 'partial')
  assert.deepEqual(card(done).steps.map((step) => step.status), ['completed', 'failed', 'completed'])
  assert.match(card(done).steps[0].summary, /42%/)
  assert.match(card(done).steps[2].summary, /仅所有者可见/)
  assert.ok(card(done).steps.every((step) => Number.isInteger(step.durationMs)))
  assert.equal(otherCalls, 0)
  assert.match(card(done).steps[1].summary, /未能完成/)
  assert.equal(JSON.stringify(card(done)).includes('fixture node failure'), false)
  assert.ok(!other.events.some(card))
  assert.ok(!other.events.some((event) => event.message?.text === '/巡检'))

  const offset = owner.events.length
  const bob = other.events.find((event) => event.type === 'presence' && event.users.some((user) => user.name === 'Bob')).users.find((user) => user.name === 'Bob')
  assert.equal((await owner.request('send', { to: bob.id, text: '/巡检' })).ok, true)
  assert.match((await owner.waitFor(finished, offset)).message.conversationId, /^dm:/)
  assert.ok(!other.events.some(card))
  assert.equal((await other.request('send', { to: MUTSUMI.id, text: '/巡检' })).ok, true)
  const unavailable = await other.waitFor(finished)
  assert.deepEqual(card(unavailable).steps.map((step) => step.status), ['unavailable', 'completed', 'unavailable'])
  assert.equal(otherCalls, 1)
  assert.ok(!other.events.some((event) => event.type === 'ai:agent'))
})
