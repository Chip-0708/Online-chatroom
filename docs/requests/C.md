# 工作线 C 变更请求（供集成者与工作线 A 处理）

工作线 C 已完成统一 AI 运行时（`server/agents/personas.js`、`server/agents/tools.js`、`server/agents/runtime.js`），将若叶睦、群聊助手、小火人统一为人设并通过 `read_chat_history` 实施一致的授权过滤。小火人和群聊助手的回复现已改为正式消息（带 `agentRunId` 和 `sender.icon`），不再发送 `ai:assistant` 气泡事件。

由于以下文件不属于工作线 C 名下，需由集成者或工作线 A 在合并时一并处理：

## 1. 给工作线 A（客户端 `client/App.vue` 等）

1. **删除 `ai:assistant` 气泡与提示相关代码**：
   - `server/ai-assistants.js` 与 `server/agents/runtime.js` 已停止发送 `ai:assistant` 事件；错误提示（如模型未配置、冷却中）现通过 `ai:agent`（`status: 'error'`）发送。
   - 请删除 `client/App.vue` 中的 `assistantBubbles`、`bubbleTimers`、`assistantNotices`、`noticeTimers`、`dismissBubble`、`handleAssistant` 及模板中渲染气泡的 DOM 与样式；同时可移除对 `ASSISTANT_BUBBLE_MS` 的引用。
2. **适配多个人设的 `ai:agent` 与机器人头像**：
   - `shared/ai.js` 的 `AI_CHARACTERS` 现已包含全部人设：`若叶睦`（`ai:mutsumi`）、`群聊助手`（`ai:group-helper`）、`小火人`（`ai:spark`），且每条机器人消息的 `message.sender.icon` 均已提供对应图标。
   - `handleAgentRun(event)` 中：
     - 仅在 `event.conversationId.startsWith('dm:')` 且目标是 AI 人设私聊时调用 `rememberPrivateChat(character, event.conversationId)`（建议用 `findAiCharacter(event.characterId)` 查找对应人设，避免把真人私聊中的 `@小火人` 事件误登记为与若叶睦的私聊）。
     - 错误文案改为 `${event.characterName || 'AI'} 没有回复：${event.error}`。
   - 渲染机器人头像时优先读取 `message.sender.icon`，缺省时再回退名称首字。

## 2. 给集成者（`server/chat.js` 与 `test/chat.test.js`）

1. **`server/chat.js` 清理兼容适配层（合并后可选，当前已通过适配层兼容）**：
   - 当前为避免修改 `server/chat.js`，`server/ai-assistants.js` 作为适配层通过 `getAgentRuntime(models)` 将私聊消息转发给统一运行时 `runtime.observePrivate(...)`。
   - 合并后建议在 `server/chat.js` 中：
     - 移除 `createChatAssistants` 引用，直接调用 `characters.observePrivate(session, event.message, participants, broadcast, providerId)`（或在私聊分支调用）。
     - 私聊任意 AI 人设分支（`isAiCharacterId(to)`）：将 `recipient: CHARACTER_USER` 改为根据 `to` 查找对应人设对象（`findAiCharacter(to)` 或从 `server/agents/personas.js` 取 `personaUser(getPersona(to))`），以便私聊群聊助手或小火人时 `message.recipient` 显示正确的人设名与 `icon`。
2. **`test/chat.test.js` 更新已废弃的 `ai:assistant` 气泡用例**：
   - `test/chat.test.js` 第 171–228 行用例 `'助手只响应当前会话的 @，私聊上下文隔离，离线取消待处理私聊'` 仍在断言旧协议的 `ai:assistant` 气泡事件和 `models.complete` 调用（新架构已统一走 `models.chat` + `ai:agent` + 正式 `message` 事件，且遵循未授权过滤）。
   - 请在合并 C 时更新该测试以匹配新的 `ai:agent` 与正式 `message` 协议（或移除重复部分，核心验收场景已完整覆盖在 `test/ai-characters.test.js`）。
