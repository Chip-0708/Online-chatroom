// 测试夹具：启动完整服务端（中继 + 服务端节点 + HTTP/WS），客户端以独立覆盖网络节点接入。
// 所有聊天连接都是真实的 Rustack TCP（wasm），经 WebSocket 链路与中继转发，不需要管理员/root。
import { EventEmitter, on } from 'node:events'
import { startServer } from '../server/index.js'
import { createChatClient } from '../shared/chat-client.js'
import { loadRustack } from '../shared/overlay/load-node.js'
import { joinOverlay, RELAY_PATH } from '../shared/overlay/websocket.js'

export const password = 'course-test-1'

export async function startOverlay(t, options = {}) {
  const server = await startServer({ httpPort: 0, host: '127.0.0.1', ...options })
  const module = await loadRustack()
  const relayUrl = `${server.url.replace('http', 'ws')}${RELAY_PATH}`
  const nodes = new Set()
  t.after(async () => {
    for (const node of nodes) node.close()
    await server.close()
  })

  async function join() {
    const joined = await joinOverlay(module, relayUrl)
    nodes.add(joined.node)
    return joined
  }

  async function openClient() {
    const { node, lease } = await join()
    const events = []
    const notifications = new EventEmitter()
    const client = createChatClient({
      connect: () => node.connect(lease.server, lease.chatPort),
      requestTimeout: 30_000,
      onEvent(event) {
        events.push(event)
        notifications.emit('event', event)
      },
    })
    return {
      node,
      lease,
      events,
      request: client.request,
      disconnect: client.disconnect,
      /** 异常断线：直接关闭链路，不发 FIN。 */
      kill: () => node.close(),
      async waitFor(matches, from = 0, timeout = 8000) {
        const previous = events.slice(from).find(matches)
        if (previous) return previous
        for await (const [event] of on(notifications, 'event', { signal: AbortSignal.timeout(timeout) })) {
          if (matches(event)) return event
        }
      },
    }
  }

  return { server, module, relayUrl, join, openClient }
}

export async function login(client, name) {
  const response = await client.request('login', { name, password })
  if (!response.ok) throw new Error(response.message)
  return response.result
}
