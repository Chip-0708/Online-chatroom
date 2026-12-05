// 覆盖网络实时拓扑的 SSE 流（GET /api/overlay/stream）：
// 走普通 HTTP，不经过覆盖网络，避免可视化流量本身产生新的 IPv4 包。
//
// 推送事件：
//   event: snapshot  data: relay.snapshot()（连接建立时与 relay 'change' 时发送）
//   event: packets   data: { items, dropped, total, stats }（每 batchMs 一批，每批最多 maxBatch 个，超出部分只计数）

const DEFAULT_BATCH_MS = 100
const DEFAULT_MAX_BATCH = 200
const DEFAULT_KEEPALIVE_MS = 15_000

function formatEvent(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

export function createOverlayStream(relay, {
  batchMs = DEFAULT_BATCH_MS,
  maxBatch = DEFAULT_MAX_BATCH,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
} = {}) {
  const clients = new Set()
  let queue = []
  let overflow = 0
  let flushTimer = null
  let keepaliveTimer = null

  function broadcast(payload) {
    for (const res of [...clients]) {
      if (res.destroyed || res.writableEnded) {
        removeClient(res)
        continue
      }
      try {
        res.write(payload)
      } catch {
        removeClient(res)
      }
    }
  }

  function flushPackets() {
    if (!clients.size) {
      queue = []
      overflow = 0
      return
    }
    if (queue.length === 0 && overflow === 0) return
    const items = queue
    const dropped = overflow
    const total = items.length + dropped
    queue = []
    overflow = 0
    broadcast(formatEvent('packets', {
      items,
      dropped,
      total,
      stats: structuredClone(relay.stats),
    }))
  }

  function onChange(snapshot) {
    if (!clients.size) return
    broadcast(formatEvent('snapshot', snapshot))
  }

  function onPacket(summary) {
    if (!clients.size) return
    if (queue.length < maxBatch) {
      queue.push(summary)
    } else {
      overflow += 1
    }
  }

  function startListening() {
    relay.on('change', onChange)
    relay.on('packet', onPacket)
    flushTimer = setInterval(flushPackets, batchMs)
    flushTimer.unref()
    if (keepaliveMs > 0) {
      keepaliveTimer = setInterval(() => {
        broadcast(': keepalive\n\n')
      }, keepaliveMs)
      keepaliveTimer.unref()
    }
  }

  function stopListening() {
    relay.off('change', onChange)
    relay.off('packet', onPacket)
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = null
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer)
      keepaliveTimer = null
    }
    queue = []
    overflow = 0
  }

  function removeClient(res) {
    if (!clients.delete(res)) return
    if (clients.size === 0) stopListening()
  }

  function handle(request, response) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    response.flushHeaders?.()

    if (clients.size === 0) startListening()
    clients.add(response)

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      removeClient(response)
    }
    request.on('close', cleanup)
    request.on('aborted', cleanup)
    response.on('close', cleanup)
    response.on('error', cleanup)

    try {
      response.write(formatEvent('snapshot', relay.snapshot()))
    } catch {
      cleanup()
    }
  }

  function close() {
    stopListening()
    for (const res of [...clients]) {
      try {
        res.end(); res.destroy()
      } catch {
        // ignore
      }
    }
    clients.clear()
  }

  return {
    handle,
    close,
    get clientCount() {
      return clients.size
    },
  }
}
