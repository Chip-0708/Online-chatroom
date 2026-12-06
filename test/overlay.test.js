import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ipToInt } from '../shared/overlay/rustack.js'
import { startOverlay } from './overlay-fixture.js'

// 手工构造一个 IPv4 包（协议号 6，载荷为空的 TCP 不重要：中继只看 IPv4 首部）。
function ipv4(src, dst, ttl = 64) {
  const packet = new Uint8Array(20)
  const view = new DataView(packet.buffer)
  packet[0] = 0x45
  view.setUint16(2, packet.length)
  packet[8] = ttl
  packet[9] = 6
  view.setUint32(12, ipToInt(src))
  view.setUint32(16, ipToInt(dst))
  let sum = 0
  for (let index = 0; index < 20; index += 2) sum += view.getUint16(index)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  view.setUint16(10, ~sum & 0xffff)
  return packet
}

async function rawLink(relayUrl) {
  const socket = new WebSocket(relayUrl)
  socket.binaryType = 'arraybuffer'
  const lease = await new Promise((resolve, reject) => {
    socket.onmessage = (event) => resolve(JSON.parse(event.data))
    socket.onerror = reject
  })
  return { socket, lease }
}

test('中继按租约做入站源地址校验，丢弃 TTL 耗尽、校验和错误和不可达的包', async (t) => {
  const overlay = await startOverlay(t)
  const { socket, lease } = await rawLink(overlay.relayUrl)
  t.after(() => socket.close())
  assert.match(lease.ip, /^10\.0\.0\.\d+$/)
  assert.equal(lease.server, '10.0.0.2')

  const corrupt = ipv4(lease.ip, lease.server)
  corrupt[19] ^= 1
  socket.send(ipv4('10.0.0.2', lease.server))
  socket.send(ipv4(lease.ip, lease.server, 1))
  socket.send(corrupt)
  socket.send(ipv4(lease.ip, '10.0.0.250'))
  socket.send(ipv4(lease.ip, lease.server))
  await delay(200)

  const { stats } = overlay.server.relay.snapshot()
  assert.deepEqual(stats.dropped, { malformed: 0, checksum: 1, spoofed: 1, ttl: 1, unreachable: 1 })
  assert.equal(stats.forwarded, 1)
})

test('状态接口列出在线节点，节点断开后移除路由', async (t) => {
  const overlay = await startOverlay(t)
  const client = await overlay.openClient()
  const snapshot = await (await fetch(`${overlay.server.url}/api/overlay`)).json()
  assert.deepEqual(snapshot.nodes.map(({ ip, kind }) => [ip, kind]).sort(), [
    ['10.0.0.2', 'local'], [client.lease.ip, 'websocket'],
  ].sort())
  client.kill()
  await delay(200)
  assert.equal(overlay.server.relay.snapshot().nodes.length, 1)
})

test('中继链路关闭时，节点释放现有 TCP 连接而无需等待 keepalive', { timeout: 5000 }, async (t) => {
  const overlay = await startOverlay(t)
  const client = await overlay.openClient()
  const peer = await overlay.openClient()
  await client.request('register', { name: 'Alice', password: 'fixture-password' })
  assert.equal((await client.request('login', { name: 'Alice', password: 'fixture-password' })).ok, true)
  assert.equal(client.node.connections.size, 1)
  await new Promise((resolve) => {
    client.node.once('offline', resolve)
    client.node.link.close()
  })
  assert.equal(client.node.connections.size, 0)
  assert.ok(client.events.some((event) => event.type === 'disconnected'))
  assert.ok((await peer.request('register', { name: 'Bob', password: 'fixture-password' })).ok)
})
