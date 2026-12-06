import { hasConfirmationToken } from '../agent-nodes.js'

const TODO_LIMIT = 50

export const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text)

export const TOOL_SCHEMAS = {
  read_chat_history: {
    type: 'function',
    function: {
      name: 'read_chat_history',
      description: '读取授权范围内的聊天记录。只返回已授权成员、请求者本人以及 AI 人设的发言（未授权成员的发言会被隐藏并计数），且只包含请求者登录之后的消息；与 AI 私聊返回当前私聊记录。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['current', 'public'], description: 'current 为当前会话，public 为公共聊天室' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回的消息条数，默认 30' },
        },
      },
    },
  },
  create_todo: {
    type: 'function',
    function: {
      name: 'create_todo',
      description: '在当前会话的待办清单中新增条目，返回带编号的待办。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: {
              type: 'object',
              properties: {
                task: { type: 'string', description: '待办内容' },
                owner: { type: 'string', description: '负责人，没有则留空' },
                due: { type: 'string', description: '截止时间，没有则留空' },
              },
              required: ['task'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  list_todos: {
    type: 'function',
    function: {
      name: 'list_todos',
      description: '列出当前会话已有的待办。',
      parameters: { type: 'object', properties: {} },
    },
  },
  list_nodes: {
    type: 'function',
    function: {
      name: 'list_nodes',
      description: '列出请求者名下在线的 Agent 节点（覆盖网络中的设备）及每个节点声明的工具和参数格式。',
      parameters: { type: 'object', properties: {} },
    },
  },
  discover_nodes: {
    type: 'function',
    function: {
      name: 'discover_nodes',
      description: '按能力标签（capability，如 ops、tailscale、github、hf、alphaxiv、slurm、gpu、dit、vla、research）或关键词自发现请求者名下的分布式 Agent 节点、健康指标与能力矩阵。',
      parameters: {
        type: 'object',
        properties: {
          capability: { type: 'string', description: '按能力标签精确筛选，例如 slurm、tailscale、github、hf、ops' },
          query: { type: 'string', description: '按节点名、能力、元数据或工具名关键词模糊筛选' },
        },
      },
    },
  },
  call_node_tool: {
    type: 'function',
    function: {
      name: 'call_node_tool',
      description: '调用请求者名下 Agent 节点上的工具并返回结果。既可传 node 指定精确节点名，也可传 capability 自动路由到匹配的最健康节点。',
      parameters: {
        type: 'object',
        properties: {
          node: { type: 'string', description: '精确节点名（与 capability 至少提供一个）' },
          capability: { type: 'string', description: '按能力标签自动路由到最健康的匹配节点（未提供 node 时生效）' },
          tool: { type: 'string', description: '工具名' },
          arguments: { type: 'object', description: '按该工具 inputSchema 填写的参数' },
        },
        required: ['tool'],
      },
    },
  },
  post_message: {
    type: 'function',
    function: {
      name: 'post_message',
      description: '以当前人设的身份把回复发到当前会话。每轮必须且只能调用一次。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要发送的回复，最多 1000 字' } },
        required: ['text'],
      },
    },
  },
}

export function schemasFor(toolNames) {
  return toolNames.map((name) => TOOL_SCHEMAS[name]).filter(Boolean)
}

// 构造受人设工具白名单约束的工具执行表。
export function createToolRegistry(context, state) {
  const { persona, session, conversationId, scope, trigger, participants, postAs } = context
  const requester = session.user
  const allowedTools = new Set(persona.tools)
  const { everyone, consent, joinedAt, publicLog, directLog, privateLog, todos, counters, agentNodes, isBotSender } = state

  const allHandlers = {
    read_chat_history({ scope: reqScope = 'current', limit = 30 } = {}) {
      const count = Math.min(Math.max(Number.parseInt(limit, 10) || 30, 1), 50)
      const since = joinedAt.get(session) ?? 0

      if (reqScope === 'public' || scope === 'public') {
        const visible = []
        let hidden = 0
        for (const item of publicLog) {
          if (item.sequence <= since || item.messageId === trigger.messageId) continue
          const allowed = isBotSender(item.senderId) || item.senderId === requester.id || consent.has(item.senderId)
          if (allowed) visible.push(item)
          else hidden += 1
        }
        const online = [...everyone()].map((target) => target.user).filter(Boolean)
        return {
          conversation: '公共聊天室',
          authorizedMembers: online.filter((user) => user.id === requester.id || consent.has(user.id)).map((user) => user.name),
          hidden,
          messages: visible.slice(-count).map(({ from, text, sentAt }) => ({ from, text: clip(text, 300), sentAt })),
        }
      }

      if (scope === 'private') {
        const log = privateLog(conversationId)
        const visible = []
        let hidden = 0
        for (const item of log) {
          if (item.sequence <= since || item.messageId === trigger.messageId) continue
          const allowed = isBotSender(item.senderId) || item.senderId === requester.id || consent.has(item.senderId)
          if (allowed) visible.push(item)
          else hidden += 1
        }
        const members = (participants ?? [session]).map((target) => target.user).filter(Boolean)
        return {
          conversation: '私聊',
          authorizedMembers: members.filter((user) => user.id === requester.id || consent.has(user.id)).map((user) => user.name),
          hidden,
          messages: visible.slice(-count).map(({ from, text, sentAt }) => ({ from, text: clip(text, 300), sentAt })),
        }
      }

      // scope === 'direct'：请求者与该人设的一对一私聊
      const messages = directLog(requester.id, persona.id).filter((item) => item.messageId !== trigger.messageId)
      return {
        conversation: `与 ${requester.name} 的私聊`,
        authorizedMembers: [requester.name],
        hidden: 0,
        messages: messages.slice(-count).map(({ from, text, sentAt }) => ({ from, text: clip(text, 300), sentAt })),
      }
    },

    create_todo({ items } = {}) {
      if (!Array.isArray(items) || !items.length) throw new Error('items 须为非空数组。')
      let list = todos.get(conversationId)
      if (!list) todos.set(conversationId, list = [])
      const existing = new Set(list.map((item) => item.task))
      const created = items.slice(0, 10)
        .filter((item) => typeof item?.task === 'string' && item.task.trim() && !existing.has(clip(item.task.trim(), 120)))
        .map((item) => ({
          id: `T${++counters.todo}`,
          task: clip(item.task.trim(), 120),
          owner: typeof item.owner === 'string' ? clip(item.owner.trim(), 24) : '',
          due: typeof item.due === 'string' ? clip(item.due.trim(), 24) : '',
          createdBy: requester.name,
        }))
      if (!created.length) return { created: [], total: list.length, note: '这些待办已经存在，未重复创建。' }
      list.push(...created)
      if (list.length > TODO_LIMIT) list.splice(0, list.length - TODO_LIMIT)
      return { created, total: list.length }
    },

    list_todos() {
      return { todos: todos.get(conversationId) ?? [] }
    },

    list_nodes() {
      const nodes = agentNodes?.list(requester.id) ?? []
      return {
        owner: requester.name,
        nodes: nodes.map(({ name, ip, status, capabilities, meta, lastSeen, metrics, tools }) => ({
          name,
          ip,
          status,
          capabilities,
          meta,
          lastSeen,
          metrics,
          tools,
        })),
      }
    },

    discover_nodes({ capability, query } = {}) {
      if (!agentNodes) {
        return { owner: requester.name, capabilities: [], nodes: [] }
      }
      let matched = typeof capability === 'string' && capability.trim()
        ? agentNodes.findByCapability(requester.id, capability)
        : agentNodes.list(requester.id)

      if (typeof query === 'string' && query.trim()) {
        const needle = query.trim().toLowerCase()
        matched = matched.filter((node) => {
          if (node.name.toLowerCase().includes(needle)) return true
          if (node.capabilities?.some((cap) => cap.includes(needle))) return true
          if (node.tools?.some((tool) => tool.name.toLowerCase().includes(needle) || tool.description?.toLowerCase().includes(needle))) return true
          if (node.meta && JSON.stringify(node.meta).toLowerCase().includes(needle)) return true
          return false
        })
      }

      return {
        owner: requester.name,
        capabilities: agentNodes.listCapabilities(requester.id),
        nodes: matched.map(({ name, ip, status, capabilities, meta, lastSeen, metrics, tools }) => ({
          name,
          ip,
          status,
          capabilities,
          meta,
          lastSeen,
          metrics,
          tools: tools.map(({ name: toolName, description, inputSchema }) => ({ name: toolName, description, inputSchema })),
        })),
      }
    },

    async call_node_tool({ node, capability, tool, arguments: args = {} } = {}) {
      if (!agentNodes) throw new Error('服务端未启用 Agent 节点。')
      if (typeof tool !== 'string' || !tool.trim()) throw new Error('tool 须为非空字符串。')
      if (hasConfirmationToken(args)) throw new Error('请在操作卡片中确认执行。')
      tool = tool.trim()
      const target = typeof node === 'string' ? node.trim() : ''
      const route = typeof capability === 'string' ? capability.trim().toLowerCase() : ''
      if (!target && !route) throw new Error('须提供 node（节点名）或 capability（能力标签）。')
      const options = { signal: context.controller.signal }
      const routed = target
        ? await agentNodes.callDetailed(requester.id, target, tool, args ?? {}, options)
        : await agentNodes.callByCapability(requester.id, route, tool, args ?? {}, options)
      const confirmation = agentNodes.prepareConfirmation(requester.id, {
        node: routed.node, tool, args, result: routed.result,
      }, context.publishNodeOperation)
      return {
        node: routed.node,
        ...(!target && { capability: route }),
        tool,
        result: confirmation ? { needs_confirmation: true, message: '请用户在当前会话的操作卡片中确认。' } : routed.result,
      }
    },

    post_message({ text } = {}) {
      if (context.posted) throw new Error('本轮已经发送过回复。')
      if (typeof text !== 'string' || !text.trim()) throw new Error('text 不能为空。')
      const message = postAs(context, clip(text.trim(), 1000))
      context.posted = message
      const conversation = scope === 'public' ? '公共聊天室' : (scope === 'private' ? '私聊' : `与 ${requester.name} 的私聊`)
      return { messageId: message.messageId, conversation }
    },
  }

  return {
    schemas: schemasFor(persona.tools),
    has(name) {
      return Object.hasOwn(allHandlers, name)
    },
    isAllowed(name) {
      return allowedTools.has(name) && Object.hasOwn(allHandlers, name)
    },
    async invoke(name, args) {
      if (!Object.hasOwn(allHandlers, name)) throw new Error(`未知工具 ${name}。`)
      if (!allowedTools.has(name)) throw new Error(`当前人设无权调用工具 ${name}。`)
      return allHandlers[name](args)
    },
  }
}
