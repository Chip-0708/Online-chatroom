// Rustack 的 wasm32 版本（rustack/src/wasm.rs）的 JS 封装。
// 一个 wasm 实例对应覆盖网络中的一个节点；同一个编译好的 Module 可以实例化多次。

export const TCP_STATES = [
  'CLOSED', 'LISTEN', 'SYN_SENT', 'SYN_RECEIVED', 'ESTABLISHED',
  'FIN_WAIT_1', 'FIN_WAIT_2', 'CLOSE_WAIT', 'LAST_ACK', 'CLOSING',
]
export const CLOSED = 0
export const ESTABLISHED = 4

export const FORWARD_ERRORS = { [-10]: 'malformed', [-11]: 'checksum', [-12]: 'spoofed', [-13]: 'ttl' }

export function ipToInt(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new RangeError(`无效的 IPv4 地址：${ip}`)
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

export function intToIp(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.')
}

function randomSeed() {
  return globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
}

export class Rustack {
  static async instantiate(module) {
    const instance = await WebAssembly.instantiate(module, {})
    return new Rustack(instance.exports)
  }

  constructor(exports) {
    this.x = exports
  }

  #write(bytes) {
    const pointer = this.x.rs_buffer(bytes.length)
    new Uint8Array(this.x.memory.buffer, pointer, bytes.length).set(bytes)
  }

  #read(length) {
    return new Uint8Array(this.x.memory.buffer, this.x.rs_out_ptr(), length).slice()
  }

  /**
   * mtu：链路 MTU（MSS = MTU − 40）；gateway：可信的 ICMP 来源，省略则不接受 ICMP；
   * delayedAck、adaptiveRto：消融实验用的开关，默认开启。
   */
  init(ip, { mtu = 65535, gateway = null, delayedAck = true, adaptiveRto = true } = {}) {
    const flags = (delayedAck ? 0 : 1) | (adaptiveRto ? 0 : 2)
    this.x.rs_init(ipToInt(ip), randomSeed(), mtu, gateway ? ipToInt(gateway) : 0, flags)
  }

  clock(millis) {
    this.x.rs_clock(millis)
  }

  input(packet) {
    this.#write(packet)
    this.x.rs_input(packet.length)
  }

  tick() {
    this.x.rs_tick()
  }

  /** 取出一个待发送的 IPv4 包；没有时返回 null。 */
  nextPacket() {
    const length = this.x.rs_next_packet()
    return length > 0 ? this.#read(length) : null
  }

  listen(port) {
    this.x.rs_listen(port)
  }

  accept(port) {
    return this.x.rs_accept(port)
  }

  connect(ip, port) {
    return this.x.rs_connect(ipToInt(ip), port)
  }

  send(handle, bytes) {
    this.#write(bytes)
    return this.x.rs_send(handle, bytes.length)
  }

  recv(handle, max = 64 * 1024) {
    const length = this.x.rs_recv(handle, max)
    return length > 0 ? this.#read(length) : length
  }

  state(handle) {
    return this.x.rs_state(handle)
  }

  close(handle) {
    return this.x.rs_close(handle)
  }

  peer(handle) {
    return { ip: intToIp(this.x.rs_peer_ip(handle)), port: this.x.rs_peer_port(handle) }
  }

  release(handle) {
    this.x.rs_release(handle)
  }

  /** 中继转发检查：返回 { packet, dst }，或 { error }。packet 已改写 TTL 与校验和。 */
  /** 由网关引用原始包生成 ICMP 主机不可达，发往原始包的源地址；引用不完整时返回 null。 */
  icmpUnreachable(quote, gateway) {
    this.#write(quote)
    const length = this.x.rs_icmp_unreachable(quote.length, ipToInt(gateway))
    return length > 0 ? this.#read(length) : null
  }

  forward(packet, lease) {
    this.#write(packet)
    const code = this.x.rs_forward(packet.length, ipToInt(lease))
    if (code < 0) return { error: FORWARD_ERRORS[code] ?? 'unknown' }
    const pointer = this.x.rs_buffer(packet.length)
    const rewritten = new Uint8Array(this.x.memory.buffer, pointer, packet.length).slice()
    return { packet: rewritten, dst: intToIp(this.x.rs_forward_dst()) }
  }
}
