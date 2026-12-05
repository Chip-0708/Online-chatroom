import { randomUUID } from 'node:crypto'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'

import { createChatAssistants } from './ai-assistants.js'
import { createModels } from './ai-models.js'
import { createGroupAgent } from './group-agent.js'
import { createTeamChat } from './ai-team.js'
import { ChatError } from './chat-error.js'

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

export function createChat(accounts, models = createModels()) {
  const online = new Map()
  const assistants = createChatAssistants(models)
  const team = createTeamChat(models)
  const groupAgent = createGroupAgent(models, { broadcast: broadcastPublic, publishReply: publishAgentReply })

  function broadcastPublic(event) {
    let count = 0
    for (const target of online.values()) {
      if (!target.isOpen()) continue
      if (target.send(event) !== false) count += 1
    }
    return count
  }

  function publishAgentReply(taskId, text) {
    const messageId = randomUUID()
    const recipientCount = broadcastPublic({ type: 'message', message: {
      messageId, conversationId: PUBLIC_CONVERSATION, sender: { id: 'agent:group', name: '群聊 Agent' },
      recipient: null, text, sentAt: new Date().toISOString(), agentTaskId: taskId,
    } })
    return { messageId, recipientCount }
  }

  function publishPresence() {
    const users = Array.from(online.values(), (session) => session.user)
    for (const session of online.values()) {
      session.send({ type: 'presence', users })
    }
  }

  function privateAppearance(session, payload, update) {
    const { user } = session
    const peerId = payload?.peerId
    if (typeof peerId !== 'string' || peerId === user.id || peerId.length > 64) {
      throw new ChatError('INVALID_RECIPIENT', '请选择一位私聊对象。')
    }
    const peer = accounts.findUser(peerId)
    if (!peer) throw new ChatError('INVALID_RECIPIENT', '找不到这位私聊对象。')
    const conversationId = privateConversationId(user.id, peer.id)
    if (!update) return { conversationId, peer, ...accounts.appearance.get(conversationId) }

    const result = accounts.appearance.update(conversationId, user, payload.patch)
    if (!result) return { updated: false }
    const event = { type: 'dm:appearance', conversationId, ...result }
    session.send({ ...event, peer })
    const other = online.get(peer.id)
    if (other?.isOpen()) other.send({ ...event, peer: user })
    return { updated: true, revision: result.revision }
  }

  function publishMessage(session, payload) {
    const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
    if (!text || text.length > 2000) {
      throw new ChatError('INVALID_MESSAGE', '消息须为 1–2000 个字符。')
    }

    const { user } = session
    const to = payload.to
    let conversationId = PUBLIC_CONVERSATION
    let recipient = null

    if (to !== null) {
      if (typeof to !== 'string' || to === user.id) {
        throw new ChatError('INVALID_RECIPIENT', '请选择要私聊的用户。')
      }
      recipient = online.get(to)
      if (!recipient?.isOpen()) {
        throw new ChatError('RECIPIENT_OFFLINE', '对方已离线，消息未发送。')
      }
      conversationId = privateConversationId(user.id, recipient.user.id)
    }

    const event = {
      type: 'message',
      message: {
        messageId: randomUUID(),
        conversationId,
        sender: user,
        recipient: recipient?.user ?? null,
        text,
        sentAt: new Date().toISOString(),
      },
    }
    const participants = recipient ? [session, recipient] : [session]
    function broadcast(update) {
      if (!recipient) return broadcastPublic(update)
      for (const target of participants) if (target.isOpen()) target.send(update)
    }
    broadcast(event)
    if (!groupAgent.record(session, event.message)) {
      assistants.record(event.message, participants, broadcast, payload.assistantProvider ?? 'demo',
        () => accounts.appearance?.get(conversationId).settings.tone)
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
          if (session.user) throw new ChatError('ALREADY_LOGGED_IN', '当前连接已经登录。')
          const { name, password } = credentials(payload)
          const user = await accounts.authenticate(name, password)
          if (!user) throw new ChatError('INVALID_CREDENTIALS', '账号或密码错误。')
          if (!session.isOpen()) return null
          if (online.has(user.id)) {
            throw new ChatError('DUPLICATE_LOGIN', '这个账号已经在线。')
          }

          session.user = user
          online.set(user.id, session)
          assistants.connect(session)
          groupAgent.connect(session)
          publishPresence()
          return user
        }
        case 'send':
        case 'ai:catalog':
        case 'ai:start':
        case 'ai:stop':
        case 'agent:authorize':
        case 'dm:appearance:get':
        case 'dm:appearance:set':
          if (!session.user) throw new ChatError('LOGIN_REQUIRED', '请先登录。')
          if (type === 'ai:catalog') return { providers: models.catalog, defaultAssistant: models.defaultAssistant }
          if (type === 'ai:start') return team.start(session, payload)
          if (type === 'ai:stop') return team.stop(session, payload?.runId)
          if (type === 'agent:authorize') return groupAgent.authorize(session, payload)
          if (type === 'dm:appearance:get' || type === 'dm:appearance:set') {
            return privateAppearance(session, payload, type === 'dm:appearance:set')
          }
          publishMessage(session, payload)
          return null
        default:
          throw new ChatError('UNKNOWN_REQUEST', '服务端不支持该操作。')
      }
    },

    disconnect(session) {
      if (session.user && online.get(session.user.id) === session) {
        online.delete(session.user.id)
        team.disconnect(session)
        assistants.disconnect(session)
        groupAgent.disconnect(session)
        publishPresence()
      }
    },
  }
}
