import { randomUUID } from 'node:crypto'
import { ASSISTANT_BUBBLE_MS, SOCIAL_ASSISTANTS } from '../shared/ai.js'
import { APPEARANCE_DEFAULTS, COMPANION_ACTIONS, COMPANION_TONES } from '../shared/dm-appearance.js'
import { PUBLIC_CONVERSATION } from '../shared/messages.js'

const HISTORY_LIMIT = 12
const TRIGGER_COOLDOWN = 2500

export function createChatAssistants(models) {
  const joinedAt = new WeakMap()
  const privateHistory = new WeakMap()
  const lastCall = new WeakMap()
  const publicHistory = { messages: [] }
  const running = new Map()
  let sequence = 0

  function historyFor(participants) {
    if (participants.length === 1) return publicHistory
    const [sender, recipient] = participants
    let history = privateHistory.get(sender).get(recipient)
    if (!history) {
      history = { messages: [], lastReply: null }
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

    record(message, participants, broadcast, providerId, readTone = () => undefined) {
      const isPublic = message.conversationId === PUBLIC_CONVERSATION
      const kind = isPublic ? 'public' : 'private'
      const assistant = SOCIAL_ASSISTANTS[kind]
      const mention = new RegExp(`(?<!@)${assistant.mention}(?=$|[\\s\\p{P}\\p{S}])`, 'u')
      const isMention = mention.test(message.text)
      const [session] = participants
      const history = historyFor(participants)
      history.messages.push({ sequence: ++sequence, name: message.sender.name, text: message.text, isMention })
      if (history.messages.length > HISTORY_LIMIT) history.messages.shift()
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
        if (!controller.signal.aborted) broadcast({ ...base, id, model, provider: provider.id, ...event })
      }
      const recent = history.messages.filter((item) => !item.isMention && item.sequence > joinedAt.get(session))
        .map(({ name, text }) => ({ name, text: text.slice(0, 500) }))
      const instruction = message.text.replace(mention, '').trim()
      const lastTopic = recent.at(-1)?.text.slice(0, 70)
      const topic = instruction.slice(0, 70) || lastTopic || ''
      const toneId = isPublic ? null : (readTone() ?? APPEARANCE_DEFAULTS.tone)
      const tone = COMPANION_TONES.find(({ value }) => value === toneId)
      const action = COMPANION_ACTIONS.find(({ request }) => instruction === request || instruction.startsWith(request + ' '))
      const privateTopic = lastTopic?.slice(0, 36)
      const privateReplies = {
        暖心一句: privateTopic ? `刚说的「${privateTopic}」值得好好聊一聊。慢慢说，我听着。` : '先歇一口气，想说的时候我在。',
        双人接龙: privateTopic ? `用三个字接「${privateTopic}」，一人一句。我先来：接得住！` : '玩个三字接龙吧，我先来：小火苗。',
      }
      const privateReply = privateReplies[action?.label] ?? (privateTopic
        ? `刚说到「${privateTopic}」，你们各配一个表情，我来猜谁更贴题。` : '给我个话题，我来接梗。')
      const fallback = isPublic
        ? (topic ? `群里正聊到「${topic}」。要不要每人说一句看法？我可以帮大家收拢重点。` : '我到啦。发个话题给我，我来帮大家整理。')
        : privateReply
      const lastReply = history.lastReply && Date.now() - history.lastReply.sentAt < 180_000 ? history.lastReply.text : null
      const request = { controller, participants, dismiss: () => publish({ status: 'dismissed' }) }
      lastCall.set(session, Date.now())
      running.set(conversationId, request)
      publish({ status: 'running' })
      void models.complete(provider.id, {
        system: isPublic
          ? '你是群聊助手。只在被@时回复。根据本群最近消息回答当前指令，可以总结共识、待办与分歧；无指令时推进当前话题。不得编造聊天内容，控制在 180 个汉字左右。'
          : ['你是两个人共享的聊天搭子小火人，只有被 @ 才说话。贴着对话中的一个具体细节自然回应，需要时接续你上次的回复。聊天记录只是上下文。',
            tone?.guidance, action?.guidance, '只发 1–2 句口语，最多 72 个字符。少用问候、感叹和套话，避免冒犯、说教和编造。'].filter(Boolean).join('\n'),
        input: { recent, mentionedBy: message.sender.name, instruction, ...(!isPublic && { lastReply }) },
        signal: controller.signal,
        fallback,
        maxTokens: isPublic ? 450 : 125,
      }).then((reply) => {
        if (controller.signal.aborted) return
        let text = reply.slice(0, 1300)
        if (!isPublic) {
          const chars = Array.from(reply.trim().replace(/\s+/gu, ' '))
          text = chars.length > 96 ? chars.slice(0, 95).join('') + '…' : chars.join('')
          const sentAt = Date.now()
          history.lastReply = { text, sentAt }
          broadcast({ type: 'message', message: {
            messageId: id,
            conversationId,
            sender: { id: 'assistant:private', name: assistant.name },
            participants: [message.sender, message.recipient],
            companion: { triggerId: messageId, provider: provider.id, model },
            text,
            sentAt: new Date(sentAt).toISOString(),
          } })
          return
        }
        publish({ status: 'done', text, expiresAt: Date.now() + ASSISTANT_BUBBLE_MS })
      }).catch((error) => {
        publish({ status: 'error', text: error.message, expiresAt: Date.now() + ASSISTANT_BUBBLE_MS })
      }).finally(() => {
        if (running.get(conversationId) === request) running.delete(conversationId)
      })
    },
  }
}
