import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { GROUP_HELPER, MUTSUMI, SPARK, isAiCharacterId } from '../../shared/ai.js'
import { PUBLIC_CONVERSATION } from '../../shared/messages.js'
import { PERSONAS, getPersona, matchMention, personaUser } from './personas.js'
import { clip, createToolRegistry } from './tools.js'

const PUBLIC_LOG_LIMIT = 200
const DIRECT_LOG_LIMIT = 60
const PRIVATE_LOG_LIMIT = 60
const MAX_STEPS = 6
const OMP_TIMEOUT_MS = 120_000
const TRIGGER_COOLDOWN = 1500
const MAX_QUEUED_PER_AGENT = 4

const TASK_PATTERN = /(要|需要|记得|负责|截止|之前|明天|后天|下周|周[一二三四五六日天]|提交|完成|准备|交|todo|待办)/i
const NODE_PATTERN = /(节点|电脑|机器|服务器|状态|负载|内存|显卡|GPU|CPU|文件|目录)/i
const SUMMARY_PATTERN = /(总结|摘要|概括|待办|todo|整理|回顾|聊了什么|说了什么|说了啥|聊了啥|发生了什么)/i

const NODE_TOOLS = new Set(['list_nodes', 'discover_nodes', 'call_node_tool'])

export function parseArguments(raw) {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return null
  }
}

// 本地演示：没有云端模型时，按人设与规则决定下一步调用哪个工具。工具仍由服务端真实执行。
export function makeDemoPlanner(persona, { followup = false } = {}) {
  const allowed = new Set(persona.tools)

  return function demoPlanner(messages) {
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

    // 节点查询（仅对白名单含 list_nodes 和 call_node_tool 的人设）
    if (allowed.has('list_nodes') && allowed.has('call_node_tool')) {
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
    }

    // 小火人：总是先读取授权聊天记录再接梗
    if (persona.id === SPARK.id) {
      if (!lastTool) return call('read_chat_history', { scope: 'current', limit: 20 })
      const history = toolResult('read_chat_history') ?? { messages: [], hidden: 0 }
      const recent = (history.messages ?? []).filter((item) => !isBotName(item.from) && !item.text.includes(SPARK.mention))
      const cleaned = instruction.replace(SPARK.mention, '').replace(/^[^：:]+[：:]/, '').trim()
      const lastTopic = recent.at(-1)?.text.slice(0, 70)
      const topic = cleaned.slice(0, 70) || lastTopic || ''
      let text = topic
        ? `啪嗒，火苗冒头！刚聊到「${topic}」，你们各给它配一个表情，我来猜谁更贴题 🔥`
        : '啪嗒！给我个话题，我来接梗 🔥'
      if (history.hidden) text += `（有 ${history.hidden} 条未授权发言没看）`
      return call('post_message', { text })
    }

    // 群聊助手：总是先读取授权聊天记录，必要时整理待办
    if (persona.id === GROUP_HELPER.id) {
      if (!lastTool) {
        const scope = /群|公共|大家/.test(instruction) ? 'public' : 'current'
        return call('read_chat_history', { scope, limit: 30 })
      }
      const history = toolResult('read_chat_history') ?? { messages: [], hidden: 0 }
      const todosDone = toolResult('create_todo')
      const recent = (history.messages ?? []).filter((item) => !isBotName(item.from) && !item.text.includes(GROUP_HELPER.mention))
      const candidates = recent.filter((item) => TASK_PATTERN.test(item.text)).slice(-6)
      if (wantsTodo && allowed.has('create_todo') && candidates.length && !todosDone) {
        return call('create_todo', { items: candidates.map((item) => ({ task: clip(item.text, 40), owner: item.from })) })
      }
      const lines = []
      if (!recent.length) {
        const cleaned = instruction.replace(GROUP_HELPER.mention, '').replace(/^[^：:]+[：:]/, '').trim()
        lines.push(cleaned ? `收到关于「${clip(cleaned, 40)}」的请求，目前暂无可引用的授权聊天记录。` : '我到啦。发个话题给我，我来帮大家整理。')
      } else {
        const speakers = [...new Set(recent.map((item) => item.from))]
        lines.push(`已整理最近 ${recent.length} 条授权发言（参与成员：${speakers.join('、')}）：`)
        for (const item of recent.slice(-3)) lines.push(`- ${item.from}：${clip(item.text, 40)}`)
      }
      const created = todosDone?.created ?? []
      if (created.length) {
        lines.push('新增待办：')
        for (const item of created) lines.push(`${item.id}. ${item.task}${item.owner ? `（${item.owner}）` : ''}`)
      }
      if (history.hidden) lines.push(`注：有 ${history.hidden} 条未授权发言未纳入统计。`)
      return call('post_message', { text: lines.join('\n') })
    }

    // 若叶睦及其他人设的默认演示逻辑
    if (!lastTool) {
      if ((wantsSummary || followup) && allowed.has('read_chat_history')) {
        const scope = /群|公共|大家/.test(instruction) ? 'public' : 'current'
        return call('read_chat_history', { scope, limit: 30 })
      }
      let reply = persona.fallbackText || '……嗯。'
      if (persona.id === MUTSUMI.id) {
        reply = '……嗯。'
        if (/黄瓜/.test(instruction)) reply = '……黄瓜，今天刚摘的。要吗。'
        else if (/吉他|练习|乐队|演出/.test(instruction)) reply = '……练了。手指有点疼。'
        else if (/祥|小祥/.test(instruction)) reply = '……小祥，最近很累。'
        else if (/你好|在吗|hello|hi/i.test(instruction)) reply = '……在。'
        else if (/喜欢/.test(instruction)) reply = '……黄瓜。还有吉他。'
      }
      return call('post_message', { text: reply })
    }

    const history = toolResult('read_chat_history') ?? { messages: [], hidden: 0 }
    const todosDone = toolResult('create_todo')
    const mentionTag = persona.triggers.mention
    const candidates = (history.messages ?? [])
      .filter((item) => item.from !== persona.name && TASK_PATTERN.test(item.text) && (!mentionTag || !item.text.includes(mentionTag)))
      .slice(-6)
    if (wantsTodo && allowed.has('create_todo') && candidates.length && !todosDone) {
      return call('create_todo', { items: candidates.map((item) => ({ task: clip(item.text, 40), owner: item.from })) })
    }

    const lines = []
    const recent = (history.messages ?? []).filter((item) => item.from !== persona.name && (!mentionTag || !item.text.includes(mentionTag)))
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
}

const BOT_NAMES = new Set(PERSONAS.map((persona) => persona.name))
function isBotName(name) {
  return BOT_NAMES.has(name)
}

function personaForReply(message, scope) {
  const persona = getPersona(message?.sender.id)
  if (persona?.triggers.mentionScopes.includes(scope)) return persona
  return null
}

export function createAgentRuntime(models, { everyone, logFile, agentNodes, onMessage, retrievalFetch, log = console.log }) {
  const consent = new Set()
  const joinedAt = new WeakMap()
  const counters = { sequence: 0, todo: 0 }
  const publicLog = []
  const directLogs = new Map()
  const privateLogs = new Map()
  const todos = new Map()
  const lanes = new Map()
  const lastCall = new WeakMap()

  function broadcastAll(event) {
    for (const target of everyone()) if (target.isOpen()) target.send(event)
  }

  function remember(targetLog, entry, limit) {
    targetLog.push(entry)
    if (targetLog.length > limit) targetLog.shift()
  }

  function directLog(userId, personaId = MUTSUMI.id) {
    const key = `${userId}:${personaId}`
    let targetLog = directLogs.get(key)
    if (!targetLog) directLogs.set(key, targetLog = [])
    return targetLog
  }

  function privateLog(conversationId) {
    let targetLog = privateLogs.get(conversationId)
    if (!targetLog) privateLogs.set(conversationId, targetLog = [])
    return targetLog
  }

  function consentList() {
    return [...consent]
  }

  function publishConsent() {
    broadcastAll({ type: 'ai:consent', userIds: consentList() })
  }

  function deliver(context, event) {
    if (context.scope === 'public') {
      broadcastAll(event)
    } else if (context.scope === 'private') {
      if (context.broadcast) context.broadcast(event)
      else for (const target of context.participants ?? [context.session]) if (target.isOpen()) target.send(event)
    } else {
      if (context.session.isOpen()) context.session.send(event)
    }
  }

  function postAs(context, text) {
    const { persona, scope, conversationId, session, runId } = context
    const sender = personaUser(persona)
    const message = {
      messageId: randomUUID(),
      conversationId,
      sender,
      recipient: scope === 'direct' ? session.user : null,
      text,
      sentAt: new Date().toISOString(),
      agentRunId: runId,
      replyToId: context.trigger.messageId,
      ...(context.ownerOnly && { transient: true }),
    }
    const entry = {
      sequence: ++counters.sequence,
      messageId: message.messageId,
      senderId: persona.id,
      from: persona.name,
      text,
      sentAt: message.sentAt,
    }
    if (context.ownerOnly) {
      if (session.isOpen()) session.send({ type: 'message', message })
      return message
    }
    if (scope === 'public') {
      remember(publicLog, entry, PUBLIC_LOG_LIMIT)
    } else if (scope === 'private') {
      remember(privateLog(conversationId), entry, PRIVATE_LOG_LIMIT)
    } else {
      remember(directLog(session.user.id, persona.id), entry, DIRECT_LOG_LIMIT)
    }
    onMessage?.(message)
    deliver(context, { type: 'message', message })
    return message
  }

  function buildMessages(context) {
    const { persona, session, scope, trigger, participants } = context
    const requester = session.user
    let scene

    if (scope === 'public') {
      const members = [...everyone()].map((target) => target.user).filter(Boolean)
      const authorized = members.filter((user) => user.id === requester.id || consent.has(user.id)).map((user) => user.name)
      scene = `当前会话：公共聊天室。在线成员：${members.map((user) => user.name).join('、')}。已授权你读取发言的成员：${authorized.join('、') || '无'}（@你的人本次视为授权自己的发言）。${requester.name} 在群里 @ 了你。`
    } else if (scope === 'private') {
      const members = (participants ?? [session]).map((target) => target.user).filter(Boolean)
      const authorized = members.filter((user) => user.id === requester.id || consent.has(user.id)).map((user) => user.name)
      scene = `当前会话：两人私聊（成员：${members.map((user) => user.name).join('、')}）。已授权你读取发言的成员：${authorized.join('、') || '无'}（@你的人本次视为授权自己的发言）。${requester.name} 在私聊里 @ 了你。`
    } else {
      scene = `当前会话：你和 ${requester.name} 的私聊。`
    }

    if (trigger.replyToId) scene += ' 当前请求引用了一条消息。需要使用被引用内容时，通过 read_chat_history 的 repliedTo 字段读取。'

    const messages = [{
      role: 'system',
      content: `${persona.prompt}\n\n${scene}\n现在时间：${new Date().toLocaleString('zh-CN', { hour12: false })}。`,
    }]
    messages.push({ role: 'user', content: scope === 'direct' ? trigger.text : `${requester.name}：${trigger.text}` })
    return messages
  }

  function publishRun(context, extra = {}) {
    if (context.controller.signal.aborted && extra.status !== 'cancelled') return
    const event = {
      type: 'ai:agent',
      runId: context.runId,
      conversationId: context.conversationId,
      characterId: context.persona.id,
      characterName: context.persona.name,
      characterIcon: context.persona.icon,
      requestedBy: context.session.user.name,
      engine: context.engine,
      provider: context.provider.name,
      model: context.provider.model,
      status: context.status,
      steps: context.steps.map((step) => ({ ...step, result: step.preview })),
      ...extra,
    }
    if (context.ownerOnly && context.scope !== 'direct') {
      if (context.session.isOpen()) context.session.send(event)
      const sharedEvent = {
        ...event,
        steps: [],
        error: event.error ? '节点操作未完成。' : undefined,
        messageId: undefined,
      }
      const audience = context.scope === 'public' ? everyone() : context.participants ?? []
      for (const target of audience) {
        if (target !== context.session && target.isOpen()) target.send(sharedEvent)
      }
    } else {
      deliver(context, event)
    }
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
    const line = {
      at: new Date().toISOString(),
      runId: context.runId,
      characterId: context.persona.id,
      conversationId: context.conversationId,
      requestedBy: context.session.user.name,
      engine: context.engine,
      model: `${context.provider.id}/${context.provider.model}`,
      ...step,
    }
    delete line.preview
    if (NODE_TOOLS.has(step.name)) delete line.arguments
    log(`[${context.persona.name} ${context.runId.slice(0, 8)}] ${step.name} ${line.arguments === undefined ? '' : JSON.stringify(line.arguments)} → ${step.status} ${step.ms}ms${step.error ? ` ${step.error}` : ''}`)
    if (logFile) void appendFile(logFile, `${JSON.stringify(line)}\n`).catch(() => {})
  }

  const sharedState = {
    everyone,
    consent,
    joinedAt,
    publicLog,
    directLog,
    privateLog,
    todos,
    counters,
    agentNodes,
    retrievalFetch,
    isBotSender: isAiCharacterId,
  }

  async function run(context) {
    context.postAs = postAs
    context.publishNodeOperation = (operation) => {
      const { session, conversationId, persona, scope } = context
      if (!session.isOpen()) return
      session.send({
        type: operation.status === 'pending' ? 'message' : 'message:update',
        message: {
          messageId: operation.id,
          conversationId,
          sender: personaUser(persona),
          recipient: scope === 'direct' ? session.user : null,
          text: '',
          sentAt: new Date().toISOString(),
          nodeOperation: operation,
        },
      })
    }
    const { signal } = context.controller
    const deadline = context.engine === 'omp' ? AbortSignal.timeout(OMP_TIMEOUT_MS) : null
    context.toolSignal = deadline ? AbortSignal.any([signal, deadline]) : signal
    const registry = createToolRegistry(context, sharedState)
    const messages = buildMessages(context)
    async function invoke({ id, name, args, raw }) {
      context.toolSignal.throwIfAborted()
      const started = Date.now()
      const nodeTool = NODE_TOOLS.has(name) && registry.isAllowed(name)
      if (nodeTool && context.scope !== 'direct') context.ownerOnly = true
      const entry = { id, name, arguments: nodeTool ? undefined : args ?? raw, origin: 'model' }
      let value
      try {
        if (args === null) throw new Error('参数不是合法的 JSON。')
        value = await registry.invoke(name, args)
        Object.assign(entry, { status: 'ok', preview: preview(name, value) })
      } catch (error) {
        value = { error: error.message }
        Object.assign(entry, { status: 'error', error: error.message, preview: value })
      }
      context.toolSignal.throwIfAborted()
      entry.ms = Date.now() - started
      context.steps.push(entry)
      record(context, entry)
      publishRun(context)
      return { value, isError: entry.status === 'error', terminal: Boolean(context.posted) }
    }
    try {
      if (context.engine === 'omp') {
        context.finalText = await models.runAgent(context.provider.id, {
          system: messages[0].content,
          input: messages[1].content,
          tools: registry.schemas,
          signal: context.toolSignal,
          invoke,
        })
      } else {
        const planner = makeDemoPlanner(context.persona, { followup: Boolean(context.trigger.replyToId) })
        for (let step = 0; step < MAX_STEPS && !context.posted; step += 1) {
          const reply = await models.chat(context.provider.id, {
            messages,
            tools: registry.schemas,
            signal,
            maxTokens: 800,
            demo: planner,
          })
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
            const result = await invoke({ id: call.id, name: call.name, args: parseArguments(call.arguments), raw: call.arguments })
            messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.value) })
            if (result.terminal) break
          }
        }
      }
      if (!context.posted) {
        // 模型没有调用 post_message 时由服务端代发最终文本，并在记录中标明来源。
        const fallback = context.persona.fallbackText || '……'
        const text = clip((context.finalText || fallback).trim() || fallback, 1000)
        const started = Date.now()
        const message = postAs(context, text)
        context.posted = message
        const entry = { id: 'server_fallback', name: 'post_message', arguments: { text }, origin: 'server', status: 'ok', ms: Date.now() - started }
        entry.preview = { messageId: message.messageId, note: '模型未调用 post_message，由服务端代发最终回复。' }
        context.steps.push(entry)
        record(context, entry)
      }
      context.status = 'done'
      publishRun(context, { messageId: context.posted.messageId })
    } catch (error) {
      if (signal.aborted) {
        context.status = 'cancelled'
        publishRun(context, { status: 'cancelled' })
        return
      }
      context.status = 'error'
      const message = deadline?.aborted ? 'Oh My Pi 请求超时，请重试。' : error.message
      log(`[${context.persona.name} ${context.runId.slice(0, 8)}] 失败：${message}`)
      publishRun(context, { error: message })
    }
  }

  function emitRunError(session, persona, conversationId, error) {
    if (!session.isOpen()) return
    session.send({
      type: 'ai:agent',
      runId: randomUUID(),
      conversationId,
      characterId: persona.id,
      characterName: persona.name,
      characterIcon: persona.icon,
      requestedBy: session.user.name,
      provider: '',
      model: '',
      status: 'error',
      steps: [],
      error,
    })
  }

  function advance(key, lane) {
    const context = lane.pending.shift()
    if (!context) {
      lanes.delete(key)
      return
    }
    lane.active = context
    context.status = 'running'
    publishRun(context)
    void run(context).finally(() => {
      if (lanes.get(key) === lane) advance(key, lane)
    })
  }

  function start(session, persona, trigger, { scope, providerId, participants = null, broadcast = null }) {
    const conversationId = trigger.conversationId
    const provider = models.catalog.find((item) => item.id === (providerId ?? models.defaultAssistant) && item.available)
    const useOmp = provider && provider.id !== 'demo' && typeof models.runAgent === 'function'
    if (!provider || (!useOmp && typeof models.chat !== 'function')) {
      emitRunError(session, persona, conversationId, `${persona.name}使用的模型尚未配置。`)
      return null
    }
    const key = `${conversationId}:${persona.id}`
    const coolingDown = scope !== 'direct' && Date.now() - (lastCall.get(session)?.get(persona.id) ?? 0) < TRIGGER_COOLDOWN
    const existing = lanes.get(key)
    const queueFull = existing && (existing.pending.length >= MAX_QUEUED_PER_AGENT || existing.pending.some((item) => item.session === session))
    if (coolingDown || (existing && (scope !== 'public' || queueFull))) {
      emitRunError(session, persona, conversationId, persona.busyText || `${persona.name}正在处理上一条请求，请稍后再试。`)
      return null
    }
    const context = {
      runId: randomUUID(),
      persona,
      session,
      conversationId,
      scope,
      participants,
      broadcast,
      trigger,
      provider,
      engine: useOmp ? 'omp' : provider.id === 'demo' ? 'demo' : 'model',
      controller: new AbortController(),
      steps: [],
      sequence: counters.sequence,
      status: 'queued',
      posted: null,
    }
    let sessionCalls = lastCall.get(session)
    if (!sessionCalls) lastCall.set(session, sessionCalls = new Map())
    sessionCalls.set(persona.id, Date.now())
    if (existing) {
      existing.pending.push(context)
      publishRun(context)
    } else {
      const lane = { active: null, pending: [context] }
      lanes.set(key, lane)
      advance(key, lane)
    }
    return context.runId
  }

  return {
    connect(session) {
      joinedAt.set(session, counters.sequence)
    },

    disconnect(session) {
      for (const [key, lane] of lanes) {
        const { active } = lane
        if (active.scope === 'public') {
          const index = lane.pending.findIndex((item) => item.session === session)
          if (index !== -1) {
            const [pending] = lane.pending.splice(index, 1)
            pending.status = 'cancelled'
            publishRun(pending)
          }
        } else if (active.session === session || active.participants?.includes(session)) {
          active.controller.abort()
          lanes.delete(key)
        }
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

    // 公共消息：全部进入公共日志，匹配公共人设 @ 触发统一运行时。
    observePublic(session, message, providerId, repliedTo) {
      remember(publicLog, {
        sequence: ++counters.sequence,
        messageId: message.messageId,
        senderId: message.sender.id,
        from: message.sender.name,
        text: message.text,
        sentAt: message.sentAt,
      }, PUBLIC_LOG_LIMIT)
      if (message.conversationId !== PUBLIC_CONVERSATION) return null
      const persona = matchMention(message.text, 'public')?.persona ?? personaForReply(repliedTo, 'public')
      if (!persona) return null
      return start(session, persona, message, { scope: 'public', providerId })
    },

    // 真人一对一私聊消息：进入该私聊日志，匹配私聊人设 @（如 @小火人）触发统一运行时。
    observePrivate(session, message, participants, broadcast, providerId, repliedTo) {
      remember(privateLog(message.conversationId), {
        sequence: ++counters.sequence,
        messageId: message.messageId,
        senderId: message.sender.id,
        from: message.sender.name,
        text: message.text,
        sentAt: message.sentAt,
      }, PRIVATE_LOG_LIMIT)
      const persona = matchMention(message.text, 'private')?.persona ?? personaForReply(repliedTo, 'private')
      if (!persona) return null
      return start(session, persona, message, { scope: 'private', providerId, participants, broadcast })
    },

    // 私聊任意 AI 人设：每条消息都会得到回复。
    direct(session, message, providerId) {
      const targetId = message.conversationId.split(':').find((part) => isAiCharacterId(part)) ?? MUTSUMI.id
      const persona = getPersona(targetId) ?? getPersona(MUTSUMI.id)
      if (!persona?.triggers.direct) return null
      remember(directLog(session.user.id, persona.id), {
        sequence: ++counters.sequence,
        messageId: message.messageId,
        senderId: session.user.id,
        from: session.user.name,
        text: message.text,
        sentAt: message.sentAt,
      }, DIRECT_LOG_LIMIT)
      return start(session, persona, message, { scope: 'direct', providerId })
    },
  }
}
