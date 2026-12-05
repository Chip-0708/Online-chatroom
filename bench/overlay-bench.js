// 覆盖网络基准与消融实验：在进程内链路上注入固定 RTT，统计包数、链路字节、纯 ACK、
// 重复数据段、请求时延和异常断线的检测时间。
//
//   node bench/overlay-bench.js [--rtt 2,600,1200] [--profiles 基线,+MSS,...] [--silent] [--json 文件]
//
// 每个配置同时用于服务端节点和客户端节点。场景：三个节点登录；Alice 发 20 条短消息
// （三人都收到）；Alice 发 1 条 6 KB 长消息；关闭 Carol 的链路（不发 FIN），记录 Alice
// 看到 Carol 离线的时间；--silent 时再让 Bob 的链路静默丢弃所有包，记录 Bob 的离线时间。
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.js'
import { createChatClient } from '../shared/chat-client.js'
import { loadRustack } from '../shared/overlay/load-node.js'
import { GATEWAY_IP, OVERLAY_MTU, OverlayNode } from '../shared/overlay/node.js'

/** 逐项加入优化。基线即优化前的行为：MSS 1024、逐段确认、固定 1 s RTO、忽略 ICMP。 */
export const PROFILES = [
  { name: '基线', tcp: { mtu: 1024 + 40, gateway: null, delayedAck: false, adaptiveRto: false } },
  { name: '+MSS', tcp: { mtu: OVERLAY_MTU, gateway: null, delayedAck: false, adaptiveRto: false } },
  { name: '+延迟确认', tcp: { mtu: OVERLAY_MTU, gateway: null, delayedAck: true, adaptiveRto: false } },
  { name: '+自适应RTO', tcp: { mtu: OVERLAY_MTU, gateway: null, delayedAck: true, adaptiveRto: true } },
  { name: '+ICMP', tcp: { mtu: OVERLAY_MTU, gateway: GATEWAY_IP, delayedAck: true, adaptiveRto: true } },
]

const password = 'course-bench-1'
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * q)]

/** 带数据的 TCP 段返回唯一键（源、目的、端口、序号、长度），纯 ACK 与非 TCP 返回 null。 */
function dataKey(packet) {
  if (packet[9] !== 6) return null
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  const ihl = (packet[0] & 0x0f) * 4
  const payload = view.getUint16(2) - ihl - (packet[ihl + 12] >> 4) * 4
  if (payload === 0) return null
  return `${view.getUint32(12)}>${view.getUint32(16)}:${view.getUint16(ihl)}>${view.getUint16(ihl + 2)}#${view.getUint32(ihl + 4)}+${payload}`
}

async function run(profile, rttMs, { silent }) {
  const oneWay = rttMs / 2
  const server = await startServer({ httpPort: 0, host: '127.0.0.1', agentLog: null, tcp: profile.tcp })
  const module = await loadRustack()
  const wire = { packets: 0, bytes: 0, pureAcks: 0, duplicates: 0 }
  const seen = new Set()
  const count = (packet) => {
    wire.packets += 1
    wire.bytes += packet.length
    const key = dataKey(packet)
    if (key === null) wire.pureAcks += 1
    else if (seen.has(key)) wire.duplicates += 1
    else seen.add(key)
  }
  const since = (mark) => Object.fromEntries(Object.entries(wire).map(([key, value]) => [key, value - mark[key]]))

  async function client(name) {
    const node = await OverlayNode.create(module, '0.0.0.0', profile.tcp)
    const link = { silent: false }
    const port = server.relay.attach((packet) => {
      count(packet)
      if (!link.silent) setTimeout(() => node.receive(packet), oneWay)
    }, { kind: 'bench', label: name })
    node.stack.init(port.ip, { mtu: OVERLAY_MTU, gateway: GATEWAY_IP, ...profile.tcp })
    node.ip = port.ip
    node.attach({
      send: (packet) => {
        count(packet)
        if (!link.silent) setTimeout(() => port.receive(packet), oneWay)
      },
      close: port.detach,
    })
    const events = []
    const chat = createChatClient({
      connect: () => node.connect('10.0.0.2', 7000),
      requestTimeout: 60_000,
      onEvent: (event) => events.push({ at: performance.now(), event }),
    })
    await chat.request('register', { name, password })
    await chat.request('login', { name, password })
    return { name, node, port, chat, events, link }
  }

  const [alice, bob, carol] = [await client('Alice'), await client('Bob'), await client('Carol')]
  await sleep(rttMs * 2 + 300)

  let mark = { ...wire }
  const latencies = []
  for (let i = 0; i < 20; i += 1) {
    const start = performance.now()
    await alice.chat.request('send', { to: null, text: `第 ${i} 条消息：周五之前交实验报告` })
    latencies.push(performance.now() - start)
  }
  await sleep(rttMs + 300)
  const small = since(mark)

  const longText = '长'.repeat(2000)
  mark = { ...wire }
  const from = bob.events.length
  const startLong = performance.now()
  await alice.chat.request('send', { to: null, text: longText })
  while (!bob.events.slice(from).some(({ event }) => event.type === 'message' && event.message.text === longText)) await sleep(1)
  const longMs = performance.now() - startLong
  await sleep(rttMs + 300)
  const long = since(mark)

  async function offlineAfter(person, cut) {
    const start = alice.events.length
    const at = performance.now()
    cut()
    while (performance.now() - at < 40_000) {
      const hit = alice.events.slice(start).find(({ event }) => event.type === 'presence' && !event.users.some((user) => user.name === person.name))
      if (hit) return hit.at - at
      await sleep(20)
    }
    return null
  }
  const linkClosedMs = await offlineAfter(carol, () => { carol.port.detach(); carol.node.close() })
  const silentMs = silent ? await offlineAfter(bob, () => { bob.link.silent = true }) : undefined

  for (const person of [alice, bob]) person.node.close()
  await server.close()
  const seconds = (ms) => (ms === null ? '>40' : (ms / 1000).toFixed(1))
  return {
    配置: profile.name,
    RTT_ms: rttMs,
    短消息包数: +(small.packets / 20).toFixed(1),
    短消息字节: Math.round(small.bytes / 20),
    纯ACK占比: `${Math.round((100 * small.pureAcks) / small.packets)}%`,
    短消息重复段: small.duplicates,
    时延p50_ms: Math.round(quantile(latencies, 0.5)),
    长消息包数: long.packets,
    长消息重复段: long.duplicates,
    长消息送达_ms: Math.round(longMs),
    链路关闭检测_s: seconds(linkClosedMs),
    ...(silent ? { 静默断网检测_s: seconds(silentMs) } : {}),
  }
}

if (process.argv[1]?.endsWith('overlay-bench.js')) {
  const { values } = parseArgs({
    options: {
      rtt: { type: 'string', default: '2,600,1200' },
      profiles: { type: 'string' },
      silent: { type: 'boolean', default: false },
      json: { type: 'string' },
    },
  })
  const rtts = values.rtt.split(',').map(Number)
  const names = values.profiles?.split(',')
  const profiles = names ? PROFILES.filter((profile) => names.includes(profile.name)) : PROFILES
  const rows = []
  for (const profile of profiles) {
    for (const rtt of rtts) {
      const row = await run(profile, rtt, { silent: values.silent })
      rows.push(row)
      console.error(`完成 ${profile.name} RTT ${rtt} ms`)
    }
  }
  console.table(rows)
  if (values.json) writeFileSync(values.json, JSON.stringify({ at: new Date().toISOString(), node: process.version, rows }, null, 2))
  process.exit(0)
}
