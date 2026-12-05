<script setup>
import { computed, inject, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  DROP_REASONS,
  DROP_REASON_SHORT,
  GATEWAY_IP,
  PACKET_COLORS,
  PACKET_LEGEND,
  classifyNode,
  classifyPacket,
  formatNodeLabel,
  layoutNodes,
} from './topology.js'

const app = inject('app', null)
const selfIp = computed(() => app?.overlay?.value?.ip ?? '')
const isActive = computed(() => !app?.selected || app.selected.value === 'feature:overlay')

const canvasEl = ref(null)
const stageEl = ref(null)

const streamState = ref('connecting') // connecting | open | error
const network = ref('10.0.0.0/24')
const nodes = ref([])
const stats = reactive({
  forwarded: 0,
  icmp: 0,
  dropped: { malformed: 0, checksum: 0, spoofed: 0, ttl: 0, unreachable: 0 },
})
const pps = ref(0)
const overflowTotal = ref(0)
const recentEvents = ref([])

// 实时动画状态（非响应式，避免 60fps 触发 Vue 重渲染）
let source = null
let rafId = 0
let resizeObserver = null
let rateTimer = null
let stageWidth = 640
let stageHeight = 460
let dpr = 1

const activePackets = []       // { fromX, fromY, midX, midY, toX, toY, twoHop, color, tag, category, start, duration, radius }
const dropFlashes = []         // { reason, start, duration }
const ghostNodes = new Map()   // ip -> { ip, role, displayName, x, y, until }
const recentRates = []         // { at, count }
let lastLayout = new Map()
let centerX = 320
let centerY = 230
let orbitRadius = 150
let isPaused = false

const MAX_ACTIVE_PACKETS = 180
const PACKET_HOP_MS = 460
const PACKET_TWOHOP_MS = 760
const ICMP_MS = 900
const DROP_FLASH_MS = 1100
const GHOST_MS = 1800

const totalDropped = computed(() =>
  stats.dropped.malformed
  + stats.dropped.checksum
  + stats.dropped.spoofed
  + stats.dropped.ttl
  + stats.dropped.unreachable,
)

const sortedNodes = computed(() => {
  return [...nodes.value]
    .map((n) => ({ ...n, role: classifyNode(n), displayName: formatNodeLabel(n), isSelf: n.ip === selfIp.value }))
    .sort((a, b) => {
      const order = { server: 0, agent: 1, browser: 2 }
      if (order[a.role] !== order[b.role]) return order[a.role] - order[b.role]
      return a.ip.localeCompare(b.ip, undefined, { numeric: true })
    })
})

function applyStats(next) {
  if (!next) return
  stats.forwarded = next.forwarded ?? 0
  stats.icmp = next.icmp ?? 0
  if (next.dropped) {
    for (const key of Object.keys(stats.dropped)) {
      stats.dropped[key] = next.dropped[key] ?? 0
    }
  }
}

function recordRecentEvent(item) {
  recentEvents.value = [item, ...recentEvents.value].slice(0, 12)
}

function recomputeLayout() {
  centerX = stageWidth / 2
  centerY = stageHeight / 2
  orbitRadius = Math.max(76, Math.min(stageWidth, stageHeight) * 0.34)
  lastLayout = layoutNodes(nodes.value, centerX, centerY, orbitRadius)
}

function applySnapshot(snapshot) {
  if (!snapshot) return
  const now = performance.now()
  const prevLayout = lastLayout
  const nextIps = new Set((snapshot.nodes ?? []).map((n) => n.ip))

  // 记录刚刚离线/断开的节点，保留短暂残影以便观看 ICMP 退场动画
  for (const [ip, oldNode] of prevLayout.entries()) {
    if (!nextIps.has(ip)) {
      ghostNodes.set(ip, {
        ip,
        role: oldNode.role,
        displayName: oldNode.displayName,
        x: oldNode.x,
        y: oldNode.y,
        until: now + GHOST_MS,
      })
      recordRecentEvent({
        id: `${now}-leave-${ip}`,
        kind: 'leave',
        color: PACKET_COLORS.icmp,
        text: `节点离开 ${oldNode.displayName} (${ip})`,
      })
    }
  }
  for (const ip of nextIps) ghostNodes.delete(ip)

  network.value = snapshot.network ?? '10.0.0.0/24'
  nodes.value = snapshot.nodes ?? []
  applyStats(snapshot.stats)
  recomputeLayout()
}

function nodeCoord(ip) {
  if (ip === GATEWAY_IP) return { x: centerX, y: centerY }
  const current = lastLayout.get(ip)
  if (current) return { x: current.x, y: current.y }
  const ghost = ghostNodes.get(ip)
  if (ghost) return { x: ghost.x, y: ghost.y }
  // 未知目标 IP：放在圆周外缘固定方向（由 IP 末段决定角度）
  const lastOctet = Number(ip?.split('.')[3]) || 0
  const angle = ((lastOctet % 36) / 36) * Math.PI * 2
  const r = orbitRadius + 46
  return { x: centerX + Math.cos(angle) * r, y: centerY + Math.sin(angle) * r }
}

function enqueuePackets(batch) {
  const now = performance.now()
  const items = batch?.items ?? []
  const total = batch?.total ?? items.length
  const droppedCount = batch?.dropped ?? 0
  if (droppedCount > 0) overflowTotal.value += droppedCount
  if (batch?.stats) applyStats(batch.stats)

  recentRates.push({ at: Date.now(), count: total })

  if (document.hidden || !isActive.value) return

  // 若单批包过多，做均匀抽样，避免画布过载
  const budget = Math.max(0, MAX_ACTIVE_PACKETS - activePackets.length)
  const stride = budget > 0 && items.length > budget ? Math.ceil(items.length / budget) : 1

  for (let i = 0; i < items.length; i += stride) {
    const pkt = items[i]
    const info = classifyPacket(pkt)
    const jitter = (i % 6) * 14

    if (info.category === 'drop') {
      const from = nodeCoord(pkt.src)
      activePackets.push({
        fromX: from.x,
        fromY: from.y,
        toX: centerX,
        toY: centerY,
        twoHop: false,
        color: info.color,
        tag: info.tag,
        category: 'drop',
        start: now + jitter,
        duration: 320,
        radius: 5,
      })
      dropFlashes.push({
        reason: DROP_REASON_SHORT[pkt.reason] ?? pkt.reason ?? 'drop',
        start: now + jitter + 220,
        duration: DROP_FLASH_MS,
      })
      if (dropFlashes.length > 24) dropFlashes.shift()
      recordRecentEvent({
        id: `${now}-drop-${i}`,
        kind: 'drop',
        color: info.color,
        text: `丢弃 ${pkt.src} → ${pkt.dst} (${pkt.reason ?? 'drop'})`,
      })
      continue
    }

    if (info.category === 'icmp') {
      const to = nodeCoord(pkt.dst)
      activePackets.push({
        fromX: centerX,
        fromY: centerY,
        toX: to.x,
        toY: to.y,
        twoHop: false,
        color: info.color,
        tag: 'ICMP',
        category: 'icmp',
        start: now + jitter,
        duration: ICMP_MS,
        radius: 6,
      })
      recordRecentEvent({
        id: `${now}-icmp-${i}`,
        kind: 'icmp',
        color: info.color,
        text: `ICMP 主机不可达 → ${pkt.dst}`,
      })
      continue
    }

    // 正常转发：src → Relay(center) → dst
    const from = nodeCoord(pkt.src)
    const to = nodeCoord(pkt.dst)
    activePackets.push({
      fromX: from.x,
      fromY: from.y,
      midX: centerX,
      midY: centerY,
      toX: to.x,
      toY: to.y,
      twoHop: true,
      color: info.color,
      tag: info.tag,
      category: info.category,
      start: now + jitter,
      duration: PACKET_TWOHOP_MS,
      radius: info.category === 'data' ? 5.2 : info.category === 'ack' ? 3.5 : 4.8,
    })
  }
}

function updatePps() {
  const cutoff = Date.now() - 1000
  while (recentRates.length && recentRates[0].at < cutoff) recentRates.shift()
  let sum = 0
  for (const item of recentRates) sum += item.count
  pps.value = sum
}

function connectStream() {
  disconnectStream()
  streamState.value = 'connecting'
  const es = new EventSource('/api/overlay/stream')
  source = es
  es.onopen = () => {
    streamState.value = 'open'
  }
  es.onerror = () => {
    streamState.value = es.readyState === EventSource.CLOSED ? 'error' : 'connecting'
  }
  es.addEventListener('snapshot', (event) => {
    try {
      applySnapshot(JSON.parse(event.data))
      streamState.value = 'open'
    } catch {
      // ignore malformed
    }
  })
  es.addEventListener('packets', (event) => {
    try {
      enqueuePackets(JSON.parse(event.data))
    } catch {
      // ignore malformed
    }
  })
}

function disconnectStream() {
  if (source) {
    source.close()
    source = null
  }
}

function resizeCanvas() {
  const host = stageEl.value
  const canvas = canvasEl.value
  if (!host || !canvas) return
  const rect = host.getBoundingClientRect()
  if (rect.width < 10 || rect.height < 10) return
  stageWidth = Math.floor(rect.width)
  stageHeight = Math.floor(rect.height)
  dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.floor(stageWidth * dpr)
  canvas.height = Math.floor(stageHeight * dpr)
  canvas.style.width = `${stageWidth}px`
  canvas.style.height = `${stageHeight}px`
  recomputeLayout()
}

// 绘制不同形状的节点：
//   relay:   六边形
//   server:  圆角矩形
//   agent:   菱形
//   browser: 圆形
function drawHexagon(ctx, x, y, r) {
  ctx.beginPath()
  for (let i = 0; i < 6; i += 1) {
    const a = (Math.PI / 3) * i - Math.PI / 6
    const px = x + Math.cos(a) * r
    const py = y + Math.sin(a) * r
    if (i === 0) ctx.moveTo(px, py)
    else ctx.lineTo(px, py)
  }
  ctx.closePath()
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const left = x - w / 2
  const top = y - h / 2
  ctx.beginPath()
  ctx.moveTo(left + r, top)
  ctx.lineTo(left + w - r, top)
  ctx.quadraticCurveTo(left + w, top, left + w, top + r)
  ctx.lineTo(left + w, top + h - r)
  ctx.quadraticCurveTo(left + w, top + h, left + w - r, top + h)
  ctx.lineTo(left + r, top + h)
  ctx.quadraticCurveTo(left, top + h, left, top + h - r)
  ctx.lineTo(left, top + r)
  ctx.quadraticCurveTo(left, top, left + r, top)
  ctx.closePath()
}

function drawDiamond(ctx, x, y, r) {
  ctx.beginPath()
  ctx.moveTo(x, y - r)
  ctx.lineTo(x + r, y)
  ctx.lineTo(x, y + r)
  ctx.lineTo(x - r, y)
  ctx.closePath()
}

function drawNodeShape(ctx, role, x, y, radius) {
  if (role === 'server') {
    drawRoundedRect(ctx, x, y, radius * 2.15, radius * 1.55, 7)
  } else if (role === 'agent') {
    drawDiamond(ctx, x, y, radius * 1.25)
  } else {
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
  }
}

function drawFrame(now) {
  const canvas = canvasEl.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  ctx.save()
  ctx.scale(dpr, dpr)

  // 背景与轻网格
  ctx.fillStyle = '#0b1120'
  ctx.fillRect(0, 0, stageWidth, stageHeight)

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)'
  ctx.lineWidth = 1
  const grid = 32
  ctx.beginPath()
  for (let x = (centerX % grid); x < stageWidth; x += grid) {
    ctx.moveTo(x, 0)
    ctx.lineTo(x, stageHeight)
  }
  for (let y = (centerY % grid); y < stageHeight; y += grid) {
    ctx.moveTo(0, y)
    ctx.lineTo(stageWidth, y)
  }
  ctx.stroke()

  // 轨道参考环
  ctx.beginPath()
  ctx.arc(centerX, centerY, orbitRadius, 0, Math.PI * 2)
  ctx.strokeStyle = 'rgba(99, 102, 241, 0.16)'
  ctx.setLineDash([4, 6])
  ctx.lineWidth = 1.2
  ctx.stroke()
  ctx.setLineDash([])

  // 清理过期残影
  for (const [ip, ghost] of ghostNodes.entries()) {
    if (ghost.until <= now) ghostNodes.delete(ip)
  }

  // 画离线的残影节点（虚线连线 + 红色淡出）
  for (const ghost of ghostNodes.values()) {
    const alpha = Math.max(0, (ghost.until - now) / GHOST_MS)
    ctx.save()
    ctx.globalAlpha = alpha * 0.75
    ctx.beginPath()
    ctx.moveTo(centerX, centerY)
    ctx.lineTo(ghost.x, ghost.y)
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.55)'
    ctx.setLineDash([5, 5])
    ctx.lineWidth = 1.4
    ctx.stroke()
    ctx.setLineDash([])

    drawNodeShape(ctx, ghost.role, ghost.x, ghost.y, 17)
    ctx.fillStyle = 'rgba(239, 68, 68, 0.18)'
    ctx.fill()
    ctx.strokeStyle = '#ef4444'
    ctx.lineWidth = 1.6
    ctx.stroke()

    ctx.fillStyle = '#fca5a5'
    ctx.font = '11px ui-monospace, Consolas, monospace'
    ctx.textAlign = 'center'
    ctx.fillText(`${ghost.ip} 已断开`, ghost.x, ghost.y + 32)
    ctx.restore()
  }

  // 画当前节点到中继的连线
  for (const node of lastLayout.values()) {
    const isSelf = node.ip === selfIp.value
    ctx.beginPath()
    ctx.moveTo(centerX, centerY)
    ctx.lineTo(node.x, node.y)
    ctx.strokeStyle = isSelf
      ? 'rgba(56, 189, 248, 0.6)'
      : node.role === 'server'
        ? 'rgba(129, 140, 248, 0.45)'
        : node.role === 'agent'
          ? 'rgba(192, 132, 252, 0.45)'
          : 'rgba(148, 163, 184, 0.32)'
    ctx.lineWidth = isSelf ? 2 : 1.4
    ctx.stroke()
  }

  // 绘制移动中的包
  for (let i = activePackets.length - 1; i >= 0; i -= 1) {
    const p = activePackets[i]
    const elapsed = now - p.start
    if (elapsed < 0) continue
    const progress = elapsed / p.duration
    if (progress >= 1) {
      activePackets.splice(i, 1)
      continue
    }

    let x
    let y
    if (p.twoHop) {
      if (progress < 0.5) {
        const t = progress * 2
        x = p.fromX + (p.midX - p.fromX) * t
        y = p.fromY + (p.midY - p.fromY) * t
      } else {
        const t = (progress - 0.5) * 2
        x = p.midX + (p.toX - p.midX) * t
        y = p.midY + (p.toY - p.midY) * t
      }
    } else {
      x = p.fromX + (p.toX - p.fromX) * progress
      y = p.fromY + (p.toY - p.fromY) * progress
    }

    // ICMP 带有脉冲尾迹，更醒目
    if (p.category === 'icmp') {
      const pulse = 1 + Math.sin(progress * Math.PI * 6) * 0.25
      ctx.beginPath()
      ctx.arc(x, y, p.radius * 2.1 * pulse, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(239, 68, 68, 0.24)'
      ctx.fill()
    }

    ctx.beginPath()
    ctx.arc(x, y, p.radius, 0, Math.PI * 2)
    ctx.fillStyle = p.color
    ctx.fill()
    ctx.strokeStyle = '#0b1120'
    ctx.lineWidth = 1
    ctx.stroke()

    if (p.category === 'icmp' || p.category === 'syn' || p.category === 'fin' || p.category === 'rst') {
      ctx.fillStyle = p.color
      ctx.font = '600 10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.fillText(p.tag, x, y - p.radius - 5)
    }
  }

  // 绘制中心中继（六边形）
  const activeDrops = []
  for (let i = dropFlashes.length - 1; i >= 0; i -= 1) {
    const f = dropFlashes[i]
    const elapsed = now - f.start
    if (elapsed >= f.duration) {
      dropFlashes.splice(i, 1)
    } else if (elapsed >= 0) {
      activeDrops.push({ ...f, progress: elapsed / f.duration })
    }
  }

  const flashing = activeDrops.length > 0
  if (flashing) {
    const latest = activeDrops[activeDrops.length - 1]
    const ringRadius = 30 + latest.progress * 30
    const alpha = Math.max(0, 1 - latest.progress)
    ctx.beginPath()
    ctx.arc(centerX, centerY, ringRadius, 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(244, 63, 94, ${alpha.toFixed(2)})`
    ctx.lineWidth = 2.6
    ctx.stroke()
  }

  drawHexagon(ctx, centerX, centerY, 29)
  ctx.fillStyle = flashing ? 'rgba(244, 63, 94, 0.28)' : '#1e293b'
  ctx.fill()
  ctx.strokeStyle = flashing ? '#f43f5e' : '#38bdf8'
  ctx.lineWidth = flashing ? 2.6 : 2
  ctx.stroke()

  ctx.fillStyle = '#f8fafc'
  ctx.font = '600 12px "Segoe UI", "Microsoft YaHei UI", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('中继', centerX, centerY - 5)
  ctx.fillStyle = '#94a3b8'
  ctx.font = '10px ui-monospace, Consolas, monospace'
  ctx.fillText(GATEWAY_IP, centerX, centerY + 9)

  // 若有被丢弃的包，在中继上方醒目标注原因
  if (flashing) {
    const latest = activeDrops[activeDrops.length - 1]
    const label = `DROP: ${latest.reason}`
    ctx.font = '600 11px ui-monospace, Consolas, monospace'
    const textW = ctx.measureText(label).width
    const boxW = textW + 14
    const boxH = 20
    const boxY = centerY - 46 - latest.progress * 12
    ctx.save()
    ctx.globalAlpha = Math.max(0.15, 1 - latest.progress * 0.85)
    drawRoundedRect(ctx, centerX, boxY, boxW, boxH, 5)
    ctx.fillStyle = 'rgba(136, 19, 55, 0.92)'
    ctx.fill()
    ctx.strokeStyle = '#fb7185'
    ctx.lineWidth = 1.2
    ctx.stroke()
    ctx.fillStyle = '#ffe4e6'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, centerX, boxY)
    ctx.restore()
  }

  // 绘制外围各节点
  for (const node of lastLayout.values()) {
    const isSelf = node.ip === selfIp.value
    const radius = node.role === 'server' ? 20 : 17

    if (isSelf) {
      const glow = 24 + Math.sin(now / 360) * 3
      ctx.beginPath()
      ctx.arc(node.x, node.y, glow, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)'
      ctx.lineWidth = 2
      ctx.stroke()
    }

    drawNodeShape(ctx, node.role, node.x, node.y, radius)
    if (isSelf) {
      ctx.fillStyle = 'rgba(14, 116, 144, 0.45)'
      ctx.strokeStyle = '#38bdf8'
    } else if (node.role === 'server') {
      ctx.fillStyle = 'rgba(67, 56, 202, 0.35)'
      ctx.strokeStyle = '#818cf8'
    } else if (node.role === 'agent') {
      ctx.fillStyle = 'rgba(126, 34, 206, 0.35)'
      ctx.strokeStyle = '#c084fc'
    } else {
      ctx.fillStyle = 'rgba(30, 41, 59, 0.88)'
      ctx.strokeStyle = '#94a3b8'
    }
    ctx.fill()
    ctx.lineWidth = isSelf ? 2.4 : 1.7
    ctx.stroke()

    // 节点内符号
    ctx.fillStyle = '#f8fafc'
    ctx.font = '600 12px "Segoe UI", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const glyph = node.role === 'server' ? 'S' : node.role === 'agent' ? 'A' : isSelf ? '我' : 'B'
    ctx.fillText(glyph, node.x, node.y)

    // 节点名称与 IP 标签
    const labelY = node.y + (node.y < centerY ? -radius - 20 : radius + 16)
    ctx.fillStyle = isSelf ? '#7dd3fc' : '#e2e8f0'
    ctx.font = '600 12px "Segoe UI", "Microsoft YaHei UI", sans-serif'
    ctx.fillText(isSelf ? `${node.displayName}（本机）` : node.displayName, node.x, labelY)
    ctx.fillStyle = '#94a3b8'
    ctx.font = '11px ui-monospace, Consolas, monospace'
    ctx.fillText(node.ip, node.x, labelY + 14)
  }

  ctx.restore()
}

function tick(now) {
  rafId = 0
  if (isPaused) return
  drawFrame(now)
  rafId = requestAnimationFrame(tick)
}

function syncLoop() {
  const shouldPause = document.hidden || !isActive.value
  isPaused = shouldPause
  if (shouldPause) {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
  } else {
    resizeCanvas()
    if (!rafId) rafId = requestAnimationFrame(tick)
  }
}

function onVisibilityChange() {
  syncLoop()
}

watch(isActive, () => {
  syncLoop()
})

onMounted(() => {
  connectStream()
  resizeCanvas()
  if (typeof ResizeObserver !== 'undefined' && stageEl.value) {
    resizeObserver = new ResizeObserver(() => {
      resizeCanvas()
      if (!isPaused) drawFrame(performance.now())
    })
    resizeObserver.observe(stageEl.value)
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  rateTimer = setInterval(updatePps, 250)
  syncLoop()
})

onUnmounted(() => {
  disconnectStream()
  if (rafId) cancelAnimationFrame(rafId)
  if (resizeObserver) resizeObserver.disconnect()
  if (rateTimer) clearInterval(rateTimer)
  document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>

<template>
  <section class="overlay-view" aria-label="覆盖网络实时拓扑">
    <header class="overlay-header">
      <div class="overlay-heading">
        <span class="overlay-mark" aria-hidden="true">◎</span>
        <div>
          <h1>覆盖网络实时拓扑</h1>
          <p class="overlay-sub">
            网段 {{ network }} · 节点 {{ nodes.length }} · 本机 {{ selfIp || '未分配' }}
          </p>
        </div>
      </div>
      <div class="overlay-status">
        <span class="stream-badge" :class="streamState">
          <span class="stream-dot" aria-hidden="true"></span>
          {{ streamState === 'open' ? 'SSE 实时流已连接' : streamState === 'connecting' ? '正在连接 SSE…' : 'SSE 已断开' }}
        </span>
      </div>
    </header>

    <div class="overlay-body">
      <div class="overlay-canvas-pane">
        <div ref="stageEl" class="overlay-stage">
          <canvas ref="canvasEl" class="overlay-canvas" aria-label="覆盖网络节点与数据包动画"></canvas>
        </div>

        <footer class="overlay-legend" aria-label="图例">
          <div class="legend-group">
            <span v-for="item in PACKET_LEGEND" :key="item.key" class="legend-item">
              <span class="legend-swatch" :style="{ background: item.color }"></span>
              {{ item.label }}
            </span>
          </div>
          <div class="legend-group shapes">
            <span class="legend-item"><span class="shape-icon shape-hex"></span>中继</span>
            <span class="legend-item"><span class="shape-icon shape-rect"></span>服务端</span>
            <span class="legend-item"><span class="shape-icon shape-diamond"></span>Agent 节点</span>
            <span class="legend-item"><span class="shape-icon shape-circle"></span>浏览器</span>
          </div>
        </footer>
      </div>

      <aside class="overlay-sidebar" aria-label="统计与节点列表">
        <div class="stat-cards">
          <div class="stat-card">
            <div class="stat-label">每秒包数</div>
            <div class="stat-value accent">{{ pps }}</div>
            <div class="stat-unit">pkt/s</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">已转发</div>
            <div class="stat-value">{{ stats.forwarded }}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">ICMP</div>
            <div class="stat-value danger">{{ stats.icmp }}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">丢弃合计</div>
            <div class="stat-value warn">{{ totalDropped }}</div>
          </div>
        </div>

        <section class="side-block">
          <h2>丢弃分类</h2>
          <ul class="drop-list">
            <li v-for="item in DROP_REASONS" :key="item.key">
              <span class="drop-name">{{ item.label }}</span>
              <span class="drop-count" :class="{ nonzero: stats.dropped[item.key] > 0 }">
                {{ stats.dropped[item.key] }}
              </span>
            </li>
          </ul>
          <p v-if="overflowTotal > 0" class="overflow-note">
            限流省略展示的包：{{ overflowTotal }}（每 100ms 最多展示 200 个）
          </p>
        </section>

        <section class="side-block">
          <h2>在线节点 ({{ sortedNodes.length }})</h2>
          <ul class="node-list">
            <li v-for="node in sortedNodes" :key="node.ip" :class="{ self: node.isSelf }">
              <span class="node-role" :class="node.role">
                {{ node.role === 'server' ? '服务端' : node.role === 'agent' ? 'Agent' : '浏览器' }}
              </span>
              <span class="node-title">
                {{ node.displayName }}<em v-if="node.isSelf"> · 本机</em>
              </span>
              <span class="node-ip-tag">{{ node.ip }}</span>
            </li>
          </ul>
        </section>

        <section v-if="recentEvents.length" class="side-block">
          <h2>近期异常 / 事件</h2>
          <ul class="event-list">
            <li v-for="ev in recentEvents" :key="ev.id">
              <span class="event-dot" :style="{ background: ev.color }"></span>
              <span class="event-text">{{ ev.text }}</span>
            </li>
          </ul>
        </section>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.overlay-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: #0b1120;
  color: #e2e8f0;
}

.overlay-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: #0f172a;
}

.overlay-heading {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.overlay-mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: rgba(56, 189, 248, 0.14);
  border: 1px solid rgba(56, 189, 248, 0.4);
  color: #38bdf8;
  font-size: 16px;
}

.overlay-heading h1 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #f8fafc;
}

.overlay-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: #94a3b8;
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
}

.stream-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: rgba(30, 41, 59, 0.7);
  color: #cbd5e1;
}

.stream-badge.open {
  border-color: rgba(34, 197, 94, 0.45);
  color: #86efac;
}

.stream-badge.error {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fca5a5;
}

.stream-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.overlay-body {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 290px;
  min-height: 0;
  overflow: hidden;
}

.overlay-canvas-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.overlay-stage {
  flex: 1;
  position: relative;
  min-height: 280px;
  overflow: hidden;
}

.overlay-canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.overlay-legend {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 18px;
  padding: 10px 16px;
  border-top: 1px solid rgba(148, 163, 184, 0.15);
  background: #0f172a;
  font-size: 12px;
  color: #cbd5e1;
}

.legend-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.legend-swatch {
  width: 9px;
  height: 9px;
  border-radius: 50%;
}

.shape-icon {
  display: inline-block;
  width: 10px;
  height: 10px;
  border: 1.5px solid #94a3b8;
}

.shape-hex {
  border-color: #38bdf8;
  clip-path: polygon(25% 5%, 75% 5%, 100% 50%, 75% 95%, 25% 95%, 0 50%);
  background: rgba(56, 189, 248, 0.35);
  border: 0;
}

.shape-rect {
  border-color: #818cf8;
  border-radius: 2px;
}

.shape-diamond {
  border-color: #c084fc;
  transform: rotate(45deg) scale(0.8);
}

.shape-circle {
  border-radius: 50%;
}

.overlay-sidebar {
  border-left: 1px solid rgba(148, 163, 184, 0.16);
  background: #0f172a;
  padding: 14px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.stat-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.stat-card {
  background: rgba(30, 41, 59, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.15);
  border-radius: 8px;
  padding: 10px;
}

.stat-label {
  font-size: 11px;
  color: #94a3b8;
}

.stat-value {
  margin-top: 4px;
  font-size: 20px;
  font-weight: 700;
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  color: #f8fafc;
}

.stat-value.accent { color: #38bdf8; }
.stat-value.danger { color: #f87171; }
.stat-value.warn { color: #fbbf24; }

.stat-unit {
  font-size: 10px;
  color: #64748b;
}

.side-block h2 {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: #94a3b8;
  letter-spacing: 0.03em;
}

.drop-list,
.node-list,
.event-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.drop-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(30, 41, 59, 0.45);
}

.drop-name {
  color: #cbd5e1;
}

.drop-count {
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  color: #64748b;
  font-weight: 600;
}

.drop-count.nonzero {
  color: #fb7185;
}

.overflow-note {
  margin: 8px 0 0;
  font-size: 11px;
  color: #fbbf24;
}

.node-list li {
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(30, 41, 59, 0.45);
  border: 1px solid transparent;
  font-size: 12px;
}

.node-list li.self {
  border-color: rgba(56, 189, 248, 0.45);
  background: rgba(14, 116, 144, 0.22);
}

.node-role {
  font-size: 10px;
  padding: 2px 5px;
  border-radius: 4px;
  background: rgba(148, 163, 184, 0.2);
  color: #cbd5e1;
}

.node-role.server { background: rgba(99, 102, 241, 0.25); color: #a5b4fc; }
.node-role.agent { background: rgba(168, 85, 247, 0.25); color: #d8b4fe; }

.node-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #e2e8f0;
}

.node-title em {
  font-style: normal;
  color: #38bdf8;
}

.node-ip-tag {
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  font-size: 11px;
  color: #94a3b8;
}

.event-list li {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11px;
  color: #cbd5e1;
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
}

.event-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.event-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 900px) {
  .overlay-body {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(260px, 1fr) auto;
    overflow-y: auto;
  }

  .overlay-sidebar {
    border-left: 0;
    border-top: 1px solid rgba(148, 163, 184, 0.16);
    overflow-y: visible;
  }
}
</style>
