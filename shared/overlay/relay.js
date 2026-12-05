// 覆盖网络中继：给链路分配地址租约，按目的地址转发 IPv4 包。
//
//   accept(p, ℓ) ⇔ valid(p) ∧ p.src = lease(ℓ) ∧ p.ttl > 1     （检查在 Rust：network/forward.rs）
//   forward(p)   = route[p.dst]；route[p.dst] 不存在时向 p.src 回送 ICMP 主机不可达
//   release(ℓ)   ⇒ 对最近发往 lease(ℓ) 的每条流 f，向 f.src 发送 ICMP 主机不可达（引用 f 的最后一个包）
//
// 中继不解析 TCP，也不保存连接状态；TCP 只在两端的 Rustack 中建立和终结。为生成 ICMP，
// 每个租约保留最近发往它的若干条流的引用（IPv4 首部 + 8 字节，RFC 792 格式）。

import { Emitter } from './emitter.js'
import { GATEWAY_IP } from './node.js'
import { intToIp, ipToInt, Rustack } from './rustack.js'

export const OVERLAY_NETWORK = '10.0.0.0/24'
export const SERVER_IP = '10.0.0.2'
const FIRST_LEASE = 3
const LAST_LEASE = 254
/** 每个租约保留的流引用数上限。 */
const MAX_FLOWS = 64
/** 同一源节点、同一目的地址的 ICMP 最小间隔（RFC 1812 §4.3.2.8 要求限速）。 */
const ICMP_INTERVAL_MS = 1000

export class Relay extends Emitter {
  static async create(module) {
    return new Relay(await Rustack.instantiate(module))
  }

  constructor(forwarder) {
    super()
    this.forwarder = forwarder
    this.routes = new Map()
    this.nextLease = FIRST_LEASE
    this.stats = { forwarded: 0, icmp: 0, dropped: { malformed: 0, checksum: 0, spoofed: 0, ttl: 0, unreachable: 0 } }
  }

  // 轮转分配，尽量推迟地址复用：旧连接在对端被 keepalive 清理前，新节点不会拿到同一地址。
  #allocate() {
    const base = ipToInt('10.0.0.0')
    for (let attempt = 0; attempt <= LAST_LEASE - FIRST_LEASE; attempt += 1) {
      const ip = intToIp(base + this.nextLease)
      this.nextLease = this.nextLease >= LAST_LEASE ? FIRST_LEASE : this.nextLease + 1
      if (!this.routes.has(ip)) return ip
    }
    throw new Error('覆盖网络地址已用尽')
  }

  /**
   * 接入一条链路。deliver(packet) 把包交给链路另一端；返回 { ip, receive, detach }：
   * 链路收到的包通过 receive 交给中继，断开时调用 detach。
   */
  attach(deliver, { ip, kind = 'websocket', label = '' } = {}) {
    const lease = ip ?? this.#allocate()
    if (lease === GATEWAY_IP) throw new Error(`地址 ${lease} 保留给网关`)
    if (this.routes.has(lease)) throw new Error(`地址 ${lease} 已被占用`)
    const route = { ip: lease, kind, label, deliver, since: Date.now(), packets: 0, flows: new Map(), icmpAt: new Map() }
    this.routes.set(lease, route)
    this.emit('change', this.snapshot())
    return {
      ip: lease,
      receive: (packet) => this.#forward(route, packet),
      detach: () => {
        if (this.routes.get(lease) !== route) return
        this.routes.delete(lease)
        // 租约撤销：通知最近与它通信的各条流的发送方，对端立即关闭连接，无需等待 keepalive。
        for (const quote of route.flows.values()) this.#unreachable(quote, { limited: false })
        route.flows.clear()
        this.emit('change', this.snapshot())
      },
    }
  }

  #forward(route, packet) {
    const result = this.forwarder.forward(packet, route.ip)
    if (result.error) {
      this.stats.dropped[result.error] += 1
      if (this.has('packet')) this.emit('packet', describe(packet, 'drop', result.error))
      return
    }
    const target = this.routes.get(result.dst)
    if (!target) {
      this.stats.dropped.unreachable += 1
      if (this.has('packet')) this.emit('packet', describe(result.packet, 'drop', 'unreachable'))
      this.#unreachable(result.packet)
      return
    }
    route.packets += 1
    this.stats.forwarded += 1
    this.#remember(target, result.packet)
    if (this.has('packet')) this.emit('packet', describe(result.packet, 'forward'))
    target.deliver(result.packet)
  }

  /** 记录发往 target 的流：键为 (源地址, 源端口, 目的端口)，值为最后一个包的引用。 */
  #remember(target, packet) {
    const ihl = (packet[0] & 0x0f) * 4
    if (packet[9] !== 6 || packet.length < ihl + 8) return
    const key = `${packet[12]}.${packet[13]}.${packet[14]}.${packet[15]}:${(packet[ihl] << 8) | packet[ihl + 1]}>${(packet[ihl + 2] << 8) | packet[ihl + 3]}`
    target.flows.delete(key)
    target.flows.set(key, packet.slice(0, ihl + 8))
    if (target.flows.size > MAX_FLOWS) target.flows.delete(target.flows.keys().next().value)
  }

  /** 向原始包的发送方回送 ICMP 主机不可达；转发时按 (源, 目的) 限速，租约撤销时每条流各发一次。 */
  #unreachable(quote, { limited = true } = {}) {
    const source = this.routes.get(intToIp((quote[12] << 24 | quote[13] << 16 | quote[14] << 8 | quote[15]) >>> 0))
    if (!source) return
    const dst = `${quote[16]}.${quote[17]}.${quote[18]}.${quote[19]}`
    const at = Date.now()
    if (limited && at - (source.icmpAt.get(dst) ?? -Infinity) < ICMP_INTERVAL_MS) return
    const icmp = this.forwarder.icmpUnreachable(quote, GATEWAY_IP)
    if (!icmp) return
    source.icmpAt.set(dst, at)
    this.stats.icmp += 1
    if (this.has('packet')) this.emit('packet', describe(icmp, 'icmp'))
    source.deliver(icmp)
  }

  snapshot() {
    return {
      network: OVERLAY_NETWORK,
      nodes: [...this.routes.values()].map(({ ip, kind, label, since, packets }) => ({ ip, kind, label, since, packets })),
      stats: structuredClone(this.stats),
    }
  }
}

/**
 * 包摘要，供监听 'packet' 事件的功能（如拓扑可视化）使用：
 * { at, kind: 'forward' | 'drop' | 'icmp', reason?, src, dst, protocol, length, flags?, payload? }
 * flags 为 TCP 标志的字母组合（S、A、F、R、P），payload 为 TCP 数据长度。
 */
export function describe(packet, kind, reason) {
  const ip = (offset) => `${packet[offset]}.${packet[offset + 1]}.${packet[offset + 2]}.${packet[offset + 3]}`
  const summary = { at: Date.now(), kind, src: ip(12), dst: ip(16), length: packet.length }
  if (reason) summary.reason = reason
  const ihl = (packet[0] & 0x0f) * 4
  if (packet[9] === 6 && packet.length >= ihl + 20) {
    const bits = packet[ihl + 13]
    summary.protocol = 'tcp'
    summary.flags = [[0x02, 'S'], [0x01, 'F'], [0x04, 'R'], [0x08, 'P'], [0x10, 'A']].filter(([bit]) => bits & bit).map(([, name]) => name).join('')
    summary.payload = ((packet[2] << 8) | packet[3]) - ihl - (packet[ihl + 12] >> 4) * 4
  } else {
    summary.protocol = packet[9] === 1 ? 'icmp' : String(packet[9])
  }
  return summary
}

/** 同一进程内的节点直接接入中继；投递异步进行，避免收发互相重入。 */
export function attachLocal(relay, node, options) {
  const port = relay.attach((packet) => queueMicrotask(() => node.receive(packet)), { kind: 'local', ...options })
  node.attach({ send: (packet) => port.receive(packet), close: port.detach })
  return port
}
