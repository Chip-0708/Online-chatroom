// Agent 节点：把一台机器的能力接入覆盖网络。
//
//   1. 从服务端下载 Rustack（wasm），经 WebSocket 链路加入覆盖网络，获得 10.0.0.x 地址；
//   2. 经 Rustack TCP 连接聊天服务 10.0.0.2:7000，以所有者账号执行 node:attach，声明工具清单、capabilities 与 meta；
//   3. 定期发送 node:heartbeat 上报轻量系统指标；收到 node:call 时在本机执行工具，以 node:result 回传结果。
//
// 用法：
//   AGENT_PASSWORD=... node agent/node.js --server http://100.117.132.92:8080 --user Alice --name lab-omen --share ~/shared

import { arch, freemem, homedir, hostname, loadavg, platform, release, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createChatClient } from '../shared/chat-client.js'
import { joinOverlay, RELAY_PATH } from '../shared/overlay/websocket.js'
import { defaultTools } from './tools.js'

const DEFAULT_HEARTBEAT_MS = 20_000

export function heartbeatPolicy({ initial, heartbeatMs, maxHeartbeatMs, now = Date.now, random = Math.random }) {
  let baseline = initial
  let interval = heartbeatMs
  const jitter = () => interval * (0.8 + random() * 0.4)
  let due = now() + jitter()
  function changed(metrics) {
    const load = m => Array.isArray(m.load) ? m.load[0] : m.load
    return [[load(metrics), load(baseline), 0.25], [metrics.memUsedPct, baseline.memUsedPct, 3],
      [metrics.gpuUtil, baseline.gpuUtil, 5]].some(([a, b, threshold]) =>
      (a == null) !== (b == null) || Math.abs(a - b) >= threshold) || metrics.activeJobs !== baseline.activeJobs
  }
  return {
    changed,
    shouldSend(metrics) { return changed(metrics) || now() >= due },
    nextDelay() { return Math.min(heartbeatMs, Math.max(1, due - now())) },
    sent(metrics, active) {
      baseline = metrics
      interval = active || metrics.activeJobs > 0 ? heartbeatMs : Math.min(maxHeartbeatMs, interval * 2)
      due = now() + jitter()
    },
  }
}

export function reconnectDelay(attempt, random = Math.random) {
  return Math.floor(random() * Math.min(60_000, 2000 * 2 ** Math.min(attempt, 5)))
}

export async function maintainConnection(connect, log) {
  let attempt = 0
  for (;;) {
    let agent
    const shutdown = () => void agent.close().finally(() => process.exit(0))
    try {
      agent = await connect()
      const connected = Date.now()
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
      log(`连接已断开（${await agent.closed}）。`)
      if (Date.now() - connected >= 60_000) attempt = 0
    } catch (error) {
      log(`接入失败：${error.message}`)
    } finally {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      agent?.node.close()
    }
    const delay = reconnectDelay(attempt++)
    log(`${delay} 毫秒后重试。`)
    await new Promise(resolve => setTimeout(resolve, delay))
  }
}

export function collectDefaultMetrics() {
  const total = totalmem()
  const free = freemem()
  const memUsedPct = total > 0 ? Number((((total - free) / total) * 100).toFixed(1)) : 0
  return {
    load: loadavg().map((value) => Number(value.toFixed(2))),
    memUsedPct,
    freeMemGB: Number((free / (1024 ** 3)).toFixed(2)),
    totalMemGB: Number((total / (1024 ** 3)).toFixed(2)),
  }
}

export function collectDefaultMeta() {
  return {
    host: hostname(),
    os: `${platform()} ${release()}`,
    arch: arch(),
  }
}

export async function startAgentNode({
  server,
  module,
  user,
  password,
  name,
  tools,
  capabilities = [],
  meta,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  maxHeartbeatMs = Math.max(120_000, heartbeatMs),
  mode = meta?.mode ?? 'always-on',
  getMetrics = collectDefaultMetrics,
  log = () => {},
}) {
  if (!['always-on', 'on-demand'].includes(mode) || !Number.isFinite(heartbeatMs) || heartbeatMs < 0
    || !Number.isFinite(maxHeartbeatMs) || maxHeartbeatMs < heartbeatMs || maxHeartbeatMs > 300_000) {
    throw new Error('节点模式或心跳周期无效。')
  }
  module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', server)))
  const relay = new URL(RELAY_PATH, server)
  relay.protocol = relay.protocol === 'https:' ? 'wss:' : 'ws:'
  const { node, lease } = await joinOverlay(module, relay.href, { label: `agent:${name}` })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  let closed = false
  let heartbeatTimer = null
  const done = Promise.withResolvers()

  let policy
  let ticking = null
  let forced = false
  let activeJobs = 0
  const sample = async () => {
    const metrics = typeof getMetrics === 'function' ? await getMetrics() : {}
    return { ...metrics, activeJobs: Math.max(activeJobs, metrics.activeJobs ?? 0) }
  }
  function stopHeartbeat() {
    clearTimeout(heartbeatTimer)
    heartbeatTimer = null
  }
  function tick(force = false) {
    if (closed || !policy || !heartbeatMs) return
    forced ||= force
    if (ticking) return
    stopHeartbeat()
    ticking = (async () => {
      let failed = false
      try {
        const metrics = await sample()
        if (closed) return
        const active = forced || policy.changed(metrics)
        forced = false
        if (active || policy.shouldSend(metrics)) {
          const reply = await client.request('node:heartbeat', { metrics })
          if (reply.ok) policy.sent(metrics, active)
          else failed = true
        }
      } catch { failed = true }
      finally {
        ticking = null
        if (!closed) {
          heartbeatTimer = setTimeout(tick, forced && !failed ? 0 : failed ? heartbeatMs : policy.nextDelay())
          heartbeatTimer.unref?.()
        }
      }
    })()
  }

  const client = createChatClient({
    connect: () => node.connect(lease.server, lease.chatPort),
    requestTimeout: 15_000,
    async onEvent(event) {
      if (event.type === 'disconnected') {
        stopHeartbeat()
        closed = true
        done.resolve('disconnected')
        return
      }
      if (event.type !== 'node:call') return
      if (closed) return
      activeJobs++
      tick(true)
      const started = performance.now()
      let reply
      try {
        const tool = byName.get(event.tool)
        if (!tool) throw new Error(`未知工具 ${event.tool}`)
        reply = { callId: event.callId, ok: true, result: await tool.run(event.arguments ?? {}) }
      } catch (error) {
        reply = { callId: event.callId, ok: false, error: error.message }
      }
      activeJobs--
      if (closed) return
      log(`${event.tool} → ${reply.ok ? 'ok' : reply.error} ${(performance.now() - started).toFixed(0)}ms`)
      await client.request('node:result', reply)
    },
  })

  const effectiveMeta = { ...collectDefaultMeta(), ...(meta ?? {}), protocol: 'mcp+acp/1.0', mode }
  const initialMetrics = await sample().catch(() => ({}))

  const response = await client.request('node:attach', {
    name: user,
    password,
    node: {
      name,
      capabilities: Array.isArray(capabilities) ? capabilities : [],
      meta: effectiveMeta,
      metrics: initialMetrics,
      heartbeatIntervalMs: heartbeatMs, maxHeartbeatMs, mode,
      tools: tools.map(({ name: toolName, description, inputSchema, annotations }) => ({ name: toolName, description, inputSchema, annotations })),
    },
  })
  if (!response.ok) {
    node.close()
    throw new Error(response.message)
  }

  policy = heartbeatPolicy({ initial: initialMetrics, heartbeatMs, maxHeartbeatMs })
  if (heartbeatMs && !closed) {
    heartbeatTimer = setTimeout(tick, policy.nextDelay())
    heartbeatTimer.unref?.()
  }

  return {
    node,
    lease,
    info: response.result,
    closed: done.promise,
    async sendHeartbeat(extra = {}) {
      const payload = { metrics: await sample(), ...extra }
      const reply = await client.request('node:heartbeat', payload)
      if (reply.ok) policy.sent(payload.metrics, true)
      return reply
    },
    async close() {
      closed = true
      stopHeartbeat()
      if (mode === 'on-demand' && client.connection) await client.request('node:detach', { keepDormant: true })
      await client.disconnect()
      done.resolve('closed')
      node.close()
    },
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      server: { type: 'string', default: process.env.AGENT_SERVER ?? 'http://127.0.0.1:8080' },
      user: { type: 'string', default: process.env.AGENT_USER },
      name: { type: 'string', default: process.env.AGENT_NAME },
      mode: { type: 'string', default: process.env.AGENT_MODE ?? 'always-on' },
      share: { type: 'string', default: process.env.AGENT_SHARE ?? resolve(homedir(), 'agent-share') },
    },
  })
  const password = process.env.AGENT_PASSWORD
  if (!values.user || !values.name || !password) {
    console.error('用法：AGENT_PASSWORD=<密码> node agent/node.js --server <http://主机:8080> --user <账号> --name <节点名> [--share <共享目录>]')
    process.exitCode = 1
    return
  }
  const tools = await defaultTools(values.share)
  const log = (line) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`)
  let module
  await maintainConnection(async () => {
    module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', values.server)))
    const agent = await startAgentNode({ ...values, password, module, tools, log })
    log(`节点 ${values.name} 已接入，覆盖网络地址 ${agent.lease.ip}。`)
    return agent
  }, log)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
}
