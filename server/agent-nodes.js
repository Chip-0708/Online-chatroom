// Agent 节点注册表。
//
// 节点以所有者账号接入（node:attach），声明自己提供的工具，格式与 MCP 的工具描述一致：
// { name, description, inputSchema }。若叶睦通过 call_node_tool 调用，服务端把调用发给节点
// （node:call），节点执行后回传结果（node:result）。规则：调用者必须是节点的所有者。

import { randomUUID } from 'node:crypto'
import { ChatError } from './chat-error.js'

const NODE_NAME = /^[A-Za-z0-9][\w.-]{0,31}$/
const TOOL_NAME = /^[a-z][a-z0-9_]{0,40}$/
const MAX_TOOLS = 16
const MAX_RESULT_CHARS = 16_000
const CALL_TIMEOUT = 20_000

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

export function createAgentNodes({ onChange = () => {} } = {}) {
  const nodes = new Map()
  const bySession = new Map()

  function summary(node) {
    return { id: node.id, name: node.name, ip: node.ip, since: node.since, tools: node.tools }
  }

  function list(ownerId) {
    return [...nodes.values()].filter((node) => node.ownerId === ownerId).map(summary)
  }

  function remove(node, reason) {
    nodes.delete(node.id)
    bySession.delete(node.session)
    for (const pending of node.calls.values()) pending.reject(new ChatError('NODE_OFFLINE', reason))
    node.calls.clear()
    onChange(node.ownerId)
  }

  return {
    list,

    attach(session, owner, payload) {
      if (bySession.has(session)) throw new ChatError('ALREADY_ATTACHED', '当前连接已经注册为节点。')
      const name = payload?.name
      if (typeof name !== 'string' || !NODE_NAME.test(name)) {
        throw new ChatError('INVALID_NODE', '节点名使用 1–32 位字母、数字、点、下划线或连字符。')
      }
      if ([...nodes.values()].some((node) => node.ownerId === owner.id && node.name === name)) {
        throw new ChatError('NODE_EXISTS', `${owner.name} 名下已有同名节点 ${name}。`)
      }
      const node = {
        id: randomUUID(),
        name,
        ownerId: owner.id,
        ip: session.address ?? null,
        since: new Date().toISOString(),
        tools: validateTools(payload.tools),
        session,
        calls: new Map(),
      }
      nodes.set(node.id, node)
      bySession.set(session, node)
      onChange(owner.id)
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
      const node = [...nodes.values()].find((item) => item.ownerId === ownerId && item.name === nodeName)
      if (!node) {
        const names = list(ownerId).map((item) => item.name)
        throw new ChatError('NODE_NOT_FOUND', names.length ? `找不到节点 ${nodeName}，可用节点：${names.join('、')}。` : '你名下没有在线的 Agent 节点。')
      }
      if (!node.tools.some((item) => item.name === tool)) {
        throw new ChatError('TOOL_NOT_FOUND', `节点 ${nodeName} 没有声明工具 ${tool}。`)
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
          reject(new ChatError('NODE_TIMEOUT', `节点 ${nodeName} 在 ${CALL_TIMEOUT / 1000} 秒内没有返回结果。`))
        }, CALL_TIMEOUT)
        signal?.addEventListener('abort', onAbort, { once: true })
        node.calls.set(callId, {
          resolve: (value) => { cleanup(); resolve(value) },
          reject: (error) => { cleanup(); reject(error) },
        })
        node.session.send({ type: 'node:call', callId, tool, arguments: args })
      })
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
