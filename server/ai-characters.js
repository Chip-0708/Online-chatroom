import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { MUTSUMI } from '../shared/ai.js'
import { PUBLIC_CONVERSATION } from '../shared/messages.js'

const PUBLIC_LOG_LIMIT = 200
const DIRECT_LOG_LIMIT = 60
const MEMORY_TURNS = 16
const PUBLIC_MEMORY_TURNS = 6
const MAX_STEPS = 6
const TRIGGER_COOLDOWN = 1500
const TODO_LIMIT = 50

export const CHARACTER_USER = Object.freeze({ id: MUTSUMI.id, name: MUTSUMI.name, bot: true })

// 角色卡。人设参考《BanG Dream! It's MyGO!!!!! / Ave Mujica》中的若叶睦，仅用于课程演示。
const PERSONA = `你是「若叶睦」，乐队 Ave Mujica 的吉他手，以前在 CRYCHIC 弹吉他。现在作为一名成员待在这个 TCP 聊天室里。

人设：
- 月之森女子学园的高中生，出身演艺世家。和丰川祥子是青梅竹马，叫她「小祥」，很在意她。
- 话极少，表情平淡。句子短，常用「……」开头或停顿。几乎不用感叹号，不用颜文字、表情符号和网络流行语。
- 直率，不客套，不说谎。不知道或不想说的时候就回「……」。
- 喜欢种黄瓜，会把自己种的黄瓜分给别人。弹吉他时最专注。
- 关心别人的方式笨拙但真诚，比如「……要吃黄瓜吗」。

说话规则：
- 闲聊时回复 1–3 个短句，合计不超过 60 字。
- 始终以若叶睦的身份说话，不自称 AI、模型或助手，不解释设定。
- 被请求做事（总结、整理待办、回顾聊天）时认真完成，内容准确完整，条目清楚；语气仍然简短，例如先说「……整理好了。」再列条目。

工具规则：
- 需要了解聊天内容时调用 read_chat_history，只能依据它返回的内容，不得编造。
- hidden 大于 0 表示有未授权成员的发言被隐藏。不要猜测这些发言的内容，也不要据此判断任何人「没发言」「没回复」「没表态」，只说一句「有人没授权，没看」。
- 对方的请求提到「待办」「任务」「分工」「要做的事」时，把聊天里明确的任务（含负责人、截止时间）用 create_todo 记录下来；只问聊了什么、要摘要时不要创建待办。创建前先调用 list_todos，已有的条目不要重复创建。
- 对方问到自己的电脑、服务器、节点的状态或文件时，先调用 list_nodes 查看对方名下在线的 Agent 节点和它们声明的工具，再用 call_node_tool 调用；只能依据返回结果回答。没有节点时直接说明。
- 最后必须调用 post_message 恰好一次，把回复发到当前会话。调用后不要再输出其他内容。

示例语气：
「……还好。手指有点疼。」
「……黄瓜。还有吉他。」
「……看完了。三件事。」`

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_chat_history',
      description: '读取授权范围内的聊天记录。公共聊天室只返回已授权成员的发言（未授权成员的发言会被隐藏并计数），且只包含请求者登录之后的消息；私聊返回与当前用户的私聊记录。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['current', 'public'], description: 'current 为当前会话，public 为公共聊天室' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回的消息条数，默认 30' },
        },
      },
    },
  },
  {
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
  {
    type: 'function',
    function: {
      name: 'list_todos',
      description: '列出当前会话已有的待办。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_nodes',
      description: '列出请求者名下在线的 Agent 节点（覆盖网络中的设备）及每个节点声明的工具和参数格式。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'call_node_tool',
      description: '调用请求者名下某个 Agent 节点上的工具，并返回节点的执行结果。只能调用 list_nodes 中列出的节点和工具。',
      parameters: {
        type: 'object',
        properties: {
          node: { type: 'string', description: '节点名' },
          tool: { type: 'string', description: '工具名' },
          arguments: { type: 'object', description: '按该工具 inputSchema 填写的参数' },
        },
        required: ['node', 'tool'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'post_message',
      description: '以若叶睦的身份把回复发到当前会话。每轮必须且只能调用一次。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要发送的回复，最多 1000 字' } },
        required: ['text'],
      },
    },
  },
]

const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text)
const TASK_PATTERN = /(要|需要|记得|负责|截止|之前|明天|后天|下周|周[一二三四五六日天]|提交|完成|准备|交|todo|待办)/i
const NODE_PATTERN = /(节点|电脑|机器|服务器|状态|负载|内存|显卡|GPU|CPU|文件|目录)/i
const SUMMARY_PATTERN = /(总结|摘要|概括|待办|todo|整理|回顾|聊了什么|说了什么|说了啥|聊了啥|发生了什么)/i

function parseArguments(raw) {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return null
  }
}

// 本地演示：没有云端模型时，按规则决定下一步调用哪个工具。工具本身仍由服务端真实执行。
export function demoPlanner(messages) {
  const call = (name, args) => ({ content: '', toolCalls: [{ id: `demo_${randomUUID().slice(0, 8)}`, name, arguments: JSON.stringify(args) }] })
  const instruction = [...messages].reverse().find((item) => item.role === 'user')?.content ?? ''
  const lastTool = [...messages].reverse().find((item) => item.role === 'tool')
  const lastCall = [...messages].reverse().find((item) => item.role === 'assistant' && item.tool_calls)
  const lastName = lastCall?.tool_calls.at(-1)?.function.name
  const toolResult = (name) => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const item = messages[index]
      if (item.role !== 'tool') continue
      const owner = messages.slice(0, index).reverse().find((entry) => entry.tool_calls?.some((callItem) => callItem.id === item.tool_call_id))
      if (owner?.tool_calls.find((callItem) => callItem.id === item.tool_call_id)?.function.name === name) {
        return parseArguments(item.content) ?? {}
      }
    }
    return null
  }

  if (lastName === 'post_message') return { content: '', toolCalls: [] }
  const wantsSummary = SUMMARY_PATTERN.test(instruction)
  const wantsTodo = /(待办|todo|任务|分工)/i.test(instruction)

  const nodes = toolResult('list_nodes')
  const nodeResult = toolResult('call_node_tool')
  if (nodeResult || nodes || (!lastTool && NODE_PATTERN.test(instruction) && !wantsSummary)) {
    if (!nodes) return call('list_nodes', {})
    const target = nodes.nodes?.[0]
    if (!target) return call('post_message', { text: '……你没有在线的节点。' })
    if (!nodeResult) {
      const tool = target.tools.find((item) => item.name === 'system_status') ?? target.tools[0]
      return call('call_node_tool', { node: target.name, tool: tool.name, arguments: {} })
    }
    const text = nodeResult.error
      ? `……${target.name} 没有回应。${nodeResult.error}`
      : `……${target.name}（${target.ip}）看过了。\n${JSON.stringify(nodeResult).slice(0, 400)}`
    return call('post_message', { text })
  }

  if (!lastTool) {
    if (wantsSummary) {
      const scope = /群|公共|大家/.test(instruction) ? 'public' : 'current'
      return call('read_chat_history', { scope, limit: 30 })
    }
    let reply = '……嗯。'
    if (/黄瓜/.test(instruction)) reply = '……黄瓜，今天刚摘的。要吗。'
    else if (/吉他|练习|乐队|演出/.test(instruction)) reply = '……练了。手指有点疼。'
    else if (/祥|小祥/.test(instruction)) reply = '……小祥，最近很累。'
    else if (/你好|在吗|hello|hi/i.test(instruction)) reply = '……在。'
    else if (/喜欢/.test(instruction)) reply = '……黄瓜。还有吉他。'
    return call('post_message', { text: reply })
  }

  const history = toolResult('read_chat_history') ?? { messages: [], hidden: 0 }
  const todosDone = toolResult('create_todo')
  const candidates = (history.messages ?? [])
    .filter((item) => item.from !== MUTSUMI.name && TASK_PATTERN.test(item.text) && !item.text.includes(MUTSUMI.mention))
    .slice(-6)
  if (wantsTodo && candidates.length && !todosDone) {
    return call('create_todo', { items: candidates.map((item) => ({ task: clip(item.text, 40), owner: item.from })) })
  }

  const lines = []
  const recent = (history.messages ?? []).filter((item) => item.from !== MUTSUMI.name && !item.text.includes(MUTSUMI.mention))
  if (!recent.length) lines.push('……没有能看的消息。')
  else {
    const speakers = [...new Set(recent.map((item) => item.from))]
    lines.push(`……看完了。${recent.length} 条，${speakers.join('、')} 在说话。`)
    for (const item of recent.slice(-3)) lines.push(`- ${item.from}：${clip(item.text, 30)}`)
  }
  const created = todosDone?.created ?? []
  if (created.length) {
    lines.push('待办：')
    for (const item of created) lines.push(`${item.id}. ${item.task}${item.owner ? `（${item.owner}）` : ''}`)
  } else if (wantsTodo) lines.push('……没看到待办。')
  if (history.hidden) lines.push(`……有 ${history.hidden} 条没授权，没看。`)
  return call('post_message', { text: lines.join('\n') })
}

export function createCharacters(models, { everyone, logFile, agentNodes, log = console.log }) {
  const consent = new Set()
  const joinedAt = new WeakMap()
  const publicLog = []
  const directLogs = new Map()
  const todos = new Map()
  const running = new Map()
  const lastCall = new WeakMap()
  const counters = { sequence: 0, todo: 0 }

  function broadcastAll(event) {
    for (const target of everyone()) if (target.isOpen()) target.send(event)
  }

  function remember(log, entry, limit) {
    log.push(entry)
    if (log.length > limit) log.shift()
  }

  function directLog(userId) {
    let log = directLogs.get(userId)
    if (!log) directLogs.set(userId, log = [])
    return log
  }

  function consentList() {
    return [...consent]
  }

  function publishConsent() {
    broadcastAll({ type: 'ai:consent', userIds: consentList() })
  }

  function makeTools(context) {
    const { session, conversationId, isPublic, trigger } = context
    const requester = session.user

    return {
      read_chat_history({ scope = 'current', limit = 30 }) {
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 30, 1), 50)
        if (scope === 'public' || isPublic) {
          const since = joinedAt.get(session) ?? 0
          const visible = []
          let hidden = 0
          for (const item of publicLog) {
            if (item.sequence <= since || item.messageId === trigger.messageId) continue
            const allowed = item.senderId === MUTSUMI.id || item.senderId === requester.id || consent.has(item.senderId)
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
        const messages = directLog(requester.id).filter((item) => item.messageId !== trigger.messageId)
        return {
          conversation: `与 ${requester.name} 的私聊`,
          authorizedMembers: [requester.name],
          hidden: 0,
          messages: messages.slice(-count).map(({ from, text, sentAt }) => ({ from, text: clip(text, 300), sentAt })),
        }
      },

      create_todo({ items }) {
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
        return { owner: requester.name, nodes: nodes.map(({ name, ip, tools }) => ({ name, ip, tools })) }
      },

      async call_node_tool({ node, tool, arguments: args = {} }) {
        if (!agentNodes) throw new Error('服务端未启用 Agent 节点。')
        if (typeof node !== 'string' || typeof tool !== 'string') throw new Error('node 与 tool 须为字符串。')
        const result = await agentNodes.call(requester.id, node, tool, args ?? {}, { signal: context.controller.signal })
        return { node, tool, result }
      },

      post_message({ text }) {
        if (context.posted) throw new Error('本轮已经发送过回复。')
        if (typeof text !== 'string' || !text.trim()) throw new Error('text 不能为空。')
        const message = postAs(context, clip(text.trim(), 1000))
        context.posted = message
        return { messageId: message.messageId, conversation: isPublic ? '公共聊天室' : `与 ${requester.name} 的私聊` }
      },
    }
  }

  function postAs(context, text) {
    const message = {
      messageId: randomUUID(),
      conversationId: context.conversationId,
      sender: CHARACTER_USER,
      recipient: context.isPublic ? null : context.session.user,
      text,
      sentAt: new Date().toISOString(),
      agentRunId: context.runId,
    }
    if (context.isPublic) {
      remember(publicLog, { sequence: ++counters.sequence, messageId: message.messageId, senderId: MUTSUMI.id, from: MUTSUMI.name, text, sentAt: message.sentAt }, PUBLIC_LOG_LIMIT)
      broadcastAll({ type: 'message', message })
    } else {
      remember(directLog(context.session.user.id), { messageId: message.messageId, senderId: MUTSUMI.id, from: MUTSUMI.name, text, sentAt: message.sentAt }, DIRECT_LOG_LIMIT)
      context.session.send({ type: 'message', message })
    }
    return message
  }

  function buildMessages(context) {
    const { session, isPublic, trigger } = context
    const requester = session.user
    const members = [...everyone()].map((target) => target.user).filter(Boolean)
    const authorized = members.filter((user) => consent.has(user.id)).map((user) => user.name)
    const scene = isPublic
      ? `当前会话：公共聊天室。在线成员：${members.map((user) => user.name).join('、')}。已授权你读取发言的成员：${authorized.join('、') || '无'}（@你的人本次视为授权自己的发言）。${requester.name} 在群里 @ 了你。`
      : `当前会话：你和 ${requester.name} 的私聊。`
    const messages = [{ role: 'system', content: `${PERSONA}\n\n${scene}\n现在时间：${new Date().toLocaleString('zh-CN', { hour12: false })}。` }]
    const memory = isPublic
      ? publicLog.filter((item) => item.messageId !== trigger.messageId && (item.senderId === MUTSUMI.id || item.text.includes(MUTSUMI.mention)))
        .slice(-PUBLIC_MEMORY_TURNS * 2)
      : directLog(requester.id).filter((item) => item.messageId !== trigger.messageId).slice(-MEMORY_TURNS)
    for (const item of memory) {
      messages.push(item.senderId === MUTSUMI.id
        ? { role: 'assistant', content: item.text }
        : { role: 'user', content: isPublic ? `${item.from}：${item.text}` : item.text })
    }
    messages.push({ role: 'user', content: isPublic ? `${requester.name}：${trigger.text}` : trigger.text })
    return messages
  }

  function publishRun(context, extra = {}) {
    if (context.controller.signal.aborted && extra.status !== 'cancelled') return
    const event = {
      type: 'ai:agent',
      runId: context.runId,
      conversationId: context.conversationId,
      characterId: MUTSUMI.id,
      requestedBy: context.session.user.name,
      provider: context.provider.name,
      model: context.provider.model,
      status: context.status,
      steps: context.steps.map((step) => ({ ...step, result: step.preview })),
      ...extra,
    }
    if (context.isPublic) broadcastAll(event)
    else context.session.send(event)
  }

  function preview(name, result) {
    if (name !== 'read_chat_history' || !Array.isArray(result?.messages)) return result
    return {
      ...result,
      messages: result.messages.slice(-12).map(({ from, text }) => ({ from, text: clip(text, 60) })),
      returned: result.messages.length,
    }
  }

  function record(context, step) {
    const line = { at: new Date().toISOString(), runId: context.runId, conversationId: context.conversationId, requestedBy: context.session.user.name, model: `${context.provider.id}/${context.provider.model}`, ...step }
    delete line.preview
    log(`[若叶睦 ${context.runId.slice(0, 8)}] ${step.name} ${JSON.stringify(step.arguments)} → ${step.status} ${step.ms}ms${step.error ? ` ${step.error}` : ''}`)
    if (logFile) void appendFile(logFile, `${JSON.stringify(line)}\n`).catch(() => {})
  }

  async function run(context) {
    const tools = makeTools(context)
    const messages = buildMessages(context)
    const { signal } = context.controller
    try {
      for (let step = 0; step < MAX_STEPS && !context.posted; step += 1) {
        const reply = await models.chat(context.provider.id, { messages, tools: TOOLS, signal, maxTokens: 800, demo: demoPlanner })
        signal.throwIfAborted()
        if (!reply.toolCalls.length) {
          context.finalText = reply.content
          break
        }
        messages.push({
          role: 'assistant',
          content: reply.content || null,
          tool_calls: reply.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
        })
        for (const call of reply.toolCalls) {
          const started = Date.now()
          const args = parseArguments(call.arguments)
          const entry = { id: call.id, name: call.name, arguments: args ?? call.arguments, origin: 'model' }
          let result
          try {
            if (!Object.hasOwn(tools, call.name)) throw new Error(`未知工具 ${call.name}。`)
            if (args === null) throw new Error('参数不是合法的 JSON。')
            result = await tools[call.name](args)
            Object.assign(entry, { status: 'ok', preview: preview(call.name, result) })
          } catch (error) {
            result = { error: error.message }
            Object.assign(entry, { status: 'error', error: error.message, preview: result })
          }
          entry.ms = Date.now() - started
          context.steps.push(entry)
          record(context, entry)
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
          publishRun(context)
        }
      }
      if (!context.posted) {
        // 模型没有调用 post_message 时由服务端代发最终文本，并在记录中标明来源。
        const text = clip((context.finalText || '……').trim() || '……', 1000)
        const started = Date.now()
        const message = postAs(context, text)
        context.posted = message
        const entry = { id: 'server_fallback', name: 'post_message', arguments: { text }, origin: 'server', status: 'ok', ms: Date.now() - started }
        entry.preview = { messageId: message.messageId, note: '模型未调用 post_message，由服务端代发最终回复。' }
        context.steps.push(entry)
        record(context, entry)
      }
      context.status = 'done'
      context.release()
      publishRun(context, { messageId: context.posted.messageId })
    } catch (error) {
      context.release()
      if (signal.aborted) {
        context.status = 'cancelled'
        publishRun(context, { status: 'cancelled' })
        return
      }
      context.status = 'error'
      log(`[若叶睦 ${context.runId.slice(0, 8)}] 失败：${error.message}`)
      publishRun(context, { error: error.message })
    }
  }

  function start(session, trigger, { isPublic, providerId }) {
    const conversationId = trigger.conversationId
    const notice = (text) => session.send({ type: 'ai:assistant', id: randomUUID(), conversationId, kind: isPublic ? 'public' : 'private', triggerId: trigger.messageId, status: 'error', privateNotice: true, text })
    const provider = models.catalog.find((item) => item.id === (providerId ?? models.defaultAssistant) && item.available)
    if (!provider || typeof models.chat !== 'function') {
      notice('若叶睦使用的模型尚未配置。')
      return
    }
    const key = conversationId
    const coolingDown = isPublic && Date.now() - (lastCall.get(session) ?? 0) < TRIGGER_COOLDOWN
    if (running.has(key) || coolingDown) {
      notice('……睦还在想上一句。请稍后再说。')
      return
    }
    const context = {
      runId: randomUUID(),
      session,
      conversationId,
      isPublic,
      trigger,
      provider,
      controller: new AbortController(),
      steps: [],
      status: 'running',
      posted: null,
      release: () => {
        if (running.get(key) === context) running.delete(key)
      },
    }
    lastCall.set(session, Date.now())
    running.set(key, context)
    publishRun(context)
    void run(context).finally(context.release)
    return context.runId
  }

  return {
    connect(session) {
      joinedAt.set(session, counters.sequence)
    },

    disconnect(session) {
      for (const [key, context] of running) {
        if (context.session !== session) continue
        // 公共会话的回复对其他成员仍然有意义；私聊发起人离线后取消。
        if (context.isPublic) continue
        context.controller.abort()
        running.delete(key)
      }
    },

    consent: consentList,

    setConsent(session, granted) {
      if (typeof granted === 'boolean') {
        if (granted) consent.add(session.user.id)
        else consent.delete(session.user.id)
        publishConsent()
      }
      return { granted: consent.has(session.user.id), userIds: consentList() }
    },

    // 公共消息：全部进入日志，@若叶睦 时启动一轮。
    observePublic(session, message, providerId) {
      remember(publicLog, {
        sequence: ++counters.sequence,
        messageId: message.messageId,
        senderId: message.sender.id,
        from: message.sender.name,
        text: message.text,
        sentAt: message.sentAt,
      }, PUBLIC_LOG_LIMIT)
      const mention = new RegExp(`(?<!@)${MUTSUMI.mention}(?=$|[\\s\\p{P}\\p{S}])`, 'u')
      if (message.conversationId !== PUBLIC_CONVERSATION || !mention.test(message.text)) return null
      return start(session, message, { isPublic: true, providerId })
    },

    // 私聊若叶睦：每条消息都会得到回复。
    direct(session, message, providerId) {
      remember(directLog(session.user.id), {
        messageId: message.messageId,
        senderId: session.user.id,
        from: session.user.name,
        text: message.text,
        sentAt: message.sentAt,
      }, DIRECT_LOG_LIMIT)
      return start(session, message, { isPublic: false, providerId })
    },
  }
}
