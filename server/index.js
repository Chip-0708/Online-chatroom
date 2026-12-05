import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { createFrameDecoder, encodeFrame } from '../shared/frames.js'
import { loadRustack } from '../shared/overlay/load-node.js'
import { createOverlayServer } from '../shared/overlay/net.js'
import { OverlayNode } from '../shared/overlay/node.js'
import { attachLocal, Relay, SERVER_IP } from '../shared/overlay/relay.js'
import { ChatError, createChat } from './chat.js'
import { openAccounts } from './accounts.js'
import { createWebServer } from './web.js'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// 聊天服务本身与传输无关：createServer 由调用方提供（覆盖网络节点上的 Rustack TCP）。
export function createChatServer(databasePath, { models, agentLog, createServer, relay = null }) {
  const accounts = openAccounts(databasePath)
  const chat = createChat(accounts, models, { agentLog, relay })
  const connections = new Map()
  const server = createServer((socket) => {
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 15_000)
    const session = {
      user: null,
      address: socket.remoteAddress ?? null,
      isOpen: () => !socket.destroyed,
      send(message) {
        if (socket.destroyed) return
        if (socket.writableLength > 256 * 1024) {
          socket.destroy()
          return
        }
        socket.write(encodeFrame(message))
      },
    }
    socket.once('close', () => chat.disconnect(session))
    const task = serveConnection(socket, session)
    connections.set(socket, task)
    void task.then(() => connections.delete(socket))
  })
  server.maxConnections = 128
  let stopping

  async function serveConnection(socket, session) {
    const decoder = createFrameDecoder()
    try {
      for await (const chunk of socket) {
        for (const request of decoder.push(chunk)) {
          if (socket.destroyed) return
          const id = request?.requestId
          if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
            socket.destroy()
            return
          }

          try {
            const result = await chat.handle(session, request)
            session.send({ type: 'response', requestId: id, ok: true, result })
          } catch (error) {
            if (!(error instanceof ChatError)) console.error('聊天室请求失败', error)
            session.send({
              type: 'response',
              requestId: id,
              ok: false,
              code: error instanceof ChatError ? error.code : 'INTERNAL_ERROR',
              message: error instanceof ChatError ? error.message : '服务端暂时无法处理此请求。',
            })
          }
        }
      }
    } catch {
      // 损坏的帧或连接错误只影响这条连接。
      socket.destroy()
    }
  }

  return {
    async listen(port, host) {
      const listening = once(server, 'listening')
      server.listen({ port, host })
      await listening
      return server.address()
    },

    close() {
      stopping ??= (async () => {
        const closed = new Promise((resolve) => server.close(() => resolve()))
        for (const socket of connections.keys()) socket.destroy()
        await closed
        await Promise.all(connections.values())
        accounts.close()
      })()
      return stopping
    },
  }
}

/**
 * 启动完整服务端：覆盖网络中继、服务端节点（10.0.0.2）上的聊天服务、HTTP/WebSocket 入口。
 *
 *   浏览器 ──HTTP──▶ 静态页面
 *   浏览器 ──WS /relay──▶ Relay ──▶ 服务端节点 Rustack TCP :chatPort ──▶ createChat
 *
 * tcp 为服务端节点的 TCP 配置（见 OverlayNode.create），仅基准测试的消融实验需要。
 */
export async function startServer({
  databasePath = ':memory:', models, agentLog, chatPort = 7000, httpPort = 8080, host = '0.0.0.0',
  root = join(projectRoot, 'dist'), tcp,
} = {}) {
  const module = await loadRustack()
  const relay = await Relay.create(module)
  const node = await OverlayNode.create(module, SERVER_IP, tcp)
  attachLocal(relay, node, { ip: SERVER_IP, label: 'chat-server' })
  const chat = createChatServer(databasePath, {
    models, agentLog, relay, createServer: (handler) => createOverlayServer(node, handler),
  })
  const web = createWebServer({ root, relay, chatPort })
  try {
    await chat.listen(chatPort)
    const address = await web.listen(httpPort, host)
    return {
      relay,
      node,
      address,
      url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`,
      async close() {
        await web.close()
        await chat.close()
        node.close()
      },
    }
  } catch (error) {
    await web.close().catch(() => {})
    await chat.close()
    node.close()
    throw error
  }
}

function portFrom(name, fallback) {
  const port = Number(process.env[name] ?? fallback)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} 须为 1–65535 的整数。`)
  return port
}

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env')
  const databasePath = resolve(process.env.CHAT_DB ?? 'data/accounts.sqlite')
  mkdirSync(dirname(databasePath), { recursive: true })
  // 若叶睦的每次工具调用都追加到这个 JSONL 文件，便于验收时展示真实调用记录。
  const agentLog = resolve(process.env.AGENT_LOG ?? join(dirname(databasePath), 'agent-tool-calls.jsonl'))
  const server = await startServer({
    databasePath,
    agentLog,
    chatPort: portFrom('CHAT_PORT', 7000),
    httpPort: portFrom('HTTP_PORT', 8080),
    host: process.env.HTTP_HOST ?? '0.0.0.0',
  })
  console.log(`覆盖网络 ${server.relay.snapshot().network}，聊天服务 ${SERVER_IP}:${portFrom('CHAT_PORT', 7000)}（Rustack TCP）`)
  console.log(`网页入口 http://${server.address.address}:${server.address.port}`)
  console.log(`工具调用记录写入 ${agentLog}`)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => void server.close().then(() => process.exit(0)))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
