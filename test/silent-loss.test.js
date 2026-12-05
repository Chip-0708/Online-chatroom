import assert from 'node:assert/strict'
import { test } from 'node:test'
import { login, password, startOverlay } from './overlay-fixture.js'

const online = (count) => (event) => event.type === 'presence' && event.users.length === count

// 静默断网：链路保持连接但不再传递任何包，中继不知道节点已离开，没有 ICMP。
// 服务端由 TCP 自身检测：无未确认数据时 keepalive 10 + 3 × 3 = 19 s，有未确认数据时 R2 = 20 s。
test('静默断网由 keepalive / R2 在 20 秒内检测', { timeout: 40_000 }, async (t) => {
  const overlay = await startOverlay(t)
  const [alice, bob] = await Promise.all([overlay.openClient(), overlay.openClient()])
  for (const [client, name] of [[alice, 'Alice'], [bob, 'Bob']]) {
    assert.equal((await client.request('register', { name, password })).ok, true)
    await login(client, name)
  }
  await alice.waitFor(online(2))

  const from = alice.events.length
  const cutAt = Date.now()
  bob.node.link.send = () => {}
  bob.node.receive = () => {}
  await alice.waitFor(online(1), from, 25_000)
  const elapsed = Date.now() - cutAt
  assert.ok(elapsed >= 15_000 && elapsed < 21_500, `${elapsed} ms`)
  assert.equal(overlay.server.relay.snapshot().stats.icmp, 0)
})
