import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from '../shared/net.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { createFrameDecoder, encodeFrame } from '../shared/frames.js'
import { ChatError, createChat } from './chat.js'
import { openAccounts } from './accounts.js'

export function createChatServer(databasePath, { models } = {}) {
  const accounts = openAccounts(databasePath)
  const chat = createChat(accounts, models)
  const connections = new Map()
  const server = createServer((socket) => {
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 15_000)
    const session = {
      user: null,
      isOpen: () => !socket.destroyed,
      send(message) {
        if (socket.destroyed) return false
        if (socket.writableLength > 256 * 1024) {
          socket.destroy()
          return false
        }
        socket.write(encodeFrame(message))
        return true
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
    async listen(port, host = '127.0.0.1') {
      const listening = once(server, 'listening')
      server.listen({ port, host: process.env.CHAT_TRANSPORT === 'loopback' ? '127.0.0.1' : host })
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

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env')
  const databasePath = resolve(process.env.CHAT_DB ?? 'data/accounts.sqlite')
  const port = Number(process.env.CHAT_PORT ?? 7000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('CHAT_PORT 须为 1–65535 的整数。')
  }
  mkdirSync(dirname(databasePath), { recursive: true })
  const server = createChatServer(databasePath)
  try {
    const address = await server.listen(port)
    const transport = process.env.CHAT_TRANSPORT === 'loopback' ? '本机回环' : 'Rustack'
    console.log(`聊天室监听 ${address.address}:${address.port}（${transport}）`)
  } catch (error) {
    await server.close()
    throw error
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => void server.close())
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
