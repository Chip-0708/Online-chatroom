import { randomUUID } from 'node:crypto'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'
import { MAX_FRAME_BYTES } from '../shared/frames.js'

import { AI_CHARACTERS, findAiCharacter, isAiCharacterId } from '../shared/ai.js'
import { CHARACTER_USER, createCharacters } from './ai-characters.js'
import { createAgentNodes } from './agent-nodes.js'
import { createModels } from './ai-models.js'
import { createTeamChat } from './ai-team.js'
import { ChatError } from './chat-error.js'
import { FEATURES } from './features/index.js'

export { ChatError } from './chat-error.js'

function credentials(payload, { register = false } = {}) {
  const name = typeof payload?.name === 'string' ? payload.name.trim() : ''
  const password = payload?.password
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(name)) {
    throw new ChatError('INVALID_NAME', '账号使用 3–20 位字母、数字或下划线。')
  }
  if (register) {
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new ChatError('INVALID_PASSWORD', '密码须为 8–128 个字符。')
    }
  } else if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
    // 登录只要求非空：早期创建的短密码账号仍然可以正常登录。
    throw new ChatError('INVALID_PASSWORD', '请输入密码。')
  }
  return { name, password }
}

export function createChat(accounts, models = createModels(), { agentLog, relay = null, features = FEATURES, retrievalFetch } = {}) {
  const online = new Map()
  const team = createTeamChat(models)
  const agentNodes = createAgentNodes({
    onChange(ownerId) {
      online.get(ownerId)?.send({ type: 'nodes', nodes: agentNodes.list(ownerId) })
    },
  })
  const characters = createCharacters(models, {
    everyone: () => online.values(),
    logFile: agentLog,
    agentNodes,
    retrievalFetch,
    onMessage: persistMessage,
  })

  // 功能模块（server/features/）：按请求类型分发，并接收登录、断开和公共消息事件。
  const context = {
    online,
    models,
    agentNodes,
    relay,
    ChatError,
    broadcast(event) {
      for (const session of online.values()) if (session.isOpen()) session.send(event)
    },
    sendTo(userId, event) {
      const session = online.get(userId)
      if (session?.isOpen()) session.send(event)
    },
  }
  const modules = features.map((create) => create(context))
  const chatCommands = modules.filter((module) => module.onChatCommand)
  const handlers = new Map()
  for (const module of modules) {
    for (const [type, handler] of Object.entries(module.requests ?? {})) {
      if (handlers.has(type)) throw new Error(`请求类型 ${type} 被重复注册`)
      handlers.set(type, { handler, open: module.publicRequests?.includes(type) ?? false })
    }
  }
  function notify(hook, ...args) {
    for (const module of modules) {
      try {
        module[hook]?.(...args)
      } catch (error) {
        console.error(`[${module.name ?? 'feature'}] ${hook}:`, error)
      }
    }
  }

  function persistMessage(message) {
    const seq = accounts.saveMessage?.(message)
    if (seq) message.seq = seq
  }

  function publishPresence() {
    const users = Array.from(online.values(), (session) => session.user)
    for (const session of online.values()) {
      session.send({ type: 'presence', users })
    }
  }

  function publishMessage(session, payload) {
    const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
    if (!text || text.length > 2000) {
      throw new ChatError('INVALID_MESSAGE', '消息须为 1–2000 个字符。')
    }

    const { user } = session
    const to = payload.to
    const providerId = payload.assistantProvider ?? models.defaultAssistant
    const { replyToId } = payload
    function resolveReply(conversationId) {
      if (replyToId === undefined) return null
      const referenced = typeof replyToId === 'string' && accounts.findMessageInConversation?.(replyToId, conversationId)
      if (!referenced) throw new ChatError('INVALID_REPLY', '找不到当前会话中被引用的消息。')
      return referenced
    }

    // 私聊 AI 角色：消息只回给发送者，由角色模块生成回复。
    if (isAiCharacterId(to)) {
      const targetCharacter = findAiCharacter(to)
      if (!targetCharacter) {
        throw new ChatError('INVALID_RECIPIENT', '找不到这个 AI 角色。')
      }
      const conversationId = privateConversationId(user.id, to)
      const repliedTo = resolveReply(conversationId)
      const message = {
        messageId: randomUUID(),
        conversationId,
        sender: user,
        recipient: { id: targetCharacter.id, name: targetCharacter.name, icon: targetCharacter.icon, bot: true },
        text,
        sentAt: new Date().toISOString(),
        ...(repliedTo && { replyToId }),
      }
      if (chatCommands.some((module) => module.onChatCommand(session, message))) return
      persistMessage(message)
      session.send({ type: 'message', message })
      characters.direct(session, message, providerId)
      return
    }
    let conversationId = PUBLIC_CONVERSATION
    let recipient = null
    let recipientSession = null

    if (to !== null) {
      if (typeof to !== 'string' || to === user.id) {
        throw new ChatError('INVALID_RECIPIENT', '请选择要私聊的用户。')
      }
      recipientSession = online.get(to)
      recipient = recipientSession?.user ?? accounts.findUser(to)
      if (!recipient) throw new ChatError('INVALID_RECIPIENT', '找不到这个用户。')
      conversationId = privateConversationId(user.id, recipient.id)
    }

    const repliedTo = resolveReply(conversationId)
    const event = {
      type: 'message',
      message: {
        messageId: randomUUID(),
        conversationId,
        sender: user,
        recipient,
        text,
        sentAt: new Date().toISOString(),
        ...(repliedTo && { replyToId }),
      },
    }
    if (chatCommands.some((module) => module.onChatCommand(session, event.message))) return
    const participants = recipientSession ? [session, recipientSession] : [session]
    function broadcast(update) {
      const recipients = recipient ? participants : online.values()
      for (const target of recipients) if (target.isOpen()) target.send(update)
    }
    persistMessage(event.message)
    broadcast(event)
    if (!recipient) {
      characters.observePublic(session, event.message, providerId, repliedTo)
      notify('onPublicMessage', session, event.message)
    } else {
      characters.observePrivate(session, event.message, participants, broadcast, providerId, repliedTo)
    }
  }

  return {
    async handle(session, { type, payload }) {
      switch (type) {
        case 'register': {
          if (session.user) throw new ChatError('ALREADY_LOGGED_IN', '当前连接已经登录。')
          const { name, password } = credentials(payload, { register: true })
          if (!await accounts.register(name, password)) {
            throw new ChatError('NAME_TAKEN', '这个账号已被注册。')
          }
          return null
        }
        case 'login': {
          if (session.user || agentNodes.isNode(session)) throw new ChatError('ALREADY_LOGGED_IN', '当前连接已经登录。')
          const { name, password } = credentials(payload)
          const user = await accounts.authenticate(name, password)
          if (!user) throw new ChatError('INVALID_CREDENTIALS', '账号或密码错误。')
          if (!session.isOpen()) return null
          if (online.has(user.id)) {
            throw new ChatError('DUPLICATE_LOGIN', '这个账号已经在线。')
          }

          session.user = user
          online.set(user.id, session)
          characters.connect(session)
          publishPresence()
          const history = accounts.recentMessagesForUser(user.id, PUBLIC_CONVERSATION, 150)
          const frameBudget = MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify({ type: 'history', userId: user.id, messages: [] }))
          let messages = []
          let remaining = frameBudget
          for (const message of history) {
            const bytes = Buffer.byteLength(JSON.stringify(message)) + 1
            if (messages.length && remaining < bytes) {
              session.send({ type: 'history', userId: user.id, messages })
              messages = []
              remaining = frameBudget
            }
            messages.push(message)
            remaining -= bytes
          }
          if (messages.length) session.send({ type: 'history', userId: user.id, messages })
          notify('onLogin', session)
          return user
        }
        // Agent 节点：以所有者账号认证，但不进入在线列表。
        case 'node:attach': {
          if (session.user || agentNodes.isNode(session)) throw new ChatError('ALREADY_LOGGED_IN', '当前连接已经登录。')
          const { name, password } = credentials(payload)
          const owner = await accounts.authenticate(name, password)
          if (!owner) throw new ChatError('INVALID_CREDENTIALS', '账号或密码错误。')
          if (!session.isOpen()) return null
          return agentNodes.attach(session, owner, payload.node)
        }
        case 'node:result':
          if (!agentNodes.isNode(session)) throw new ChatError('NOT_A_NODE', '当前连接不是 Agent 节点。')
          agentNodes.result(session, payload)
          return null
        case 'conversations:list':
        case 'conversations:history':
        case 'conversations:read': {
          if (!session.user) throw new ChatError('LOGIN_REQUIRED', '请先登录。')
          const userId = session.user.id
          if (type === 'conversations:list') return { conversations: accounts.listConversations(userId) }
          const { conversationId, messageId } = payload ?? {}
          if (typeof conversationId !== 'string' || conversationId.length > 100) throw new ChatError('INVALID_CONVERSATION', '会话参数无效。')
          let result
          if (type === 'conversations:history') {
            const before = Number.isSafeInteger(payload.before) && payload.before > 0 ? payload.before : Number.MAX_SAFE_INTEGER
            const limit = Number.isSafeInteger(payload.limit) ? Math.min(8, Math.max(1, payload.limit)) : 8
            result = accounts.conversationHistory(userId, conversationId, before, limit)
          } else if (typeof messageId === 'string' && messageId.length <= 64) {
            result = accounts.markConversationRead(userId, conversationId, messageId)
          }
          if (!result) throw new ChatError('CONVERSATION_NOT_FOUND', '找不到可访问的会话或消息。')
          return result
        }
        case 'send':
        case 'ai:catalog':
        case 'ai:start':
        case 'ai:stop':
        case 'ai:consent':
          if (!session.user) throw new ChatError('LOGIN_REQUIRED', '请先登录。')
          if (type === 'ai:catalog') {
            return {
              providers: models.catalog,
              defaultAssistant: models.defaultAssistant,
              consent: characters.consent(),
              nodes: agentNodes.list(session.user.id),
            }
          }
          if (type === 'ai:consent') return characters.setConsent(session, payload?.granted)
          if (type === 'ai:start') return team.start(session, payload)
          if (type === 'ai:stop') return team.stop(session, payload?.runId)
          publishMessage(session, payload)
          return null
        default: {
          const entry = handlers.get(type)
          if (!entry) throw new ChatError('UNKNOWN_REQUEST', '服务端不支持该操作。')
          if (!entry.open && !session.user) throw new ChatError('LOGIN_REQUIRED', '请先登录。')
          return (await entry.handler(session, payload)) ?? null
        }
      }
    },

    disconnect(session) {
      agentNodes.detach(session)
      notify('onDisconnect', session)
      if (session.user && online.get(session.user.id) === session) {
        online.delete(session.user.id)
        team.disconnect(session)
        characters.disconnect(session)
        publishPresence()
      }
    },
  }
}
