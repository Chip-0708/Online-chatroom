// 聊天客户端：在一条覆盖网络 TCP 连接上收发帧。浏览器、测试和 Agent 节点共用。
//
// connect() 返回 OverlayConnection（write / end / on('data'|'close')）。
// 第一次请求时建立连接；连接关闭后，下一次请求会重新建立连接。

import { createFrameDecoder, encodeFrame } from './frames.js'

function requestId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function createChatClient({ connect, requestTimeout = 8000, onEvent = () => {} }) {
  let active = null

  function open() {
    const connection = connect()
    const decoder = createFrameDecoder()
    const state = { connection, pending: new Map() }
    active = state

    connection.on('data', (chunk) => {
      try {
        for (const message of decoder.push(chunk)) {
          if (message.type === 'response') state.pending.get(message.requestId)?.(message)
          else if (active === state) onEvent(message)
        }
      } catch {
        connection.end()
      }
    })
    connection.on('close', () => {
      if (active === state) {
        active = null
        onEvent({ type: 'disconnected' })
      }
      for (const resolve of state.pending.values()) {
        resolve({ ok: false, message: '连接已断开，请检查服务器是否已启动。' })
      }
    })
    return state
  }

  return {
    request(type, payload) {
      if ((type === 'send' || type.startsWith('ai:')) && (!active || active.connection.closed)) {
        return Promise.resolve({ ok: false, message: '连接已断开，请重新登录。' })
      }
      const id = requestId()
      let frame
      try {
        frame = encodeFrame({ type, requestId: id, payload })
      } catch {
        return Promise.resolve({ ok: false, message: '请求内容超出长度限制。' })
      }

      const state = active && !active.connection.closed ? active : open()
      return new Promise((resolve) => {
        const timeout = setTimeout(() => {
          finish({ ok: false, message: '服务器响应超时，请重新连接。' })
          state.connection.end()
        }, requestTimeout)
        function finish(response) {
          clearTimeout(timeout)
          state.pending.delete(id)
          resolve(response)
        }
        state.pending.set(id, finish)
        state.connection.write(frame)
      })
    },

    /** 正常断开：发送缓冲排空后发 FIN。等待对端确认关闭，最多 waitMs。 */
    disconnect(waitMs = 3000) {
      const state = active
      active = null
      if (!state || state.connection.closed) return Promise.resolve()
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, waitMs)
        state.connection.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
        state.connection.end()
      })
    },

    get connection() {
      return active?.connection ?? null
    },
  }
}
