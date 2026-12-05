// 覆盖网络拓扑视图的纯逻辑辅助函数：节点分类、包颜色映射、丢弃原因中文名、布局与坐标计算。

export const GATEWAY_IP = '10.0.0.1'
export const SERVER_IP = '10.0.0.2'

export const DROP_REASONS = [
  { key: 'malformed', label: '格式错误 (malformed)' },
  { key: 'checksum', label: '校验和错 (checksum)' },
  { key: 'spoofed', label: '源地址伪造 (spoofed)' },
  { key: 'ttl', label: 'TTL 耗尽 (ttl)' },
  { key: 'unreachable', label: '目的不可达 (unreachable)' },
]

export const DROP_REASON_SHORT = {
  malformed: 'malformed',
  checksum: 'checksum',
  spoofed: 'spoofed',
  ttl: 'ttl',
  unreachable: 'unreachable',
}

export const PACKET_INKS = {
  syn: '--success',
  data: '--accent',
  ack: '--muted',
  fin: '--amber',
  rst: '--danger',
  icmp: '--danger',
  drop: '--danger',
}

export const PACKET_COLORS = Object.fromEntries(
  Object.entries(PACKET_INKS).map(([category, ink]) => [category, `var(${ink})`]),
)

export const PACKET_LEGEND = [
  { key: 'syn', label: 'SYN', color: PACKET_COLORS.syn },
  { key: 'data', label: '数据段', color: PACKET_COLORS.data },
  { key: 'ack', label: '纯 ACK', color: PACKET_COLORS.ack },
  { key: 'fin', label: 'FIN', color: PACKET_COLORS.fin },
  { key: 'rst', label: 'RST / ICMP', color: PACKET_COLORS.rst },
  { key: 'drop', label: '中继丢弃', color: PACKET_COLORS.drop },
]

/**
 * 节点类型：server（服务端）、agent（Agent 节点）、browser（浏览器客户端）。
 */
export function classifyNode(node) {
  if (node.ip === SERVER_IP || node.kind === 'local' || node.label === 'chat-server') return 'server'
  if (typeof node.label === 'string' && node.label.startsWith('agent:')) return 'agent'
  return 'browser'
}

export function formatNodeLabel(node) {
  const role = classifyNode(node)
  if (role === 'server') return '聊天服务端'
  if (role === 'agent') return node.label.slice('agent:'.length) || 'Agent'
  return node.label || '浏览器'
}

/**
 * 包分类与颜色：
 *   - drop → 中继处闪烁并标注原因
 *   - icmp / RST → 红色
 *   - SYN → 绿色
 *   - FIN → 橙色
 *   - payload > 0 → 蓝色（带数据段）
 *   - 纯 ACK → 灰色
 */
export function classifyPacket(packet) {
  if (packet.kind === 'drop') {
    return { category: 'drop', color: PACKET_COLORS.drop, tag: packet.reason || 'drop' }
  }
  if (packet.kind === 'icmp' || packet.protocol === 'icmp') {
    return { category: 'icmp', color: PACKET_COLORS.icmp, tag: 'ICMP' }
  }
  const flags = packet.flags ?? ''
  if (flags.includes('R')) return { category: 'rst', color: PACKET_COLORS.rst, tag: 'RST' }
  if (flags.includes('S')) return { category: 'syn', color: PACKET_COLORS.syn, tag: flags.includes('A') ? 'SYN-ACK' : 'SYN' }
  if (flags.includes('F')) return { category: 'fin', color: PACKET_COLORS.fin, tag: 'FIN' }
  if ((packet.payload ?? 0) > 0) return { category: 'data', color: PACKET_COLORS.data, tag: `${packet.payload}B` }
  return { category: 'ack', color: PACKET_COLORS.ack, tag: 'ACK' }
}

/**
 * 计算环绕中继的节点布局（服务端固定在顶部 -90°，其余节点均匀分布）。
 */
export function layoutNodes(nodes, cx, cy, radius) {
  const sorted = [...nodes].sort((a, b) => {
    const ra = classifyNode(a) === 'server' ? 0 : 1
    const rb = classifyNode(b) === 'server' ? 0 : 1
    if (ra !== rb) return ra - rb
    return a.ip.localeCompare(b.ip, undefined, { numeric: true })
  })
  const count = sorted.length
  const map = new Map()
  sorted.forEach((node, index) => {
    const angle = -Math.PI / 2 + (count > 0 ? (index * Math.PI * 2) / count : 0)
    map.set(node.ip, {
      ...node,
      role: classifyNode(node),
      displayName: formatNodeLabel(node),
      angle,
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
    })
  })
  return map
}
