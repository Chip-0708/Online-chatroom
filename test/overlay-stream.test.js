import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Emitter } from '../shared/overlay/emitter.js'
import { createOverlayStream } from '../server/overlay-stream.js'
import { classifyNode, classifyPacket } from '../client/features/overlay/topology.js'
import { login, password, startOverlay } from './overlay-fixture.js'

/** 轻量 SSE 客户端解析器，返回 { events, waitFor, close }。 */
async function openSse(url) {
  const controller = new AbortController()
  const response = await fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)

  const events = []
  const bus = new EventEmitter()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()

  const pump = (async () => {
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          let eventName = 'message'
          const dataLines = []
          for (const line of block.split('\n')) {
            if (!line || line.startsWith(':')) continue
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
          }
          if (dataLines.length) {
            const parsed = { event: eventName, data: JSON.parse(dataLines.join('\n')) }
            events.push(parsed)
            bus.emit('sse', parsed)
          }
        }
      }
    } catch {
      // aborted or closed
    }
  })()

  return {
    events,
    async waitFor(predicate, from = 0, timeout = 5000) {
      const existing = events.slice(from).find(predicate)
      if (existing) return existing
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          bus.off('sse', onEvent)
          reject(new Error('等待 SSE 事件超时'))
        }, timeout)
        function onEvent(ev) {
          if (predicate(ev)) {
            clearTimeout(timer)
            bus.off('sse', onEvent)
            resolve(ev)
          }
        }
        bus.on('sse', onEvent)
      })
    },
    async close() {
      controller.abort()
      await pump
    },
  }
}

test('GET /api/overlay/stream 推送初始 snapshot、节点变化、packets 批次以及断线 ICMP', async (t) => {
  const overlay = await startOverlay(t)
  const sse = await openSse(`${overlay.server.url}/api/overlay/stream`)
  t.after(() => sse.close())

  // 1. 初始 snapshot 包含服务端节点
  const first = await sse.waitFor((e) => e.event === 'snapshot')
  assert.equal(first.data.network, '10.0.0.0/24')
  assert.ok(first.data.nodes.some((n) => n.ip === '10.0.0.2' && n.kind === 'local'))

  // 2. 新节点加入与发消息 → 收到新 snapshot 和 packets（含 SYN 与数据段）
  const afterInitial = sse.events.length
  const client = await overlay.openClient()
  const joinSnap = await sse.waitFor(
    (e) => e.event === 'snapshot' && e.data.nodes.some((n) => n.ip === client.lease.ip),
    afterInitial,
  )
  assert.ok(joinSnap.data.nodes.length >= 2)

  assert.equal((await client.request('register', { name: 'TopoAlice', password })).ok, true)
  await login(client, 'TopoAlice')
  await client.request('send', { to: null, text: 'hello topology' })

  const pktBatch = await sse.waitFor(
    (e) => e.event === 'packets' && e.data.items.some((p) => p.kind === 'forward' && (p.payload ?? 0) > 0),
    afterInitial,
  )
  assert.equal(pktBatch.data.total, pktBatch.data.items.length + pktBatch.data.dropped)
  assert.ok(pktBatch.data.stats.forwarded > 0)

  // 3. 客户端异常断开 → 中继撤销租约并发送 ICMP，SSE 同时推送 icmp 包与更新后的 snapshot
  const beforeKill = sse.events.length
  client.kill()
  const icmpBatch = await sse.waitFor(
    (e) => e.event === 'packets' && e.data.items.some((p) => p.kind === 'icmp' && p.dst === '10.0.0.2'),
    beforeKill,
  )
  assert.ok(icmpBatch.data.stats.icmp >= 1)

  const leaveSnap = await sse.waitFor(
    (e) => e.event === 'snapshot' && !e.data.nodes.some((n) => n.ip === client.lease.ip),
    beforeKill,
  )
  assert.equal(leaveSnap.data.nodes.length, 1)
})

test('overlay-stream 每批最多 200 个包，超出只计数，且全部客户端断开后解除中继监听', async (t) => {
  class FakeRelay extends Emitter {
    constructor() {
      super()
      this.stats = { forwarded: 0, icmp: 0, dropped: { malformed: 0, checksum: 0, spoofed: 0, ttl: 0, unreachable: 0 } }
    }
    snapshot() {
      return { network: '10.0.0.0/24', nodes: [{ ip: '10.0.0.2', kind: 'local', label: 'chat-server' }], stats: structuredClone(this.stats) }
    }
  }

  const relay = new FakeRelay()
  const stream = createOverlayStream(relay, { batchMs: 60, maxBatch: 200, keepaliveMs: 0 })
  const server = createServer((req, res) => stream.handle(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(async () => {
    stream.close()
    await new Promise((resolve) => server.close(resolve))
  })

  assert.equal(relay.has('packet'), false)
  assert.equal(relay.has('change'), false)

  const sse = await openSse(`http://127.0.0.1:${port}/api/overlay/stream`)
  await sse.waitFor((e) => e.event === 'snapshot')
  assert.equal(stream.clientCount, 1)
  assert.equal(relay.has('packet'), true)
  assert.equal(relay.has('change'), true)

  // 一次性灌入 350 个包，验证限流 200 + dropped 150
  for (let i = 0; i < 350; i += 1) {
    relay.stats.forwarded += 1
    relay.emit('packet', { at: Date.now(), kind: 'forward', src: '10.0.0.3', dst: '10.0.0.2', protocol: 'tcp', flags: 'PA', payload: 32, length: 72 })
  }

  const batch = await sse.waitFor((e) => e.event === 'packets')
  assert.equal(batch.data.items.length, 200)
  assert.equal(batch.data.dropped, 150)
  assert.equal(batch.data.total, 350)
  assert.equal(batch.data.stats.forwarded, 350)

  // 关闭连接后，中继监听应被清理
  await sse.close()
  for (let i = 0; i < 30 && stream.clientCount > 0; i += 1) await delay(20)
  assert.equal(stream.clientCount, 0)
  assert.equal(relay.has('packet'), false)
  assert.equal(relay.has('change'), false)
})

test('拓扑辅助函数正确区分节点角色与包颜色分类', () => {
  assert.equal(classifyNode({ ip: '10.0.0.2', kind: 'local', label: 'chat-server' }), 'server')
  assert.equal(classifyNode({ ip: '10.0.0.5', kind: 'websocket', label: 'agent:ops-bt' }), 'agent')
  assert.equal(classifyNode({ ip: '10.0.0.3', kind: 'websocket', label: '电脑' }), 'browser')

  assert.equal(classifyPacket({ kind: 'forward', flags: 'S', payload: 0 }).category, 'syn')
  assert.equal(classifyPacket({ kind: 'forward', flags: 'SA', payload: 0 }).category, 'syn')
  assert.equal(classifyPacket({ kind: 'forward', flags: 'PA', payload: 42 }).category, 'data')
  assert.equal(classifyPacket({ kind: 'forward', flags: 'A', payload: 0 }).category, 'ack')
  assert.equal(classifyPacket({ kind: 'forward', flags: 'FA', payload: 0 }).category, 'fin')
  assert.equal(classifyPacket({ kind: 'forward', flags: 'R', payload: 0 }).category, 'rst')
  assert.equal(classifyPacket({ kind: 'icmp', protocol: 'icmp' }).category, 'icmp')
  assert.equal(classifyPacket({ kind: 'drop', reason: 'spoofed' }).category, 'drop')
})
