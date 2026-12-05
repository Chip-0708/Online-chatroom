// 浏览器端的聊天接口（替代原 Electron preload 注入的 window.chat）。
//
// 页面加载后浏览器即加入覆盖网络：Rustack（wasm）作为本机协议栈，IPv4 包经 WebSocket
// 发往中继；聊天连接是从本节点到 10.0.0.2:7000 的 Rustack TCP 连接。

import wasmUrl from '../rustack/target/wasm32-unknown-unknown/release/rustack.wasm?url'
import { createChatClient } from '../shared/chat-client.js'
import { joinOverlay, RELAY_PATH } from '../shared/overlay/websocket.js'

async function compileRustack() {
  try {
    return await WebAssembly.compileStreaming(fetch(wasmUrl))
  } catch {
    const response = await fetch(wasmUrl)
    return WebAssembly.compile(await response.arrayBuffer())
  }
}

function deviceLabel() {
  const agent = navigator.userAgent
  if (/iPhone|Android.+Mobile/.test(agent)) return '手机'
  if (/iPad|Android/.test(agent)) return '平板'
  return '电脑'
}

export function createWebChat() {
  const listeners = new Set()
  const emit = (event) => {
    for (const listener of listeners) listener(event)
  }
  let module
  let joining = null
  let client = null
  let status = { state: 'idle' }

  function setStatus(next) {
    status = next
    emit({ type: 'overlay', ...status })
  }

  function join() {
    joining ??= (async () => {
      setStatus({ state: 'joining' })
      module ??= await compileRustack()
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
      const { node, lease } = await joinOverlay(module, `${scheme}://${location.host}${RELAY_PATH}`, { label: deviceLabel() })
      client = createChatClient({
        connect: () => node.connect(lease.server, lease.chatPort),
        requestTimeout: 10_000,
        onEvent: emit,
      })
      node.on('offline', () => {
        joining = null
        client = null
        setStatus({ state: 'offline' })
        emit({ type: 'disconnected' })
      })
      setStatus({ state: 'online', ip: lease.ip, server: lease.server, port: lease.chatPort, network: lease.network })
      return node
    })().catch((error) => {
      joining = null
      setStatus({ state: 'error', message: error.message })
      throw error
    })
    return joining
  }

  async function request(type, payload) {
    try {
      await join()
    } catch (error) {
      return { ok: false, message: `${error.message}，请刷新页面重试。` }
    }
    return client.request(type, payload)
  }

  // 关闭或切走页面时主动发 FIN，服务端立即清理在线状态；异常断开则由 TCP keepalive 检测。
  addEventListener('pagehide', () => void client?.disconnect(0))

  return {
    join,
    status: () => status,
    register: (credentials) => request('register', credentials),
    login: (credentials) => request('login', credentials),
    send: (message) => request('send', message),
    aiCatalog: () => request('ai:catalog'),
    startAi: (round) => request('ai:start', round),
    stopAi: (runId) => request('ai:stop', { runId }),
    setAiConsent: (granted) => request('ai:consent', { granted }),
    /** 通用请求：client/features/ 中的功能用它调用 server/features/ 注册的请求类型。 */
    request,
    async logout() {
      await client?.disconnect()
      return { ok: true }
    },
    onEvent(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  }
}
