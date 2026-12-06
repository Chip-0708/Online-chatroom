// 分布式 Agent OS 服务端功能模块。
//
// 提供：
//   - node:heartbeat（publicRequests，内部校验 agentNodes.isNode(session)）
//   - agentos:nodes（登录鉴权，返回当前用户名下节点详情含 capabilities/meta/metrics/status/tools 及能力矩阵）
//   - agentos:invoke（登录鉴权，严格校验只能调用当前用户自己名下节点的工具，支持 node 或 capability 路由，返回耗时与结果）

import { randomUUID } from 'node:crypto'
import { hasConfirmationToken } from '../agent-nodes.js'

export function agentOsFeature(ctx) {
  const { agentNodes, relay, sendTo, ChatError } = ctx
  function prepareConfirmation(ownerId, request) {
    return agentNodes.prepareConfirmation(ownerId, request, (operation) => {
      if (operation.status !== 'pending') sendTo(ownerId, { type: 'agentos:operation', operation })
    })
  }

  return {
    name: 'agent-os',
    publicRequests: ['node:heartbeat', 'node:detach'],
    requests: {
      'node:heartbeat'(session, payload = {}) {
        if (!agentNodes.isNode(session)) {
          throw new ChatError('NOT_A_NODE', '当前连接不是 Agent 节点。')
        }
        return agentNodes.heartbeat(session, payload)
      },

      'node:detach'(session, payload = {}) {
        if (!agentNodes.isNode(session)) throw new ChatError('NOT_A_NODE', '当前连接不是 Agent 节点。')
        agentNodes.detach(session, { keepDormant: payload.keepDormant === true })
        return { detached: true }
      },

      'agentos:register_dormant'(session, spec) {
        return agentNodes.registerDormant(session.user.id, spec)
      },

      'agentos:confirm'(session, payload) {
        if (typeof payload?.id !== 'string') throw new ChatError('INVALID_ARGUMENTS', '请指定确认请求。')
        return agentNodes.confirm(session.user.id, payload.id)
      },

      'agentos:acp_manifest'(session) {
        const ownerId = session.user.id
        const nodes = agentNodes.list(ownerId)
        return {
          protocolVersion: 'acp/0.1', agent: { name: 'Agent OS' }, nodes,
          capabilities: agentNodes.listCapabilities(ownerId),
          tools: nodes.flatMap(node => node.tools.map(tool => ({ ...tool, node: node.name }))),
          routingPolicy: 'ewma-latency+circuit-breaker+singleflight',
        }
      },

      async 'agentos:acp_task'(session, payload = {}) {
        const ownerId = session.user.id
        const taskId = randomUUID()
        const started = performance.now()
        const latency = () => Math.round(performance.now() - started)
        let node = null
        try {
          const { task, node: target, capability, arguments: args = {}, timeoutMs } = payload
          if (hasConfirmationToken(args)) throw new ChatError('INVALID_ARGUMENTS', '请通过确认请求执行。')
          if (typeof task !== 'string' || !task.trim()) throw new ChatError('INVALID_ARGUMENTS', 'task 须为非空字符串。')
          let pool = capability ? agentNodes.findByCapability(ownerId, capability) : agentNodes.list(ownerId)
          if (target) pool = pool.filter(n => n.name === target || n.id === target)
          if (!pool.length) throw new ChatError('NODE_NOT_FOUND', '找不到匹配的节点。')
          const names = new Set(pool.flatMap(n => n.tools.map(t => t.name)))
          const tool = payload.tool ?? (names.has(task.trim()) ? task.trim() : names.size === 1 ? [...names][0] : null)
          if (!tool) throw new ChatError('INVALID_ARGUMENTS', '请指定要执行的工具。')
          pool = pool.filter(n => n.tools.some(t => t.name === tool))
          if (!pool.length) throw new ChatError('TOOL_NOT_FOUND', `找不到工具 ${tool}。`)
          if (!target && !capability && pool.length > 1) throw new ChatError('INVALID_ARGUMENTS', '请指定节点或能力标签。')
          let result
          if (target || !capability) {
            node = pool[0].name
            result = await agentNodes.callDetailed(ownerId, node, tool, args, { timeoutMs })
          } else {
            result = await agentNodes.callByCapability(ownerId, capability, tool, args, { timeoutMs })
          }
          const confirmation = prepareConfirmation(ownerId, { node: result.node, tool, args, result: result.result })
          return { taskId, status: confirmation ? 'needs_confirmation' : 'completed',
            node: result.node, latencyMs: latency(), cached: result.cached, output: confirmation ?? result.result }
        } catch (error) {
          return { taskId, status: 'failed', node: error.node ?? node, latencyMs: latency(), cached: false,
            output: { code: error.code ?? 'TASK_FAILED', message: error.message } }
        }
      },

      'agentos:nodes'(session, payload = {}) {
        const ownerId = session.user.id
        const capability = typeof payload?.capability === 'string' && payload.capability.trim()
          ? payload.capability.trim()
          : null
        const query = typeof payload?.query === 'string' && payload.query.trim()
          ? payload.query.trim().toLowerCase()
          : null

        let nodes = capability
          ? agentNodes.findByCapability(ownerId, capability)
          : agentNodes.list(ownerId)

        if (query) {
          nodes = nodes.filter((node) => (
            node.name.toLowerCase().includes(query)
            || node.capabilities?.some((cap) => cap.includes(query))
            || node.tools?.some((tool) => tool.name.toLowerCase().includes(query) || tool.description?.toLowerCase().includes(query))
            || (node.meta && JSON.stringify(node.meta).toLowerCase().includes(query))
          ))
        }

        return {
          owner: session.user.name,
          capabilities: agentNodes.listCapabilities(ownerId),
          nodes,
        }
      },

      async 'agentos:invoke'(session, payload = {}) {
        const ownerId = session.user.id
        const nodeName = typeof payload?.node === 'string' && payload.node.trim() ? payload.node.trim() : null
        const capability = typeof payload?.capability === 'string' && payload.capability.trim() ? payload.capability.trim() : null
        const tool = typeof payload?.tool === 'string' && payload.tool.trim() ? payload.tool.trim() : null
        const args = payload?.arguments ?? {}

        if (!tool) {
          throw new ChatError('INVALID_ARGUMENTS', 'tool 须为非空字符串。')
        }
        if (!nodeName && !capability) {
          throw new ChatError('INVALID_ARGUMENTS', '须提供 node（节点名）或 capability（能力标签）。')
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          throw new ChatError('INVALID_ARGUMENTS', 'arguments 须为对象。')
        }

        if (hasConfirmationToken(args)) throw new ChatError('INVALID_ARGUMENTS', '请通过确认请求执行。')
        const started = performance.now()
        const routed = nodeName
          ? await agentNodes.callDetailed(ownerId, nodeName, tool, args)
          : await agentNodes.callByCapability(ownerId, capability, tool, args)
        const confirmation = prepareConfirmation(ownerId, { node: routed.node, tool, args, result: routed.result })
        return {
          node: routed.node,
          ...(!nodeName && { capability: capability.toLowerCase() }),
          tool,
          durationMs: Math.round(performance.now() - started),
          result: confirmation ?? routed.result,
          ...(confirmation && { needsConfirmation: true }),
        }
      },
    },
    onPublicMessage(session, message) {
      if (!session?.user || message?.sender?.bot) return
      const text = String(message?.text ?? "").trim()
      if (/^\/(?:节点|nodes)$/i.test(text)) {
        const list = agentNodes.list(session.user.id)
        const lines = list.length
          ? list.map((n) => `- ${n.name} (${n.ip ?? "dormant"}, ${n.status}) · 能力：${(n.capabilities ?? []).join(", ") || "基础"} · 工具 ${n.tools?.length ?? 0} 个`)
          : ["当前名下没有在线的 Agent 节点。"]
        sendTo(session.user.id, {
          type: "message",
          message: {
            messageId: randomUUID(),
            conversationId: PUBLIC_CONVERSATION,
            transient: true,
            sender: { id: "ai:agent-os", name: "Agent OS", icon: "⌘", bot: true },
            recipient: null,
            text: `你的分布式节点（仅本人可见）：\n${lines.join("\n")}\n直接 @若叶睦 即可用自然语言调度这些节点。`,
            sentAt: new Date().toISOString(),
          },
        })
      } else if (/^\/(?:拓扑|topology|net)$/i.test(text) && relay) {
        const snap = relay.snapshot()
        const nodes = (snap.nodes ?? []).map((n) => `${n.label}(${n.ip})`).join("、")
        const st = snap.stats ?? {}
        sendTo(session.user.id, {
          type: "message",
          message: {
            messageId: randomUUID(),
            conversationId: PUBLIC_CONVERSATION,
            transient: true,
            sender: { id: "ai:agent-os", name: "Rustack 覆盖网络", icon: "◎", bot: true },
            recipient: null,
            text: `覆盖网络 ${snap.network} · 在线 ${snap.nodes?.length ?? 0} 节点：${nodes}\n转发 ${st.forwarded ?? 0} 包 · ICMP ${st.icmp ?? 0} · 丢弃 ${Object.values(st.dropped ?? {}).reduce((a, b) => a + b, 0)}`,
            sentAt: new Date().toISOString(),
          },
        })
      }
    },
  }
}