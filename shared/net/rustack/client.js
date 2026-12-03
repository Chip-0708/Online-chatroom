// Rustack 客户端连接：用 stdio 子进程网关替换 node:net 的内核 TCP。
//
// 每次 createRustackConnection 启动一个
// `rustack-chat-gateway --role client-stdio` 子进程：
//
//   Node 写入 stdin 的字节  ->  网关  ->  Rustack TCP  ->  对端
//   Node 从 stdout 读到的字节  <-  网关  <-  Rustack TCP  <-  对端
//
// stdout 只承载聊天原始字节；READY / ERROR 等控制信息由网关写到 stderr。
// 对端地址默认为 RUSTACK_SERVER_IP:CHAT_PORT（10.0.0.2:7000）。
// 未设置 RUSTACK_IP 时，会按本机已有的占位地址自动选择一个空闲虚拟 IP。

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { networkInterfaces } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const clientDirectory = dirname(fileURLToPath(import.meta.url))
const projectDirectory = resolve(clientDirectory, '..', '..', '..')

const DEFAULT_GATEWAY = resolve(
  projectDirectory,
  'rustack',
  'target',
  'debug',
  process.platform === 'win32' ? 'rustack-chat-gateway.exe' : 'rustack-chat-gateway',
)
const DEFAULT_DLL = resolve(
  projectDirectory,
  'rustack',
  'vendor',
  'wintun',
  'amd64',
  'wintun.dll',
)

// 同一个 Node 进程可能先后建立多条连接（断开后重连），适配器名带上序号，
// 避免旧网关还没释放时新网关撞上同一个适配器。
let connectionSequence = 0

export function createRustackConnection(options = {}) {
  return new RustackSocket(options)
}

/**
 * 与 node:net 兼容的最小 Socket：data / error / close 事件，
 * write / destroy / destroyed / writableLength，以及空实现的
 * setNoDelay / setKeepAlive。
 */
export class RustackSocket extends EventEmitter {
  constructor(options = {}) {
    super()
    this.destroyed = false
    this._state = 'spawning'
    this._pending = []
    this._pendingBytes = 0
    this._waitingDrain = false
    this._closeEmitted = false
    this._stderr = ''
    this._child = null
    this._killTimer = null
    this._finalizeTimer = null

    const settings = resolveSettings(options)
    this._spawn(settings)
  }

  get writableLength() {
    return this._pendingBytes + (this._child?.stdin?.writableLength ?? 0)
  }

  setNoDelay() {
    return this
  }

  setKeepAlive() {
    return this
  }

  setTimeout() {
    return this
  }

  ref() {
    return this
  }

  unref() {
    return this
  }

  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding
      encoding = undefined
    }

    let buffer
    try {
      buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding ?? 'utf8')
    } catch (error) {
      this._emitErrorLater(error)
      if (callback) process.nextTick(callback, error)
      return false
    }

    if (this.destroyed || this._state === 'closing' || this._state === 'closed') {
      const error = new Error('Cannot call write after a socket was destroyed')
      error.code = 'ERR_STREAM_DESTROYED'
      this._emitErrorLater(error)
      if (callback) process.nextTick(callback, error)
      return false
    }

    if (buffer.length === 0) {
      if (callback) process.nextTick(callback)
      return true
    }

    const entry = { buffer, callback }
    if (this._state === 'flowing' && !this._waitingDrain && this._pending.length === 0) {
      return this._writeNow(entry)
    }

    this._pending.push(entry)
    this._pendingBytes += buffer.length
    return false
  }

  end(chunk, encoding, callback) {
    if (typeof chunk === 'function') {
      callback = chunk
      chunk = undefined
    }
    if (chunk !== undefined) this.write(chunk, encoding)
    // 关闭 stdin 让网关排空发送缓冲后发 FIN；读取方向仍等对端收尾。
    try {
      this._child?.stdin.end()
    } catch {
      // 网关已退出时忽略。
    }
    if (callback) process.nextTick(callback)
    return this
  }

  destroy(error) {
    if (this.destroyed) {
      if (error) this._emitErrorLater(error)
      return this
    }

    this.destroyed = true
    this._state = 'closing'
    this._pending = []
    this._pendingBytes = 0
    if (error) this._emitErrorLater(error)

    const child = this._child
    if (!child) {
      this._finalize(null)
      return this
    }

    // 先结束 stdin，让网关正常发 FIN；8 秒内没退出再强杀。
    try {
      child.stdin.end()
    } catch {
      // 忽略：子进程可能已经退出。
    }
    if (child.exitCode === null && !child.killed) {
      this._killTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 已经退出。
        }
        // 极端情况下子进程不响应，2 秒后强制收尾，保证 close 一定触发。
        this._finalizeTimer = setTimeout(() => this._finalize(null), 2000)
        this._finalizeTimer.unref?.()
      }, 8000)
      this._killTimer.unref?.()
    }
    return this
  }

  _spawn(settings) {
    const args = [
      '--role',
      'client-stdio',
      '--dll',
      settings.dll,
      '--adapter',
      settings.adapter,
      '--ip',
      settings.ip,
      '--placeholder',
      settings.placeholder,
      '--target',
      settings.target,
    ]

    let child
    try {
      child = spawn(settings.gateway, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // 让网关独立于终端/父进程的控制台：应用退出或 Ctrl+C 时网关仍能读到
        // stdin EOF，走正常关闭并发 FIN，而不是被一起杀掉留下半开连接。
        detached: true,
        env: process.env,
      })
    } catch (error) {
      this._fail(error)
      return
    }

    this._child = child
    this._state = 'waiting_ready'

    // stdout 必须是 Buffer，且不做编码转换：这里就是聊天原始字节。
    child.stdout.on('data', (chunk) => {
      if (!this.destroyed) this.emit('data', chunk)
    })
    child.stdout.on('error', (error) => this._fail(error))

    child.stderr.on('data', (chunk) => this._onStderr(chunk))
    child.stderr.on('error', () => {})

    child.stdin.on('drain', () => {
      this._waitingDrain = false
      this._flush()
    })
    child.stdin.on('error', (error) => {
      // EPIPE 说明网关已退出，交给 exit/close 统一收尾。
      if (error.code !== 'EPIPE') this._fail(error)
    })

    child.on('error', (error) => this._fail(error))
    child.on('close', (code, signal) => this._onExit(code, signal))
  }

  _writeNow({ buffer, callback }) {
    const stdin = this._child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      const error = new Error('gateway stdin is closed')
      error.code = 'ERR_STREAM_DESTROYED'
      this._fail(error)
      if (callback) process.nextTick(callback, error)
      return false
    }

    let ok
    try {
      ok = stdin.write(buffer, callback)
    } catch (error) {
      this._fail(error)
      if (callback) process.nextTick(callback, error)
      return false
    }
    if (!ok) this._waitingDrain = true
    return ok
  }

  _flush() {
    if (this._state !== 'flowing' || this.destroyed) return
    while (this._pending.length > 0 && !this._waitingDrain) {
      const entry = this._pending.shift()
      this._pendingBytes -= entry.buffer.length
      const ok = this._writeNow(entry)
      if (!ok) break
    }
  }

  _onStderr(chunk) {
    // stderr 只是日志，可以安全地按 UTF-8 解析并按行处理。
    this._stderr += chunk.toString('utf8')
    let index
    while ((index = this._stderr.indexOf('\n')) !== -1) {
      const line = this._stderr.slice(0, index).replace(/\r$/, '')
      this._stderr = this._stderr.slice(index + 1)
      this._handleLine(line)
    }
  }

  _handleLine(line) {
    if (line === 'READY') {
      if (this._state === 'waiting_ready') {
        this._state = 'flowing'
        this._flush()
        this.emit('ready')
      }
      return
    }

    if (line.startsWith('ERROR ')) {
      const [code, ...rest] = line.slice('ERROR '.length).split(' ')
      const error = new Error(rest.join(' ') || 'gateway failed')
      error.code = code || 'GATEWAY_ERROR'
      this._fail(error)
    }
  }

  _onExit(code, signal) {
    // 进程退出前可能还有一行没解析完（例如 ERROR）。
    if (this._stderr.trim()) {
      const line = this._stderr.trim()
      this._stderr = ''
      this._handleLine(line)
    }
    if (this._closeEmitted) return

    if (this.destroyed || this._state === 'closing') {
      this._finalize(null)
      return
    }
    if (code === 0) {
      // 对端 FIN（或 stdin 正常结束）后网关退出 0：属于正常断开。
      this._finalize(null)
      return
    }

    const detail = this._stderr.trim()
    const error = new Error(
      detail || `gateway exited with code ${code}${signal ? ` (${signal})` : ''}`,
    )
    error.code = 'GATEWAY_EXIT'
    this._finalize(error)
  }

  _fail(error) {
    if (this._closeEmitted) return
    if (this._child && this._child.exitCode === null && !this._child.killed) {
      try {
        this._child.kill()
      } catch {
        // 已经退出。
      }
    }
    this._finalize(error)
  }

  _finalize(error) {
    if (this._closeEmitted) return
    this._closeEmitted = true
    this._state = 'closed'
    this.destroyed = true
    this._pending = []
    this._pendingBytes = 0
    clearTimeout(this._killTimer)
    clearTimeout(this._finalizeTimer)

    // 让创建方先拿到对象并注册监听器，再触发事件（EventEmitter 的 error
    // 事件如果没有监听器会直接抛出）。
    process.nextTick(() => {
      if (error) this.emit('error', error)
      this.emit('close', Boolean(error))
    })
  }

  _emitErrorLater(error) {
    process.nextTick(() => this.emit('error', error))
  }
}

function resolveSettings(options = {}) {
  const env = process.env
  const ip = options.ip ?? env.RUSTACK_IP ?? pickClientIp()
  connectionSequence += 1
  return {
    gateway: options.gateway ?? env.RUSTACK_GATEWAY ?? DEFAULT_GATEWAY,
    dll: options.dll ?? env.RUSTACK_DLL ?? DEFAULT_DLL,
    adapter:
      options.adapter ??
      env.RUSTACK_ADAPTER ??
      `RustackA-${process.pid}-${connectionSequence}`,
    ip,
    placeholder:
      options.placeholder ?? env.RUSTACK_PLACEHOLDER ?? placeholderFor(ip),
    target:
      options.target ??
      `${env.RUSTACK_SERVER_IP ?? '10.0.0.2'}:${env.CHAT_PORT ?? '7000'}`,
  }
}

/**
 * 由虚拟 IP 推导 Windows 接口上的占位地址。
 *
 * 每个客户端网关的占位地址必须落在不同的 /30 网段（192.0.2.0/30、
 * 192.0.2.4/30 ……），否则 Windows 会拒绝在同一台机器上重复配置。
 */
function placeholderFor(ip) {
  const match = /^10\.0\.0\.(\d{1,3})$/.exec(ip)
  const host = match ? Number(match[1]) : 1
  const index = ((host - 1) % 62 + 62) % 62
  return `192.0.2.${1 + 4 * index}`
}

/**
 * 未显式指定虚拟 IP 时，按本机已有的占位地址挑一个空闲的 10.0.0.x。
 *
 * 每个客户端网关对应一个独立的 /30 占位网段；扫描系统网卡地址即可避开
 * 其他客户端已经占用的 IP（服务端的 10.0.0.2 跳过）。
 */
function pickClientIp() {
  const used = new Set()
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && address.address.startsWith('192.0.2.')) {
        used.add(address.address)
      }
    }
  }
  for (let host = 1; host <= 62; host += 1) {
    if (host === 2) continue
    const candidate = `10.0.0.${host}`
    if (!used.has(placeholderFor(candidate))) return candidate
  }
  throw new Error(
    '没有可用的 Rustack 客户端虚拟 IP：请关闭不用的客户端或显式设置 RUSTACK_IP',
  )
}
