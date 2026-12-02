import { randomUUID } from 'node:crypto'
import { ASSISTANT_BUBBLE_MS, SOCIAL_ASSISTANTS } from '../shared/ai.js'
import { PUBLIC_CONVERSATION } from '../shared/messages.js'

const HISTORY_LIMIT = 12
const TRIGGER_COOLDOWN = 2500

export function createChatAssistants(models) {
  const joinedAt = new WeakMap()
  const privateHistory = new WeakMap()
  const lastCall = new WeakMap()
  const publicHistory = []
  const running = new Map()
  let sequence = 0

  function historyFor(participants) {
    if (participants.length === 1) return publicHistory
    const [sender, recipient] = participants
    let history = privateHistory.get(sender).get(recipient)
    if (!history) {
      history = []
      privateHistory.get(sender).set(recipient, history)
      privateHistory.get(recipient).set(sender, history)
    }
    return history
  }

  return {
    connect(session) {
      joinedAt.set(session, sequence)
      privateHistory.set(session, new WeakMap())
    },

    disconnect(session) {
      for (const [conversationId, request] of running) {
        if (!request.participants.includes(session)) continue
        request.dismiss()
        request.controller.abort()
        running.delete(conversationId)
      }
    },

    record(message, participants, broadcast, providerId) {
      const isPublic = message.conversationId === PUBLIC_CONVERSATION
      const kind = isPublic ? 'public' : 'private'
      const assistant = SOCIAL_ASSISTANTS[kind]
      const mention = new RegExp(`(?<!@)${assistant.mention}(?=$|[\\s\\p{P}\\p{S}])`, 'u')
      const isMention = mention.test(message.text)
      const [session] = participants
      const history = historyFor(participants)
      history.push({ sequence: ++sequence, name: message.sender.name, text: message.text, isMention })
      if (history.length > HISTORY_LIMIT) history.shift()
      if (!isMention) return

      const provider = models.catalog.find((item) => item.id === (providerId ?? models.defaultAssistant) && item.available)
      const { conversationId, messageId } = message
      const base = { type: 'ai:assistant', conversationId, kind, triggerId: messageId }
      if (!provider) {
        session.send({ ...base, id: randomUUID(), status: 'error', privateNotice: true, text: '该助手模型尚未配置。' })
        return
      }

      if (running.has(conversationId) || Date.now() - (lastCall.get(session) ?? 0) < TRIGGER_COOLDOWN) {
        session.send({ ...base, id: randomUUID(), status: 'error', privateNotice: true, text: '助手正在处理或刚刚回复，请稍后再 @。' })
        return
      }

      const id = randomUUID()
      const controller = new AbortController()
      const model = provider.model
      const publish = (event) => {
        if (!controller.signal.aborted) broadcast({ ...base, id, model, ...event })
      }
      const recent = history.filter((item) => !item.isMention && item.sequence > joinedAt.get(session))
        .map(({ name, text }) => ({ name, text: text.slice(0, 500) }))
      const instruction = message.text.replace(mention, '').trim()
      const lastTopic = recent.at(-1)?.text.slice(0, 70)
      const topic = instruction.slice(0, 70) || lastTopic || ''
      const fallback = isPublic
        ? (topic ? `群里正聊到「${topic}」。要不要每人说一句看法？我可以帮大家收拢重点。` : '我到啦。发个话题给我，我来帮大家整理。')
        : (topic ? `啪嗒，火苗冒头！刚聊到「${topic}」，你们各给它配一个表情，我来猜谁更贴题 🔥` : '啪嗒！给我个话题，我来接梗 🔥')
      const request = { controller, participants, dismiss: () => publish({ status: 'dismissed' }) }
      lastCall.set(session, Date.now())
      running.set(conversationId, request)
      publish({ status: 'running' })
      void models.complete(provider.id, {
        system: isPublic
          ? '你是群聊助手。只在被@时回复。根据本群最近消息回答当前指令，可以总结共识、待办与分歧；无指令时推进当前话题。不得编造聊天内容，控制在 180 个汉字左右。'
          : '你是活泼的原创聊天搭子小火人。根据两人最近的发言接一个友善的梗、提一个有趣的问题，或轻松回应明确的请求。避免冒犯、说教、臆测和无关玩笑。用 1–2 句回复，最多 100 个汉字。',
        input: { recent, mentionedBy: message.sender.name, instruction },
        signal: controller.signal,
        fallback,
        maxTokens: isPublic ? 450 : 230,
      }).then((reply) => {
        publish({ status: 'done', text: reply.slice(0, 1300), expiresAt: Date.now() + ASSISTANT_BUBBLE_MS })
      }).catch((error) => {
        publish({ status: 'error', text: error.message, expiresAt: Date.now() + ASSISTANT_BUBBLE_MS })
      }).finally(() => {
        if (running.get(conversationId) === request) running.delete(conversationId)
      })
    },
  }
}
