// Agent 节点注册表（分布式自发现 Agent OS 核心）。
//
// 节点以所有者账号接入（node:attach），声明自己提供的工具（MCP 格式：{ name, description, inputSchema }）
// 以及可选的 capabilities、meta、heartbeatIntervalMs。运行期间节点可通过 node:heartbeat 上报实时指标
// 与心跳；若叶睦可通过 discover_nodes / list_nodes 与 call_node_tool（支持精确节点名或按 capability 路由）
// 调用。安全边界：严格保持所有者隔离，只能发现和调用自己名下的节点。

import { randomUUID } from 'node:crypto'
import { ChatError } from './chat-error.js'

const NODE_NAME = /^[A-Za-z0-9][\w.-]{0,31}$/
const TOOL_NAME = /^[a-z][a-z0-9_]{0,40}$/
const CAPABILITY_NAME = /^[a-z0-9][a-z0-9_.-]{0,31}$/
const MAX_TOOLS = 32
const MAX_CAPABILITIES = 32
const MAX_RESULT_CHARS = 16_000
const CALL_TIMEOUT = 20_000
const DEFAULT_HEARTBEAT_MS = 15_000
const MIN_HEARTBEAT_MS = 1_000
const MAX_HEARTBEAT_MS = 300_000

function validateTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0 || tools.length > MAX_TOOLS) {
    throw new ChatError('INVALID_NODE', `节点须声明 1–${MAX_TOOLS} 个工具。`)
  }
  const names = new Set()
  return tools.map((tool) => {
    const name = tool?.name
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || names.has(name)) {
      throw new ChatError('INVALID_NODE', '工具名须为小写字母开头的唯一标识符。')
    }
    names.add(name)
    const schema = tool.inputSchema ?? { type: 'object', properties: {} }
    if (typeof schema !== 'object' || schema === null || schema.type !== 'object') {
      throw new ChatError('INVALID_NODE', `工具 ${name} 的 inputSchema 须为 object 类型的 JSON Schema。`)
    }
    return { name, description: String(tool.description ?? '').slice(0, 300), inputSchema: schema }
  })
}

function sanitizeCapabilities(capabilities) {
  if (capabilities == null) return []
  if (!Array.isArray(capabilities)) {
    throw new ChatError('INVALID_NODE', 'capabilities 须为字符串数组。')
  }
  const seen = new Set()
  const result = []
  for (const raw of capabilities) {
    if (typeof raw !== 'string') continue
    const cap = raw.trim().toLowerCase()
    if (!cap || !CAPABILITY_NAME.test(cap) || seen.has(cap)) continue
    seen.add(cap)
    result.push(cap)
    if (result.length >= MAX_CAPABILITIES) break
  }
  return result
}

function sanitizeScalar(value, maxLen = 120) {
  if (typeof value === 'string') return value.slice(0, maxLen)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return undefined
}

function sanitizeMeta(meta) {
  if (meta == null) return {}
  if (typeof meta !== 'object' || Array.isArray(meta)) {
    throw new ChatError('INVALID_NODE', 'meta 须为对象。')
  }
  const out = {}
  const entries = Object.entries(meta).slice(0, 24)
  for (const [rawKey, value] of entries) {
    const key = String(rawKey).slice(0, 40)
    if (!key) continue
    if (Array.isArray(value)) {
      out[key] = value.slice(0, 16).map((item) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const obj = {}
          for (const [k, v] of Object.entries(item).slice(0, 12)) {
            const s = sanitizeScalar(v, 100)
            if (s !== undefined) obj[String(k).slice(0, 32)] = s
          }
          return obj
        }
        return sanitizeScalar(item, 100)
      }).filter((item) => item !== undefined)
      continue
    }
    const scalar = sanitizeScalar(value, 160)
    if (scalar !== undefined) out[key] = scalar
  }
  return out
}

function sanitizeMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return {}
  const out = {}
  for (const [rawKey, value] of Object.entries(metrics).slice(0, 24)) {
    const key = String(rawKey).slice(0, 40)
    if (!key) continue
    if (Array.isArray(value)) {
      const nums = value.slice(0, 8).filter((n) => typeof n === 'number' && Number.isFinite(n))
      if (nums.length) out[key] = nums
      continue
    }
    const scalar = sanitizeScalar(value, 120)
    if (scalar !== undefined) out[key] = scalar
  }
  return out
}

function sanitizeHeartbeatInterval(value) {
  if (value == null) return DEFAULT_HEARTBEAT_MS
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_HEARTBEAT_MS
  return Math.min(Math.max(Math.round(num), MIN_HEARTBEAT_MS), MAX_HEARTBEAT_MS)
}

export function createAgentNodes({ onChange = () => {}, now = () => Date.now() } = {}) {
  const nodes = new Map()
  const bySession = new Map()

  function computeStatus(node) {
    const threshold = Math.max(node.heartbeatIntervalMs * 2.5, 30_000)
    return (now() - node.lastSeenMs) > threshold ? 'stale' : 'online'
  }

  function summary(node) {
    return {
      id: node.id,
      name: node.name,
      ip: node.ip,
      since: node.since,
      tools: node.tools,
      capabilities: [...node.capabilities],
      meta: { ...node.meta },
      heartbeatIntervalMs: node.heartbeatIntervalMs,
      lastSeen: node.lastSeen,
      metrics: { ...node.metrics },
      status: computeStatus(node),
    }
  }

  function list(ownerId) {
    return [...nodes.values()].filter((node) => node.ownerId === ownerId).map(summary)
  }

  function listCapabilities(ownerId) {
    const caps = new Map()
    for (const node of nodes.values()) {
      if (node.ownerId !== ownerId) continue
      const status = computeStatus(node)
      for (const cap of node.capabilities) {
        let entry = caps.get(cap)
        if (!entry) {
          entry = { capability: cap, nodes: [], onlineCount: 0 }
          caps.set(cap, entry)
        }
        entry.nodes.push(node.name)
        if (status === 'online') entry.onlineCount += 1
      }
    }
    return [...caps.values()].sort((a, b) => a.capability.localeCompare(b.capability))
  }

  function scoreNode(node) {
    const status = computeStatus(node)
    const statusScore = status === 'online' ? 0 : 10_000
    const load = Array.isArray(node.metrics?.load)
      ? Number(node.metrics.load[0] ?? 0)
      : (typeof node.metrics?.load === 'number' ? node.metrics.load : 0)
    const gpuUtil = typeof node.metrics?.gpuUtil === 'number' ? node.metrics.gpuUtil / 100 : 0
    const activeJobs = typeof node.metrics?.activeJobs === 'number' ? node.metrics.activeJobs * 0.5 : 0
    const inFlight = node.calls.size * 2
    return statusScore + load + gpuUtil + activeJobs + inFlight
  }

  function findByCapability(ownerId, capability, { tool = null } = {}) {
    if (typeof capability !== 'string' || !capability.trim()) return []
    const needle = capability.trim().toLowerCase()
    const matched = [...nodes.values()].filter((node) => {
      if (node.ownerId !== ownerId) return false
      if (!node.capabilities.includes(needle)) return false
      if (tool && !node.tools.some((item) => item.name === tool)) return false
      return true
    })
    matched.sort((a, b) => {
      const diff = scoreNode(a) - scoreNode(b)
      if (diff !== 0) return diff
      return b.lastSeenMs - a.lastSeenMs
    })
    return matched.map(summary)
  }

  function remove(node, reason) {
    nodes.delete(node.id)
    bySession.delete(node.session)
    for (const pending of node.calls.values()) pending.reject(new ChatError('NODE_OFFLINE', reason))
    node.calls.clear()
    onChange(node.ownerId)
  }

  function invokeNode(node, tool, args, { signal } = {}) {
    if (!node.tools.some((item) => item.name === tool)) {
      throw new ChatError('TOOL_NOT_FOUND', `节点 ${node.name} 没有声明工具 ${tool}。`)
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new ChatError('INVALID_ARGUMENTS', 'arguments 须为对象。')
    }
    const callId = randomUUID()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        node.calls.delete(callId)
      }
      const onAbort = () => {
        cleanup()
        reject(signal.reason)
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new ChatError('NODE_TIMEOUT', `节点 ${node.name} 在 ${CALL_TIMEOUT / 1000} 秒内没有返回结果。`))
      }, CALL_TIMEOUT)
      signal?.addEventListener('abort', onAbort, { once: true })
      node.calls.set(callId, {
        resolve: (value) => { cleanup(); resolve(value) },
        reject: (error) => { cleanup(); reject(error) },
      })
      node.session.send({ type: 'node:call', callId, tool, arguments: args })
    })
  }

  return {
    list,
    listCapabilities,
    findByCapability,

    attach(session, owner, payload) {
      if (bySession.has(session)) throw new ChatError('ALREADY_ATTACHED', '当前连接已经注册为节点。')
      const name = payload?.name
      if (typeof name !== 'string' || !NODE_NAME.test(name)) {
        throw new ChatError('INVALID_NODE', '节点名使用 1–32 位字母、数字、点、下划线或连字符。')
      }
      if ([...nodes.values()].some((node) => node.ownerId === owner.id && node.name === name)) {
        throw new ChatError('NODE_EXISTS', `${owner.name} 名下已有同名节点 ${name}。`)
      }
      const ts = now()
      const iso = new Date(ts).toISOString()
      const node = {
        id: randomUUID(),
        name,
        ownerId: owner.id,
        ip: session.address ?? null,
        since: iso,
        lastSeenMs: ts,
        lastSeen: iso,
        heartbeatIntervalMs: sanitizeHeartbeatInterval(payload?.heartbeatIntervalMs),
        capabilities: sanitizeCapabilities(payload?.capabilities),
        meta: sanitizeMeta(payload?.meta),
        metrics: sanitizeMetrics(payload?.metrics),
        tools: validateTools(payload.tools),
        session,
        calls: new Map(),
      }
      nodes.set(node.id, node)
      bySession.set(session, node)
      onChange(owner.id)
      return summary(node)
    },

    heartbeat(session, payload = {}) {
      const node = bySession.get(session)
      if (!node) throw new ChatError('NOT_A_NODE', '当前连接不是 Agent 节点。')
      const ts = now()
      node.lastSeenMs = ts
      node.lastSeen = new Date(ts).toISOString()
      if (payload?.metrics && typeof payload.metrics === 'object') {
        node.metrics = { ...node.metrics, ...sanitizeMetrics(payload.metrics) }
      }
      if (Array.isArray(payload?.capabilities)) {
        node.capabilities = sanitizeCapabilities(payload.capabilities)
      }
      if (payload?.meta && typeof payload.meta === 'object') {
        node.meta = { ...node.meta, ...sanitizeMeta(payload.meta) }
      }
      onChange(node.ownerId)
      return summary(node)
    },

    detach(session) {
      const node = bySession.get(session)
      if (node) remove(node, `节点 ${node.name} 已离线。`)
    },

    isNode(session) {
      return bySession.has(session)
    },

    /** 以 ownerId 的身份调用其名下节点的工具，返回节点给出的结果。 */
    call(ownerId, nodeName, tool, args = {}, { signal } = {}) {
      const node = [...nodes.values()].find((item) => item.ownerId === ownerId && (item.name === nodeName || item.id === nodeName))
      if (!node) {
        const names = list(ownerId).map((item) => item.name)
        throw new ChatError('NODE_NOT_FOUND', names.length ? `找不到节点 ${nodeName}，可用节点：${names.join('、')}。` : '你名下没有在线的 Agent 节点。')
      }
      return invokeNode(node, tool, args, { signal })
    },

    /** 按 capability 自动路由到 ownerId 名下最健康的匹配节点执行工具。 */
    async callByCapability(ownerId, capability, tool, args = {}, { signal } = {}) {
      const candidates = findByCapability(ownerId, capability, { tool })
      if (!candidates.length) {
        throw new ChatError('NODE_NOT_FOUND', `找不到具备能力 ${capability} 且提供工具 ${tool} 的在线节点。`)
      }
      const chosen = candidates[0]
      const result = await this.call(ownerId, chosen.name, tool, args, { signal })
      return { node: chosen.name, result }
    },

    result(session, payload) {
      const node = bySession.get(session)
      const pending = node?.calls.get(payload?.callId)
      if (!pending) return
      if (payload.ok) {
        let text = JSON.stringify(payload.result ?? null)
        if (text.length > MAX_RESULT_CHARS) text = JSON.stringify({ truncated: true, preview: text.slice(0, MAX_RESULT_CHARS) })
        pending.resolve(JSON.parse(text))
      } else {
        pending.reject(new ChatError('NODE_TOOL_ERROR', String(payload.error ?? '节点执行失败。').slice(0, 300)))
      }
    },
  }
}
