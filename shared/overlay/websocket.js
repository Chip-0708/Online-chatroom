// WebSocket 链路：一条 WebSocket 连接承载一个节点的全部 IPv4 包。
//
// 中继先发一条文本消息 {"type":"lease","ip":...,"server":...}，之后每条二进制消息是一个完整的 IPv4 包。
// 浏览器与 Node（≥ 22，内置 WebSocket 客户端）通用。

import { OverlayNode } from './node.js'

export const RELAY_PATH = '/relay'

/** 连接中继并创建节点，返回 { node, lease }。 */
export function joinOverlay(module, url, { label } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(label ? `${url}?label=${encodeURIComponent(label)}` : url)
    socket.binaryType = 'arraybuffer'
    let node = null
    socket.onmessage = async (event) => {
      if (typeof event.data === 'string') {
        const lease = JSON.parse(event.data)
        if (lease.type !== 'lease' || node) return
        try {
          node = await OverlayNode.create(module, lease.ip)
        } catch (error) {
          socket.close()
          reject(error)
          return
        }
        node.lease = lease
        node.attach({
          send: (packet) => socket.readyState === WebSocket.OPEN && socket.send(packet),
          close: () => socket.close(),
        })
        socket.onclose = () => {
          node.close()
          node.emit('offline')
        }
        resolve({ node, lease })
        return
      }
      node?.receive(new Uint8Array(event.data))
    }
    socket.onerror = () => reject(new Error('无法连接覆盖网络中继'))
    socket.onclose = () => reject(new Error('中继在分配地址前关闭了连接'))
  })
}
