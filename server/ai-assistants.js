import { PUBLIC_CONVERSATION } from '../shared/messages.js'
import { getAgentRuntime } from './ai-characters.js'

// 兼容层：保留 createChatAssistants 导出以适配尚未修改的 server/chat.js。
// 所有公共与私聊人设触发（包括 @群聊助手 与 @小火人）已统一交由 server/agents/runtime.js 处理，
// 不再发送 ai:assistant 气泡事件。
export function createChatAssistants(models) {
  return {
    connect() {},

    disconnect() {},

    record(message, participants, broadcast, providerId) {
      if (message.conversationId === PUBLIC_CONVERSATION) return
      const runtime = getAgentRuntime(models)
      if (!runtime) return
      const [session] = participants
      runtime.observePrivate(session, message, participants, broadcast, providerId)
    },
  }
}
