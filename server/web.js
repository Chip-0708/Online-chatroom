// HTTP 入口：提供网页客户端的静态文件，并在 /relay 上把 WebSocket 链路接入覆盖网络中继。
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import { RELAY_PATH } from '../shared/overlay/websocket.js'
import { SERVER_IP } from '../shared/overlay/relay.js'
import { RUSTACK_WASM } from '../shared/overlay/load-node.js'
import { createOverlayStream } from './overlay-stream.js'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
}
const MAX_PACKET = 64 * 1024

async function serveStatic(root, request, response) {
  const path = decodeURIComponent(new URL(request.url, 'http://local').pathname)
  const file = normalize(join(root, path === '/' ? 'index.html' : path))
  if (!file.startsWith(root + sep) && file !== root) {
    response.writeHead(403).end()
    return
  }
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new Error('not a file')
    response.writeHead(200, {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    createReadStream(file).pipe(response)
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('未找到。请先运行 npm run build。')
  }
}

export function createWebServer({ root, relay, chatPort }) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PACKET })
  const overlayStream = createOverlayStream(relay)
  const http = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://local').pathname
    // Agent 节点从这里下载 Rustack，节点所在机器不需要 Rust 工具链。
    if (pathname === '/rustack.wasm') {
      response.writeHead(200, { 'Content-Type': 'application/wasm', 'Cache-Control': 'no-cache' })
      createReadStream(process.env.RUSTACK_WASM ?? RUSTACK_WASM).on('error', () => response.end()).pipe(response)
      return
    }
    if (pathname === '/api/overlay') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(relay.snapshot()))
      return
    }
    if (pathname === '/api/overlay/stream') {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET' }).end()
        return
      }
      overlayStream.handle(request, response)
      return
    }
    void serveStatic(root, request, response)
  })

  http.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, 'http://local').pathname !== RELAY_PATH) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const label = new URL(request.url, 'http://local').searchParams.get('label')?.slice(0, 40) ?? ''
      let port
      try {
        port = relay.attach((packet) => ws.readyState === ws.OPEN && ws.send(packet), { kind: 'websocket', label })
      } catch (error) {
        ws.close(1013, error.message)
        return
      }
      ws.isAlive = true
      ws.on('pong', () => { ws.isAlive = true })
      ws.on('message', (data, binary) => {
        if (binary) port.receive(new Uint8Array(data.buffer, data.byteOffset, data.length))
      })
      ws.on('close', port.detach)
      ws.on('error', () => ws.terminate())
      ws.send(JSON.stringify({ type: 'lease', ip: port.ip, server: SERVER_IP, chatPort, network: relay.snapshot().network }))
    })
  })

  // WebSocket 层心跳回收中继上的死链路：两次检查之间未收到 pong 即关闭（15–30 s），
  // 关闭后中继撤销租约并向相关流回送 ICMP。TCP 自身另有 keepalive 与 R2。
  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!ws.isAlive) ws.terminate()
      else {
        ws.isAlive = false
        ws.ping()
      }
    }
  }, 15_000)
  heartbeat.unref()

  return {
    listen(port, host) {
      return new Promise((resolve, reject) => {
        http.once('error', reject)
        http.listen(port, host, () => resolve(http.address()))
      })
    },
    close() {
      clearInterval(heartbeat)
      overlayStream.close()
      for (const ws of sockets.clients) ws.terminate()
      return new Promise((resolve) => http.close(() => resolve()))
    },
  }
}
