import { createConnection as createLoopbackConnection, createServer as createLoopbackServer } from 'node:net'
import { createRustackConnection } from './net/rustack/client.js'
import { createRustackServer } from './net/rustack/server.js'

// 普通权限的本机验收可以显式选择回环。课程传输默认走 Rustack。
export function createConnection(options) {
  if (process.env.CHAT_TRANSPORT === 'loopback') {
    const port = Number(options?.port ?? process.env.CHAT_PORT ?? 7000)
    return createLoopbackConnection({ host: '127.0.0.1', port })
  }
  return createRustackConnection(options)
}

export function createServer(onConnection) {
  return process.env.CHAT_TRANSPORT === 'loopback'
    ? createLoopbackServer(onConnection)
    : createRustackServer(onConnection)
}
