import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { createFrameDecoder, encodeFrame } from '../shared/frames.js'

export function createChatClient({ host, port, onEvent = () => {} }) {
  let active = null

  function connect() {
    const socket = createConnection({ host, port })
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 15_000)
    const decoder = createFrameDecoder()
    const connection = { socket, pending: new Map() }
    active = connection

    socket.on('data', (chunk) => {
      try {
        for (const message of decoder.push(chunk)) {
          if (message.type === 'response') {
            connection.pending.get(message.requestId)?.(message)
          } else if (active === connection) {
            onEvent(message)
          }
        }
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      if (active === connection) {
        active = null
        onEvent({ type: 'disconnected' })
      }
      for (const resolve of connection.pending.values()) {
        resolve({ ok: false, message: '连接已断开，请检查服务器是否已启动。' })
      }
    })
    return connection
  }

  return {
    request(type, payload) {
      if ((type === 'send' || type.startsWith('ai:')) && (!active || active.socket.destroyed)) {
        return Promise.resolve({ ok: false, message: '连接已断开，请重新登录。' })
      }
      const requestId = randomUUID()
      let frame
      try {
        frame = encodeFrame({ type, requestId, payload })
      } catch {
        return Promise.resolve({ ok: false, message: '请求内容超出长度限制。' })
      }

      const connection = active && !active.socket.destroyed ? active : connect()
      return new Promise((resolve) => {
        const timeout = setTimeout(() => {
          finish({ ok: false, message: '服务器响应超时，请重新连接。' })
          connection.socket.destroy()
        }, 8000)
        function finish(response) {
          clearTimeout(timeout)
          connection.pending.delete(requestId)
          resolve(response)
        }
        connection.pending.set(requestId, finish)
        connection.socket.write(frame)
      })
    },

    disconnect() {
      const connection = active
      active = null
      connection?.socket.destroy()
    },
  }
}
