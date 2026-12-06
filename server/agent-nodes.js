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
const MAX_CONFIRMATION_MS = 120_000

export function hasConfirmationToken(args) {
  return Boolean(args?.token || args?.confirm_token)
}
const DEFAULT_HEARTBEAT_MS = 20_000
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
    const annotations = typeof tool.annotations?.readOnlyHint === 'boolean'
      ? { readOnlyHint: tool.annotations.readOnlyHint } : undefined
    return { name, ...(annotations && { annotations }), description: String(tool.description ?? '').slice(0, 300), inputSchema: schema }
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

const READ_TOOLS = new Set([
  'tailscale_status', 'system_status', 'slurm_cluster_status', 'h100_ondemand_status',
  'alphaxiv_search', 'hf_search_models', 'pnp_list', 'list_local_skills', 'list_jobs', 'list_services',
])

function readKey(tool, args, tools) {
  const definition = tools.find(t => t.name === tool)
  const properties = definition?.inputSchema.properties
  if (!(definition?.annotations?.readOnlyHint ?? READ_TOOLS.has(tool)) || hasConfirmationToken(args)
    || properties?.token || properties?.confirm_token) return null
  return JSON.stringify([tool, args], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
}

export function createAgentNodes({ onChange = () => {}, now = Date.now, random = Math.random, cacheTtlMs = 10_000 } = {}) {
  const nodes = new Map()
  const bySession = new Map()
  const confirmations = new Map()

  function computeStatus(node) {
    if (!node.session) return 'dormant'
    const threshold = Math.max(node.maxHeartbeatMs * 2.5, 30_000)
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
      mode: node.mode,
      maxHeartbeatMs: node.maxHeartbeatMs,
      callDurationEwmaMs: node.ewma,
      inflightCalls: node.calls.size,
      circuitState: circuitState(node),
      cacheStats: { ...node.stats },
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

  function circuitState(node) {
    if (node.openUntil === null) return 'closed'
    return now() < node.openUntil ? 'open' : 'half-open'
  }

  function priority(node) {
    if (!node.session) return 3
    if (circuitState(node) === 'open' || node.probe) return 2
    return computeStatus(node) === 'online' ? 0 : 1
  }

  function score(node) {
    const { load, gpuUtil = 0, activeJobs = 0 } = node.metrics
    return (node.ewma ?? 20) * (1 + node.calls.size) + Number((Array.isArray(load) ? load[0] : load) || 0)
      + Number(gpuUtil) / 100 + Number(activeJobs) * 0.5
  }

  function candidates(ownerId, capability, tool) {
    const cap = typeof capability === 'string' ? capability.trim().toLowerCase() : ''
    return [...nodes.values()].filter(n => n.ownerId === ownerId && (capability === null || n.capabilities.includes(cap))
      && (!tool || n.tools.some(t => t.name === tool)))
  }

  function compare(a, b) {
    return priority(a) - priority(b) || score(a) - score(b) || b.lastSeenMs - a.lastSeenMs
  }

  function findByCapability(ownerId, capability, { tool } = {}) {
    return candidates(ownerId, capability, tool).sort(compare).map(summary)
  }

  function register(session, ownerId, spec) {
    if (session && bySession.has(session)) throw new ChatError('ALREADY_ATTACHED', '当前连接已经注册为节点。')
    const name = spec?.name
    if (typeof name !== 'string' || !NODE_NAME.test(name)) throw new ChatError('INVALID_NODE', '节点名称无效。')
    const old = [...nodes.values()].find(n => n.name === name && n.ownerId === ownerId)
    if (old?.session) throw new ChatError('NODE_EXISTS', `已有同名节点 ${name}。`)
    const mode = session ? (spec.mode ?? spec.meta?.mode ?? old?.mode ?? 'always-on') : 'on-demand'
    if (!['on-demand', 'always-on'].includes(mode)) throw new ChatError('INVALID_NODE', '节点模式无效。')
    const ts = now()
    const iso = new Date(ts).toISOString()
    const heartbeatIntervalMs = sanitizeHeartbeatInterval(spec.heartbeatIntervalMs)
    const node = {
      id: old?.id ?? randomUUID(), name, ownerId, session, mode,
      ip: session?.address ?? null, since: iso, lastSeen: session ? iso : null, lastSeenMs: ts,
      heartbeatIntervalMs, maxHeartbeatMs: Math.max(heartbeatIntervalMs, sanitizeHeartbeatInterval(spec.maxHeartbeatMs ?? heartbeatIntervalMs)),
      tools: !session && !spec.tools?.length ? [] : validateTools(spec.tools),
      capabilities: sanitizeCapabilities(spec.capabilities), meta: { ...sanitizeMeta(spec.meta), mode },
      metrics: sanitizeMetrics(spec.metrics), calls: new Map(), flights: new Map(), cache: new Map(), tokens: new Map(),
      stats: { hits: 0, misses: 0, coalesced: 0 }, generation: 0,
      ewma: null, failures: 0, openUntil: null, probe: null, circuitEpoch: 0,
    }
    nodes.set(node.id, node)
    if (session) bySession.set(session, node)
    onChange(ownerId)
    return summary(node)
  }

  function validateArgs(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ChatError('INVALID_ARGUMENTS', 'arguments 须为对象。')
  }

  function invoke(node, tool, args, { signal, timeoutMs = CALL_TIMEOUT } = {}) {
    validateArgs(args)
    signal?.throwIfAborted()
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new ChatError('INVALID_ARGUMENTS', 'timeoutMs 须为 1 至 300000 的整数。')
    }
    if (!node.session) throw new ChatError('NODE_OFFLINE', `节点 ${node.name} 已休眠。`)
    if (!node.tools.some(t => t.name === tool)) throw new ChatError('TOOL_NOT_FOUND', `节点 ${node.name} 没有声明工具 ${tool}。`)
    const state = circuitState(node)
    if (state === 'open') throw new ChatError('CIRCUIT_OPEN', `节点 ${node.name} 已熔断。`)
    const key = readKey(tool, args, node.tools)
    const hit = node.cache.get(key)
    if (state === 'closed' && hit && hit.until > now()) {
      node.stats.hits++
      return Promise.resolve({ node: node.name, cached: true, result: structuredClone(hit.value) })
    }
    let flight = node.flights.get(key)
    if (state === 'half-open' && flight?.id !== node.probe) flight = undefined
    const fresh = !flight
    if (fresh) {
      if (node.probe) throw new ChatError('CIRCUIT_OPEN', `节点 ${node.name} 正在探测。`)
      const id = randomUUID()
      const started = now()
      const epoch = node.circuitEpoch
      const generation = node.generation
      const waiters = new Set()
      function finish(error, value, measure = true) {
        if (!node.calls.delete(id)) return
        if (node.flights.get(key) === flight) node.flights.delete(key)
        if (node.probe === id) node.probe = null
        if (measure && epoch === node.circuitEpoch) {
          if (error) {
            node.failures++
            if (node.failures >= 3 || state === 'half-open') {
              node.openUntil = now() + 30_000
              node.circuitEpoch++
            }
          } else {
            node.failures = 0
            node.openUntil = null
          }
        }
        if (!error) {
          const sample = Math.max(0, now() - started)
          node.ewma = node.ewma === null ? sample : 0.875 * node.ewma + 0.125 * sample
          if (value?.needs_confirmation && typeof value.token === 'string') {
            for (const [token, expiry] of node.tokens) if (expiry <= now()) node.tokens.delete(token)
            node.tokens.set(value.token, value.expiresAt ?? now() + (value.expires_in_seconds ?? 120) * 1000)
          } else if (key && generation === node.generation) {
            const ttl = tool === 'h100_ondemand_status' ? 15_000 : cacheTtlMs
            if (node.cache.size >= 256) node.cache.delete(node.cache.keys().next().value)
            node.cache.set(key, { value, until: now() + ttl })
          } else if (!key) {
            node.cache.clear()
            node.flights.clear()
            node.generation++
          }
        }
        for (const settle of waiters) settle(error, value)
      }
      flight = { id, waiters, finish }
      node.calls.set(id, flight)
      if (state === 'half-open') node.probe = id
      if (key) {
        node.flights.set(key, flight)
        node.stats.misses++
      }
    } else node.stats.coalesced++
    return new Promise((resolve, reject) => {
      function settle(error, result) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        flight.waiters.delete(settle)
        if (error) reject(error)
        else resolve({ node: node.name, cached: false, result: structuredClone(result) })
      }
      function leave(error, measure) {
        settle(error)
        if (!flight.waiters.size) flight.finish(error, undefined, measure)
      }
      const abort = () => leave(signal.reason, false)
      const timer = setTimeout(() => leave(new ChatError('NODE_TIMEOUT', `节点 ${node.name} 调用超时。`), true), timeoutMs)
      flight.waiters.add(settle)
      signal?.addEventListener('abort', abort, { once: true })
      if (fresh) {
        try { node.session.send({ type: 'node:call', callId: flight.id, tool, arguments: args }) }
        catch (error) { flight.finish(error) }
      }
    })
  }

  function direct(ownerId, nodeName, tool, args = {}, options) {
    const node = [...nodes.values()].find(n => n.ownerId === ownerId && (n.name === nodeName || n.id === nodeName))
    if (!node) throw new ChatError('NODE_NOT_FOUND', `找不到节点 ${nodeName}。`)
    return invoke(node, tool, args, options)
  }

  function prepareConfirmation(ownerId, { node: nodeName, tool, args, result }, publish) {
    if (result?.needs_confirmation !== true) return null
    const node = [...nodes.values()].find((item) => item.ownerId === ownerId && item.name === nodeName)
    const token = result.token
    const issuedExpiry = node?.tokens.get(token)
    if (typeof token !== 'string' || !Number.isFinite(issuedExpiry) || issuedExpiry <= now()) {
      throw new ChatError('CONFIRMATION_EXPIRED', '确认请求已失效，请重新发起。')
    }
    const id = randomUUID()
    const expiresAt = Math.min(issuedExpiry, now() + MAX_CONFIRMATION_MS)
    const properties = node.tools.find((item) => item.name === tool)?.inputSchema.properties
    const tokenField = properties?.confirm_token && !properties.token ? 'confirm_token' : 'token'
    const operation = {
      id, node: node.name, tool, expiresAt, status: 'pending',
      summary: typeof result.summary === 'string' ? result.summary.slice(0, 1000) : tool,
    }
    const timer = setTimeout(() => {
      confirmations.delete(id)
      publish?.({ ...operation, status: 'expired' })
    }, expiresAt - now())
    timer.unref?.()
    confirmations.set(id, { node, operation, args: { ...args, [tokenField]: token }, token, timer, publish })
    publish?.(operation)
    return operation
  }

  function confirm(ownerId, id) {
    const pending = confirmations.get(id)
    if (!pending || pending.node.ownerId !== ownerId) {
      throw new ChatError('CONFIRMATION_NOT_FOUND', '确认请求不存在或已失效。')
    }
    confirmations.delete(id)
    clearTimeout(pending.timer)
    const { node, operation, args, token, publish } = pending
    const update = (status, details) => {
      const next = { ...operation, status, ...details }
      publish?.(next)
      return next
    }
    if (operation.expiresAt <= now() || nodes.get(node.id) !== node || !node.session || !node.tokens.has(token)) {
      return update('expired')
    }
    node.tokens.delete(token)
    const running = update('running')
    void (async () => {
      try {
        const { result } = await invoke(node, operation.tool, args)
        if (result?.needs_confirmation) update('failed', { error: '节点未接受确认，请重新发起。' })
        else update('completed', { result })
      } catch (error) {
        if (error.code === 'NODE_TIMEOUT' || error.code === 'NODE_OFFLINE') {
          update('unknown', { error: '未收到节点执行结果。' })
        } else {
          update('failed', { error: '节点执行失败，请检查节点状态。' })
        }
      }
    })()
    return running
  }

  async function route(ownerId, capability, tool, args, options) {
    validateArgs(args)
    let pool = candidates(ownerId, capability, tool)
    if (capability === null) pool = pool.filter((node) => node.session && readKey(tool, args, node.tools))
    if (!pool.length) throw new ChatError('NODE_NOT_FOUND', `找不到可执行 ${tool} 的匹配节点。`)
    const rank = Math.min(...pool.map(priority))
    pool = pool.filter(n => priority(n) === rank)
    let chosen = pool.find(n => {
      const key = readKey(tool, args, n.tools)
      return key && (n.flights.has(key) || (circuitState(n) === 'closed' && n.cache.get(key)?.until > now()))
    })
    if (!chosen) {
      const [first] = pool.splice(Math.floor(random() * pool.length), 1)
      const second = pool[Math.floor(random() * pool.length)]
      chosen = second && compare(second, first) < 0 ? second : first
    }
    options?.onRoute?.(chosen.name)
    try {
      return await invoke(chosen, tool, args, options)
    } catch (error) {
      if (error instanceof ChatError) error.node = chosen.name
      throw error
    }
  }

  return {
    list, listCapabilities, findByCapability, callDetailed: direct, prepareConfirmation, confirm,
    attach(session, owner, spec) { return register(session, owner.id, spec) },
    registerDormant(ownerId, spec) { return register(null, ownerId, spec) },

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

    detach(session, { keepDormant = false } = {}) {
      const node = bySession.get(session)
      if (!node) return
      bySession.delete(session)
      for (const flight of node.calls.values()) flight.finish(new ChatError('NODE_OFFLINE', `节点 ${node.name} 已离线。`), undefined, false)
      if (node.mode === 'on-demand' && keepDormant) {
        node.session = null
        node.ip = null
        node.cache.clear()
        node.tokens.clear()
      } else nodes.delete(node.id)
      onChange(node.ownerId)
    },

    isNode(session) { return bySession.has(session) },
    async call(ownerId, nodeName, tool, args, options) {
      return (await direct(ownerId, nodeName, tool, args, options)).result
    },
    callByCapability(ownerId, capability, tool, args = {}, options) {
      return route(ownerId, capability ?? '', tool, args, options)
    },
    callReadOnly(ownerId, tool, args = {}, options) {
      return route(ownerId, null, tool, args, options)
    },

    result(session, payload) {
      const node = bySession.get(session)
      const pending = node?.calls.get(payload?.callId)
      if (!pending) return
      if (payload.ok) {
        let text = JSON.stringify(payload.result ?? null)
        if (text.length > MAX_RESULT_CHARS) text = JSON.stringify({ truncated: true, preview: text.slice(0, MAX_RESULT_CHARS) })
        pending.finish(null, JSON.parse(text))
      } else {
        pending.finish(new ChatError('NODE_TOOL_ERROR', String(payload.error ?? '节点执行失败。').slice(0, 300)))
      }
    },
  }
}
