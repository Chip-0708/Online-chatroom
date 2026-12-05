// Agent 节点：把一台机器的能力接入覆盖网络。
//
//   1. 从服务端下载 Rustack（wasm），经 WebSocket 链路加入覆盖网络，获得 10.0.0.x 地址；
//   2. 经 Rustack TCP 连接聊天服务 10.0.0.2:7000，以所有者账号执行 node:attach，声明工具清单、capabilities 与 meta；
//   3. 定期发送 node:heartbeat 上报轻量系统指标；收到 node:call 时在本机执行工具，以 node:result 回传结果。
//
// 用法：
//   AGENT_PASSWORD=... node agent/node.js --server http://100.117.132.92:8080 --user Alice --name lab-omen --share ~/shared

import { arch, freemem, hostname, loadavg, platform, release, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createChatClient } from '../shared/chat-client.js'
import { joinOverlay, RELAY_PATH } from '../shared/overlay/websocket.js'
import { defaultTools } from './tools.js'

const DEFAULT_HEARTBEAT_MS = 15_000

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
  getMetrics = collectDefaultMetrics,
  log = () => {},
}) {
  module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', server)))
  const relay = new URL(RELAY_PATH, server)
  relay.protocol = relay.protocol === 'https:' ? 'wss:' : 'ws:'
  const { node, lease } = await joinOverlay(module, relay.href, { label: `agent:${name}` })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  let closed = false
  let heartbeatTimer = null
  const done = Promise.withResolvers()

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  const client = createChatClient({
    connect: () => node.connect(lease.server, lease.chatPort),
    requestTimeout: 15_000,
    async onEvent(event) {
      if (event.type === 'disconnected') {
        stopHeartbeat()
        if (!closed) done.resolve('disconnected')
        return
      }
      if (event.type !== 'node:call') return
      const started = performance.now()
      let reply
      try {
        const tool = byName.get(event.tool)
        if (!tool) throw new Error(`未知工具 ${event.tool}`)
        reply = { callId: event.callId, ok: true, result: await tool.run(event.arguments ?? {}) }
      } catch (error) {
        reply = { callId: event.callId, ok: false, error: error.message }
      }
      log(`${event.tool} ${JSON.stringify(event.arguments ?? {})} → ${reply.ok ? 'ok' : reply.error} ${(performance.now() - started).toFixed(0)}ms`)
      await client.request('node:result', reply)
    },
  })

  const effectiveMeta = { ...collectDefaultMeta(), ...(meta ?? {}) }
  const initialMetrics = typeof getMetrics === 'function' ? await Promise.resolve(getMetrics()).catch(() => ({})) : {}

  const response = await client.request('node:attach', {
    name: user,
    password,
    node: {
      name,
      capabilities: Array.isArray(capabilities) ? capabilities : [],
      meta: effectiveMeta,
      metrics: initialMetrics,
      heartbeatIntervalMs: heartbeatMs,
      tools: tools.map(({ name: toolName, description, inputSchema }) => ({ name: toolName, description, inputSchema })),
    },
  })
  if (!response.ok) {
    node.close()
    throw new Error(response.message)
  }

  if (typeof heartbeatMs === 'number' && heartbeatMs > 0) {
    heartbeatTimer = setInterval(async () => {
      if (closed) return
      try {
        const metrics = typeof getMetrics === 'function' ? await Promise.resolve(getMetrics()) : {}
        await client.request('node:heartbeat', { metrics })
      } catch {
        // 心跳失败（如服务端未启用 agentOsFeature 或连接正在断开）忽略，由 disconnect 处理重连。
      }
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  return {
    node,
    lease,
    info: response.result,
    closed: done.promise,
    async sendHeartbeat(extra = {}) {
      const metrics = typeof getMetrics === 'function' ? await Promise.resolve(getMetrics()) : {}
      return client.request('node:heartbeat', { metrics, ...extra })
    },
    async close() {
      closed = true
      stopHeartbeat()
      await client.disconnect()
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
  for (;;) {
    try {
      module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', values.server)))
      const agent = await startAgentNode({ ...values, password, module, tools, log })
      log(`节点 ${values.name} 已接入：覆盖网络地址 ${agent.lease.ip}，所有者 ${values.user}，工具 ${tools.map((tool) => tool.name).join('、')}，共享目录 ${values.share}`)
      process.once('SIGINT', () => void agent.close().then(() => process.exit(0)))
      log(`连接已断开（${await agent.closed}），3 秒后重新接入。`)
      agent.node.close()
    } catch (error) {
      log(`接入失败：${error.message}，3 秒后重试。`)
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
}
