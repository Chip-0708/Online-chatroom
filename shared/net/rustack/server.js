// Rustack 服务端：由 server-mux 网关承载 Rustack 上的监听和连接。
//
// 网关在虚拟网络（默认 10.0.0.2:7000）上监听，并通过 stdin/stdout 上的
// 二进制帧把多条连接复用给本进程：
//
//   [type u8][conn_id u32][len u32][payload]
//   OPEN（网关→Node）、DATA（双向）、CLOSE（双向）
//
// 这里提供与 node:net 兼容的最小 Server / Socket 接口：listen / address /
// close / listening / connection 事件；每条连接是一个可读写、可异步迭代的
// Duplex。聊天协议（4 字节长度 + JSON）完全不知道这层替换。

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { dirname, resolve } from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'

const serverDirectory = dirname(fileURLToPath(import.meta.url))
const projectDirectory = resolve(serverDirectory, '..', '..', '..')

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

const FRAME_OPEN = 1
const FRAME_DATA = 2
const FRAME_CLOSE = 3
const FRAME_HEADER = 9
// 与网关侧的 MUX_MAX_PAYLOAD 保持一致；更大的写入在 Node 侧拆成多帧。
const MAX_FRAME_PAYLOAD = 64 * 1024

export function createRustackServer(connectionListener) {
  return new RustackServer(connectionListener)
}

class RustackServer extends EventEmitter {
  constructor(connectionListener) {
    super()
    this._connectionListener = connectionListener
    this._sockets = new Map()
    this._pending = Buffer.alloc(0)
    this._queue = []
    this._waitingDrain = false
    this._child = null
    this._port = 0
    this._ip = '10.0.0.2'
    this._listening = false
    this._closing = false
    this._closed = false
    this._stderr = ''
    this.maxConnections = Infinity
  }

  listen(...args) {
    const options =
      typeof args[0] === 'object' && args[0] !== null
        ? args[0]
        : { port: args[0], host: args[1] }
    this._port = Number(options.port)
    this._ip = process.env.RUSTACK_SERVER_IP ?? '10.0.0.2'
    this._spawn()
    return this
  }

  address() {
    return { address: this._ip, family: 'IPv4', port: this._port }
  }

  close(callback) {
    if (this._closed) {
      callback?.()
      return
    }
    this._closing = true
    for (const socket of this._sockets.values()) socket.destroy()
    this._sockets.clear()

    const finish = () => {
      if (this._closed) return
      this._closed = true
      this._listening = false
      callback?.()
      this.emit('close')
    }

    const child = this._child
    if (!child) {
      finish()
      return
    }

    try {
      child.stdin.end()
    } catch {
      // 网关已退出时忽略。
    }
    if (child.exitCode === null && !child.killed) {
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 已经退出。
        }
        setTimeout(finish, 500).unref?.()
      }, 2000)
      timer.unref?.()
      child.once('close', () => {
        clearTimeout(timer)
        finish()
      })
    } else {
      finish()
    }
  }

  _spawn() {
    const env = process.env
    const settings = {
      gateway: env.RUSTACK_GATEWAY ?? DEFAULT_GATEWAY,
      dll: env.RUSTACK_DLL ?? DEFAULT_DLL,
      adapter: env.RUSTACK_SERVER_ADAPTER ?? 'RustackB',
      ip: this._ip,
      placeholder: env.RUSTACK_SERVER_PLACEHOLDER ?? '198.51.100.1',
    }
    const args = [
      '--role',
      'server-mux',
      '--dll',
      settings.dll,
      '--adapter',
      settings.adapter,
      '--ip',
      settings.ip,
      '--placeholder',
      settings.placeholder,
      '--listen-port',
      String(this._port),
    ]

    let child
    try {
      child = spawn(settings.gateway, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      })
    } catch (error) {
      this._fail(error)
      return
    }

    this._child = child
    child.stdout.on('data', (chunk) => this._onFrames(chunk))
    child.stdout.on('error', () => {})
    child.stderr.on('data', (chunk) => this._onStderr(chunk))
    child.stderr.on('error', () => {})
    child.stdin.on('drain', () => {
      this._waitingDrain = false
      this._flush()
    })
    child.stdin.on('error', () => {})
    child.on('error', (error) => this._fail(error))
    child.on('close', (code) => {
      if (this._closing || this._closed) return
      const detail = this._stderr.trim()
      const error = new Error(detail || `gateway exited with code ${code}`)
      error.code = 'GATEWAY_EXIT'
      this._fail(error)
    })
  }

  _onStderr(chunk) {
    this._stderr += chunk.toString('utf8')
    let index
    while ((index = this._stderr.indexOf('\n')) !== -1) {
      const line = this._stderr.slice(0, index).replace(/\r$/, '')
      this._stderr = this._stderr.slice(index + 1)

      if (line === 'READY') {
        if (!this._listening) {
          this._listening = true
          this.emit('listening')
        }
      } else if (line.startsWith('ERROR ')) {
        const [code, ...rest] = line.slice('ERROR '.length).split(' ')
        const error = new Error(rest.join(' ') || 'gateway failed')
        error.code = code || 'GATEWAY_ERROR'
        this._fail(error)
      }
    }
  }

  _onFrames(chunk) {
    this._pending = Buffer.concat([this._pending, chunk])

    for (;;) {
      if (this._pending.length < FRAME_HEADER) return
      const type = this._pending[0]
      const connId = this._pending.readUInt32BE(1)
      const length = this._pending.readUInt32BE(5)
      if (length > MAX_FRAME_PAYLOAD) {
        this._fail(new Error('gateway frame exceeds maximum payload'))
        return
      }
      if (this._pending.length < FRAME_HEADER + length) return

      const payload = Buffer.from(this._pending.subarray(FRAME_HEADER, FRAME_HEADER + length))
      this._pending = this._pending.subarray(FRAME_HEADER + length)

      if (type === FRAME_OPEN) {
        if (this._sockets.size >= this.maxConnections) {
          // 与内核 TCP 的 maxConnections 行为对齐：拒绝超额连接。
          this._writeFrame(FRAME_CLOSE, connId, Buffer.alloc(0))
          continue
        }
        const socket = new RustackServerSocket(this, connId)
        this._sockets.set(connId, socket)
        this._connectionListener?.(socket)
        this.emit('connection', socket)
      } else if (type === FRAME_DATA) {
        this._sockets.get(connId)?._receive(payload)
      } else if (type === FRAME_CLOSE) {
        const socket = this._sockets.get(connId)
        if (socket) {
          this._sockets.delete(connId)
          socket._peerClosed()
        }
      }
    }
  }

  _writeFrame(type, connId, payload, callback) {
    if (this._closed) {
      callback?.(new Error('server is closed'))
      return
    }
    const frame = Buffer.allocUnsafe(FRAME_HEADER + payload.length)
    frame[0] = type
    frame.writeUInt32BE(connId, 1)
    frame.writeUInt32BE(payload.length, 5)
    payload.copy(frame, FRAME_HEADER)

    this._queue.push({ frame, callback })
    this._flush()
  }

  _flush() {
    const stdin = this._child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded || this._waitingDrain) return

    while (this._queue.length > 0) {
      const { frame, callback } = this._queue.shift()
      let ok
      try {
        ok = stdin.write(frame, callback)
      } catch (error) {
        callback?.(error)
        this._fail(error)
        return
      }
      if (!ok) {
        this._waitingDrain = true
        break
      }
    }
  }

  _dropSocket(connId) {
    this._sockets.delete(connId)
  }

  _fail(error) {
    if (this._closed) return
    for (const socket of this._sockets.values()) socket.destroy()
    this._sockets.clear()

    // 未开始监听时让 listen() 的等待者通过 error 事件失败；监听之后
    // 只记录日志，避免没有 error 监听器时把整个进程带崩。
    process.nextTick(() => {
      if (this.listenerCount('error') > 0) this.emit('error', error)
      else console.error(`Rustack 服务端网关错误：${error.message}`)
    })
  }
}

class RustackServerSocket extends Duplex {
  constructor(server, connId) {
    super()
    this._server = server
    this._connId = connId
    this._peerGone = false
  }

  setNoDelay() {
    return this
  }

  setKeepAlive() {
    return this
  }

  _read() {}

  _write(chunk, encoding, callback) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    if (buffer.length === 0) {
      callback()
      return
    }
    // 网关侧单帧上限是 64 KiB，超过时按块拆成多条 DATA 帧。
    let offset = 0
    while (offset < buffer.length) {
      const end = Math.min(offset + MAX_FRAME_PAYLOAD, buffer.length)
      const last = end === buffer.length
      this._server._writeFrame(
        FRAME_DATA,
        this._connId,
        buffer.subarray(offset, end),
        last ? callback : undefined,
      )
      offset = end
    }
  }

  _final(callback) {
    if (!this._peerGone) {
      this._server._writeFrame(FRAME_CLOSE, this._connId, Buffer.alloc(0))
    }
    callback()
  }

  _destroy(error, callback) {
    if (!this._peerGone) {
      this._server._writeFrame(FRAME_CLOSE, this._connId, Buffer.alloc(0))
    }
    this._server._dropSocket(this._connId)
    callback(error)
  }

  _receive(payload) {
    if (!this.destroyed) this.push(payload)
  }

  _peerClosed() {
    if (this._peerGone) return
    this._peerGone = true
    this.push(null)
    // 结束可写侧，让 Duplex 完成两端的关闭并触发 close 事件。
    this.end()
  }
}
