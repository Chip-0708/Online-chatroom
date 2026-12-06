// 覆盖网络节点运行时：Rustack（wasm）+ 一条链路。浏览器与 Node 通用。
//
//   链路收到包 → stack.input → pump()：accept、读数据、刷写缓冲、检测关闭、发出待发包
//   每 100 ms  → stack.tick  → pump()：重传、keepalive、CLOSED 回收
//
// 链路接口：{ send(packet: Uint8Array), close() }；节点通过 receive(packet) 接收。

import { Emitter } from './emitter.js'
import { CLOSED, ESTABLISHED, Rustack } from './rustack.js'

/** 覆盖网络链路：一条 WebSocket 消息承载一个完整 IPv4 包，MTU 取 IPv4 上限。 */
export const OVERLAY_MTU = 65535
/** 网关地址：中继以它为源地址发送 ICMP；租约从 10.0.0.3 起分配，节点无法使用。 */
export const GATEWAY_IP = '10.0.0.1'

const TICK_MS = 100
const now = () => globalThis.performance.now()

export class OverlayConnection extends Emitter {
  constructor(node, handle, { established = false, remote }) {
    super()
    this.node = node
    this.handle = handle
    this.remote = remote
    this.established = established
    this.closed = false
    this.pending = []
  }

  get bufferedAmount() {
    return this.pending.reduce((total, chunk) => total + chunk.length, 0)
  }

  write(bytes) {
    if (this.closed || this.ending) return false
    this.pending.push(bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(bytes))
    this.node.pump()
    return true
  }

  /** 发送缓冲排空后发 FIN。 */
  end() {
    if (this.closed || this.ending) return
    this.ending = true
    this.node.pump()
  }
}

export class OverlayNode extends Emitter {
  /** 用编译好的 Rustack Module 创建节点。link 需要在创建后通过 attach 绑定。 */
  /** tcp：{ mtu, gateway, delayedAck, adaptiveRto }，默认为覆盖网络的完整配置。 */
  static async create(module, ip, tcp = {}) {
    const stack = await Rustack.instantiate(module)
    stack.clock(now())
    stack.init(ip, { mtu: OVERLAY_MTU, gateway: GATEWAY_IP, ...tcp })
    return new OverlayNode(stack, ip)
  }

  constructor(stack, ip) {
    super()
    this.stack = stack
    this.ip = ip
    this.link = null
    this.connections = new Map()
    this.listeners = new Map()
    this.stats = { sent: 0, received: 0 }
    this.timer = setInterval(() => this.#tick(), TICK_MS)
    this.timer.unref?.()
  }

  attach(link) {
    this.link = link
    this.pump()
  }

  receive(packet) {
    this.stats.received += 1
    this.stack.clock(now())
    this.stack.input(packet)
    this.pump()
  }

  listen(port, onConnection) {
    this.stack.listen(port)
    this.listeners.set(port, onConnection)
  }

  unlisten(port) {
    this.listeners.delete(port)
  }

  connect(ip, port) {
    this.stack.clock(now())
    const handle = this.stack.connect(ip, port)
    if (handle <= 0) throw new Error(`Rustack 无法发起连接（错误码 ${handle}）`)
    const connection = new OverlayConnection(this, handle, { remote: { ip, port } })
    this.connections.set(handle, connection)
    this.pump()
    return connection
  }

  close() {
    clearInterval(this.timer)
    const link = this.link
    this.link = null
    for (const connection of this.connections.values()) this.#finish(connection, new Error('节点已关闭'))
    link?.close()
  }

  #tick() {
    this.stack.clock(now())
    this.stack.tick()
    this.pump()
  }

  #finish(connection, error) {
    if (connection.closed) return
    connection.closed = true
    this.connections.delete(connection.handle)
    this.stack.release(connection.handle)
    connection.emit('close', error ?? null)
  }

  // 同步驱动一轮：应用侧的状态变化都落到 stack 上，再把产生的包发出去。
  pump() {
    if (this.pumping) {
      this.again = true
      return
    }
    this.pumping = true
    try {
      do {
        this.again = false
        this.stack.clock(now())
        for (const [port, onConnection] of this.listeners) {
          for (let handle; (handle = this.stack.accept(port)) > 0;) {
            const connection = new OverlayConnection(this, handle, { established: true, remote: this.stack.peer(handle) })
            this.connections.set(handle, connection)
            onConnection(connection)
          }
        }
        for (const connection of [...this.connections.values()]) this.#service(connection)
        for (let packet; this.link && (packet = this.stack.nextPacket());) {
          this.stats.sent += 1
          this.link.send(packet)
        }
      } while (this.again)
    } finally {
      this.pumping = false
    }
  }

  #service(connection) {
    const { handle } = connection
    let state = this.stack.state(handle)
    if (!connection.established && state === ESTABLISHED) {
      connection.established = true
      connection.emit('connect')
    }
    if (connection.established) {
      while (connection.pending.length) {
        const result = this.stack.send(handle, connection.pending[0])
        if (result === -4) break // 发送缓冲已满（1 MiB），等对端确认后重试。
        if (result < 0) break
        connection.pending.shift()
      }
      if (connection.ending && !connection.pending.length && !connection.finRequested) {
        connection.finRequested = true
        this.stack.close(handle)
      }
    }
    for (let bytes; (bytes = this.stack.recv(handle)) instanceof Uint8Array;) connection.emit('data', bytes)
    state = this.stack.state(handle)
    if (state === CLOSED) {
      this.#finish(connection, connection.established ? null : new Error('连接失败：对端没有响应'))
    }
  }
}
