// Node 端的 net 兼容适配：把覆盖网络连接包装成 Duplex，供聊天服务端（server/index.js）使用。

import { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'

class OverlaySocket extends Duplex {
  constructor(connection) {
    super()
    this.connection = connection
    this.remoteAddress = connection.remote?.ip
    connection.on('data', (bytes) => this.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)))
    connection.on('close', (error) => {
      this.push(null)
      this.destroy(error ?? undefined)
    })
  }

  _read() {}

  _write(chunk, _encoding, callback) {
    this.connection.write(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length))
    callback()
  }

  _final(callback) {
    this.connection.end()
    callback()
  }

  _destroy(error, callback) {
    this.connection.end()
    callback(error)
  }

  setNoDelay() {
    return this
  }

  setKeepAlive() {
    return this
  }
}

/** 在覆盖网络节点上创建与 node:net 接口一致的服务端。 */
export function createOverlayServer(node, onConnection) {
  const server = new EventEmitter()
  const sockets = new Set()
  let port = null
  server.maxConnections = Infinity
  server.listen = ({ port: requested }) => {
    port = requested
    node.listen(port, (connection) => {
      if (sockets.size >= server.maxConnections) {
        connection.end()
        return
      }
      const socket = new OverlaySocket(connection)
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      onConnection(socket)
    })
    queueMicrotask(() => server.emit('listening'))
    return server
  }
  server.address = () => ({ address: node.ip, port, family: 'IPv4' })
  server.close = (callback) => {
    node.unlisten(port)
    queueMicrotask(() => callback?.())
    return server
  }
  return server
}

/** 在覆盖网络节点上发起连接，返回 Duplex。 */
export function createOverlayConnection(node, { host, port }) {
  return new OverlaySocket(node.connect(host, port))
}
