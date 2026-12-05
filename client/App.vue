<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'
import { AI_CONVERSATION, ASSISTANT_BUBBLE_MS, SOCIAL_ASSISTANTS } from '../shared/ai.js'
import { GROUP_AGENT_MENTION } from '../shared/group-agent.js'
import { APPEARANCE_DEFAULTS, COMPANION_ACTIONS } from '../shared/dm-appearance.js'
import DmAppearance from './DmAppearance.vue'
import { assistantAvatar } from './assistant-avatar.js'
import AiRoom from './AiRoom.vue'
import GroupAgentTrace from './GroupAgentTrace.vue'

const user = ref(null)
const users = ref([])
const privateChats = reactive(new Map())
const messages = reactive(new Map())
const appearances = reactive(new Map())
const drafts = reactive(new Map())
const sendErrors = reactive(new Map())
const selected = ref(PUBLIC_CONVERSATION)
const messageList = ref(null)
const composer = ref(null)
const aiRoom = ref(null)
const providers = ref([])
const catalogError = ref('')
const assistantProvider = ref('demo')
const assistantBubbles = reactive(new Map())
const assistantNotices = reactive(new Map())
const agentTasks = reactive(new Map())
const agentApproval = ref(null)
const agentLimit = ref(0)
const agentBusy = ref(false)
const agentNotice = ref('')
const bubbleTimers = new Map()
const noticeTimers = new Map()
const name = ref('')
const password = ref('')
const registering = ref(false)
const authBusy = ref(false)
const authError = ref('')
const authNotice = ref('')
const sending = ref(false)
let unsubscribe

const publicChat = { id: PUBLIC_CONVERSATION, name: '公共聊天室', peer: null }
const activeChat = computed(() => privateChats.get(selected.value) ?? publicChat)
const agentByTrigger = computed(() => new Map([...agentTasks.values()].map((task) => [task.triggerId, task])))
const agentLimits = computed(() => {
  const count = agentApproval.value?.available ?? 0
  return [...new Set([count, Math.min(12, count), Math.min(5, count), 0])]
})
const onlinePeers = computed(() => users.value.filter((person) => person.id !== user.value?.id))
const peerOnline = computed(() => (
  activeChat.value.peer && users.value.some((person) => person.id === activeChat.value.peer.id)
))
const currentMessages = computed(() => messages.get(selected.value) ?? [])
const currentAppearance = computed(() => appearances.get(selected.value)?.settings ?? APPEARANCE_DEFAULTS)
const assistant = computed(() => SOCIAL_ASSISTANTS[activeChat.value.peer ? 'private' : 'public'])
const visibleBubble = computed(() => assistantBubbles.get(selected.value))
const draft = computed({
  get: () => drafts.get(selected.value) ?? '',
  set: (value) => drafts.set(selected.value, value),
})
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

function resetSession() {
  user.value = null
  users.value = []
  privateChats.clear()
  messages.clear()
  appearances.clear()
  drafts.clear()
  sendErrors.clear()
  for (const timers of [bubbleTimers, noticeTimers]) {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
  assistantBubbles.clear()
  assistantNotices.clear()
  agentTasks.clear()
  agentApproval.value = null
  agentNotice.value = ''
  agentBusy.value = false
  providers.value = []
  catalogError.value = ''
  assistantProvider.value = 'demo'
  selected.value = PUBLIC_CONVERSATION
  registering.value = false
  authNotice.value = ''
}

function rememberPrivateChat(peer, id = privateConversationId(user.value.id, peer.id)) {
  if (!privateChats.has(id)) privateChats.set(id, { id, name: peer.name, peer })
  return id
}

function dismissBubble(id) {
  clearTimeout(bubbleTimers.get(id))
  bubbleTimers.delete(id)
  assistantBubbles.delete(id)
}

function handleAssistant(event) {
  const { conversationId: id, status } = event
  if (event.privateNotice) {
    clearTimeout(noticeTimers.get(id))
    assistantNotices.set(id, event.text)
    noticeTimers.set(id, setTimeout(() => {
      assistantNotices.delete(id)
      noticeTimers.delete(id)
    }, 5000))
    return
  }
  if (status === 'dismissed') {
    if (assistantBubbles.get(id)?.id === event.id) dismissBubble(id)
    return
  }
  if (status !== 'running' && assistantBubbles.get(id)?.id !== event.id) return
  clearTimeout(bubbleTimers.get(id))
  assistantBubbles.set(id, event)
  bubbleTimers.set(id, setTimeout(() => dismissBubble(id), status === 'running' ? 45_000 : ASSISTANT_BUBBLE_MS))
}

function handleAgentApproval(event) {
  if (event.status === 'pending') {
    agentApproval.value = event
    agentLimit.value = Math.min(event.available, 12)
    agentNotice.value = ''
    return
  }
  if (event.status === 'error') {
    agentNotice.value = event.text
    return
  }
  if (agentApproval.value?.id !== event.id) return
  agentApproval.value = null
  agentNotice.value = {
    expired: '授权已过期，请重新 @agent。',
    denied: '未授权，Agent 任务已取消。',
    accepted: '',
  }[event.status] ?? ''
}

async function decideAgent(approve) {
  const account = user.value
  const id = agentApproval.value?.id
  if (!id || agentBusy.value) return
  agentBusy.value = true
  agentNotice.value = ''
  try {
    const response = await window.chat.authorizeAgent({ id, approve, limit: agentLimit.value })
    if (user.value === account && !response.ok) agentNotice.value = response.message
  } catch {
    if (user.value === account) agentNotice.value = '无法提交授权，请重试。'
  } finally {
    if (user.value === account) agentBusy.value = false
  }
}

function handleAgentTask(event) {
  const { id, triggerId, status, trace, text, authorizedCount } = event
  if (!agentTasks.has(id)) agentTasks.set(id, { id, triggerId, status: 'running', traces: [] })
  const task = agentTasks.get(id)
  if (status === 'tool') {
    task.traces.push(trace)
  } else {
    task.status = status
    if (authorizedCount != null) task.authorizedCount = authorizedCount
    if (text) task.text = text
  }
}

function addMessage(message) {
  const history = messages.get(message.conversationId)
  if (history) history.push(message)
  else messages.set(message.conversationId, [message])
}

const changeLabels = { theme: '聊天底色', background: '聊天背景', avatar: '助手头像', avatarPreset: '助手头像', tone: '助手语气' }

function receiveAppearance(record) {
  const { conversationId, peer, revision, notice } = record
  const previous = appearances.get(conversationId)
  if (previous && revision <= previous.revision) return
  appearances.set(conversationId, record)
  if (!notice || notice.editor.id === user.value.id) return
  rememberPrivateChat(peer, conversationId)
  const key = `tcp-chat:appearance-notice:${user.value.id}:${conversationId}`
  try {
    const seen = revision + ':' + notice.sentAt
    if (localStorage.getItem(key) === seen) return
    localStorage.setItem(key, seen)
  } catch {
    // 同一登录会话内仍可通过版本号去重。
  }
  addMessage({
    messageId: 'appearance:' + revision,
    conversationId,
    system: true,
    text: notice.editor.name + ' 更新了' + [...new Set(notice.changed.map((key) => changeLabels[key]))].join('、') + '。',
    sentAt: notice.sentAt,
  })
}

watch(() => activeChat.value.peer?.id, async (peerId) => {
  const account = user.value
  if (!peerId || !account) return
  try {
    const response = await window.chat.getAppearance(peerId)
    if (account === user.value && response.ok) receiveAppearance(response.result)
  } catch {
    // 私聊仍可继续，重新打开会话时会再读取外观。
  }
})

function messageAvatar(message) {
  if (message.companion) return assistantAvatar(message.companion.provider, currentAppearance.value)
  if (message.agentTaskId) return assistantAvatar('deepseek')
  return null
}

function handleEvent(event) {
  if (event.type === 'presence') {
    users.value = event.users
  } else if (event.type === 'message') {
    const message = event.message
    if (message.companion) {
      const peer = message.participants.find(({ id }) => id !== user.value?.id)
      if (peer) rememberPrivateChat(peer, message.conversationId)
      if (assistantBubbles.get(message.conversationId)?.id === message.messageId) dismissBubble(message.conversationId)
    } else if (message.recipient) {
      const peer = message.sender.id === user.value?.id ? message.recipient : message.sender
      rememberPrivateChat(peer, message.conversationId)
    }
    addMessage(message)
  } else if (event.type === 'dm:appearance' && user.value) {
    receiveAppearance(event)
  } else if (event.type === 'ai:round') {
    aiRoom.value?.receive(event)
  } else if (event.type === 'ai:assistant' && user.value) {
    handleAssistant(event)
  } else if (event.type === 'agent:approval' && user.value) {
    handleAgentApproval(event)
  } else if (event.type === 'agent:task' && user.value) {
    handleAgentTask(event)
  } else if (event.type === 'disconnected' && user.value) {
    resetSession()
    authNotice.value = '连接已断开，请重新登录。'
  }
}

onMounted(() => {
  unsubscribe = window.chat.onEvent(handleEvent)
})
onUnmounted(() => {
  unsubscribe?.()
  for (const timers of [bubbleTimers, noticeTimers]) {
    for (const timer of timers.values()) clearTimeout(timer)
  }
})

watch([selected, () => currentMessages.value.length], async ([id], [previousId]) => {
  const list = messageList.value
  if (list && id === previousId && list.scrollHeight - list.scrollTop - list.clientHeight > 80) return
  await nextTick()
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight
})

function changeMode() {
  registering.value = !registering.value
  authError.value = ''
  authNotice.value = ''
  password.value = ''
}

async function submitAuth() {
  if (authBusy.value) return
  authBusy.value = true
  authError.value = ''
  authNotice.value = ''
  try {
    const credentials = { name: name.value, password: password.value }
    if (registering.value) {
      const response = await window.chat.register(credentials)
      if (!response.ok) authError.value = response.message
      else {
        registering.value = false
        password.value = ''
        authNotice.value = '账号已创建，请登录。'
      }
    } else {
      const response = await window.chat.login(credentials)
      if (!response.ok) authError.value = response.message
      else {
        user.value = response.result
        password.value = ''
        void loadCatalog(user.value)
      }
    }
  } catch {
    authError.value = '客户端暂时无法完成操作，请重试。'
  } finally {
    authBusy.value = false
  }
}

async function loadCatalog(account) {
  try {
    const response = await window.chat.aiCatalog()
    if (user.value !== account) return
    if (!response.ok) {
      catalogError.value = response.message
      return
    }
    providers.value = response.result.providers
    assistantProvider.value = response.result.defaultAssistant
  } catch {
    if (user.value === account) catalogError.value = '无法读取模型配置，请重新登录。'
  }
}

function insertMention(mention) {
  const field = composer.value
  const start = field.selectionStart ?? draft.value.length
  const end = field.selectionEnd ?? start
  const prefix = draft.value.slice(0, start)
  const addition = (prefix && !/\s$/.test(prefix) ? ' ' : '') + mention + ' '
  if (prefix.length + addition.length + draft.value.length - end > 2000) return
  draft.value = prefix + addition + draft.value.slice(end)
  void nextTick(() => {
    field.focus()
    field.setSelectionRange(start + addition.length, start + addition.length)
  })
}

async function logout() {
  await window.chat.logout()
  resetSession()
}

async function sendMessage() {
  const text = draft.value
  if (!text.trim() || sending.value) return
  const account = user.value
  const { id, peer } = activeChat.value
  sending.value = true
  sendErrors.delete(id)
  try {
    const response = await window.chat.send({ to: peer?.id ?? null, text, assistantProvider: assistantProvider.value })
    if (user.value !== account) return
    if (!response.ok) sendErrors.set(id, response.message)
    else if (drafts.get(id) === text) drafts.delete(id)
  } catch {
    if (user.value === account) sendErrors.set(id, '发送失败，请重试。')
  } finally {
    sending.value = false
  }
}

function onComposerKeydown(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void sendMessage()
}
</script>

<template>
  <main v-if="!user" class="auth-layout">
    <section class="auth-panel" aria-labelledby="auth-title">
      <div class="app-mark" aria-hidden="true">#</div>
      <h1 id="auth-title">TCP 聊天室</h1>
      <p class="auth-intro">{{ registering ? '创建账号' : '登录以进入聊天室' }}</p>
      <form class="auth-form" @submit.prevent="submitAuth">
        <label for="account">账号</label>
        <input
          id="account" v-model="name" autocomplete="username" placeholder="输入账号"
          maxlength="20" required :disabled="authBusy"
        >
        <label for="password">密码</label>
        <input
          id="password" v-model="password" type="password"
          :autocomplete="registering ? 'new-password' : 'current-password'"
          :placeholder="registering ? '至少 8 个字符' : '输入密码'"
          maxlength="128" required :disabled="authBusy"
        >
        <p v-if="authError" role="alert" class="error-text">{{ authError }}</p>
        <p v-if="authNotice" role="status" class="notice-text">{{ authNotice }}</p>
        <button type="submit" class="primary-button" :disabled="authBusy">
          {{ authBusy ? '请稍候…' : registering ? '创建账号' : '登录' }}
        </button>
      </form>
      <button type="button" class="link-button" :disabled="authBusy" @click="changeMode">
        {{ registering ? '返回登录' : '注册新账号' }}
      </button>
    </section>
  </main>

  <main v-else class="chat-layout">
    <aside class="sidebar" aria-label="会话和成员">
      <div class="sidebar-brand">
        <span class="app-mark" aria-hidden="true">#</span>
        <span>TCP 聊天室</span>
      </div>

      <nav class="sidebar-content" aria-label="选择会话">
        <section class="nav-section">
          <h2>公共频道</h2>
          <button
            type="button" class="nav-row" :class="{ selected: selected === PUBLIC_CONVERSATION }"
            :aria-current="selected === PUBLIC_CONVERSATION ? 'true' : undefined"
            @click="selected = PUBLIC_CONVERSATION"
          >
            <span class="nav-icon" aria-hidden="true">#</span>
            <span class="nav-name">公共聊天室</span>
          </button>
        </section>

        <section class="nav-section">
          <h2>协作</h2>
          <button type="button" class="nav-row ai-nav" :class="{ selected: selected === AI_CONVERSATION }"
            :aria-current="selected === AI_CONVERSATION ? 'true' : undefined" @click="selected = AI_CONVERSATION">
            <span class="nav-icon" aria-hidden="true">✦</span>
            <span class="nav-name">多 AI 协作室</span>
          </button>
        </section>

        <section v-if="privateChats.size" class="nav-section">
          <h2>私聊</h2>
          <button
            v-for="chat in privateChats.values()" :key="chat.id" type="button" class="nav-row"
            :class="{ selected: selected === chat.id }" :aria-current="selected === chat.id ? 'true' : undefined"
            @click="selected = chat.id"
          >
            <span class="nav-initial" aria-hidden="true">{{ chat.name[0].toUpperCase() }}</span>
            <span class="nav-name">{{ chat.name }}</span>
          </button>
        </section>

        <section class="nav-section online-section">
          <h2>在线用户 <span>{{ users.length }}</span></h2>
          <button
            v-for="peer in onlinePeers" :key="peer.id" class="nav-row online-user" type="button"
            @click="selected = rememberPrivateChat(peer)"
          >
            <span class="status-dot" aria-hidden="true"></span>
            <span class="nav-name">{{ peer.name }}</span>
          </button>
          <p v-if="!onlinePeers.length" class="sidebar-empty">暂无其他在线用户</p>
        </section>
      </nav>

      <div class="profile">
        <span class="avatar self" aria-hidden="true">{{ user.name[0].toUpperCase() }}</span>
        <div class="profile-name" :title="user.name">{{ user.name }}</div>
        <button type="button" class="logout-button" @click="logout">退出</button>
      </div>
    </aside>

    <AiRoom ref="aiRoom" v-show="selected === AI_CONVERSATION" :user-id="user.id" :providers="providers" :catalog-error="catalogError" />

    <section v-show="selected !== AI_CONVERSATION" class="conversation" aria-labelledby="conversation-title">
      <header class="conversation-header">
        <div class="conversation-heading">
          <span v-if="!activeChat.peer" class="channel-mark" aria-hidden="true">#</span>
          <h1 id="conversation-title">{{ activeChat.name }}</h1>
        </div>
        <div v-if="activeChat.peer" class="conversation-tools">
          <DmAppearance :key="activeChat.peer.id" :peer-id="activeChat.peer.id" :settings="currentAppearance" />
          <span class="connection-status">
            <span class="status-dot" :class="{ offline: !peerOnline }" aria-hidden="true"></span>
            {{ peerOnline ? '在线' : '离线' }}
          </span>
        </div>
        <span v-else class="connection-status">
          <span class="status-dot" aria-hidden="true"></span>{{ users.length }} 人在线
        </span>
      </header>

      <div class="chat-surface" :data-theme="currentAppearance.theme" :class="{ 'has-wallpaper': currentAppearance.background }">
        <img v-if="currentAppearance.background" class="dm-wallpaper" :src="currentAppearance.background" alt="">
      <div ref="messageList" class="message-list" role="log" aria-label="聊天消息">
        <div v-if="!currentMessages.length" class="empty-chat">
          <div class="empty-chat-mark" aria-hidden="true">{{ activeChat.peer ? activeChat.name[0].toUpperCase() : '#' }}</div>
          <p>还没有消息</p>
        </div>
        <template v-for="message in currentMessages" :key="message.messageId">
        <p v-if="message.system" class="dm-chat-notice">{{ message.text }}</p>
        <article v-else class="message" :class="{ 'group-agent-message': message.agentTaskId, 'private-companion-message': message.companion }">
          <span class="avatar" :class="{ self: message.sender.id === user.id }" aria-hidden="true">
            <img v-if="messageAvatar(message)" class="avatar-image" :src="messageAvatar(message)" alt="">
            <template v-else>{{ message.companion ? SOCIAL_ASSISTANTS.private.icon : message.sender.name[0].toUpperCase() }}</template>
          </span>
          <div class="message-content">
            <header class="message-meta">
              <span class="message-author">{{ message.sender.name }}</span>
              <span v-if="message.companion" class="companion-model" :title="message.companion.model">AI</span>
              <time :datetime="message.sentAt">{{ timeFormat.format(new Date(message.sentAt)) }}</time>
            </header>
            <p>{{ message.text }}</p>
            <GroupAgentTrace v-if="message.agentTaskId && agentTasks.has(message.agentTaskId)"
              :task="agentTasks.get(message.agentTaskId)" />
            <GroupAgentTrace v-else-if="agentByTrigger.has(message.messageId) && agentByTrigger.get(message.messageId).status !== 'done'"
              :task="agentByTrigger.get(message.messageId)" />
          </div>
        </article>
        </template>
        <p v-if="activeChat.peer && visibleBubble" class="companion-status" role="status">
          {{ visibleBubble.status === 'running' ? '小火人正在输入…' : visibleBubble.text }}
        </p>
      </div>
      </div>

      <Transition name="assistant-pop">
        <section v-if="visibleBubble && !activeChat.peer" :key="visibleBubble.id" class="assistant-bubble"
          :class="'assistant-' + visibleBubble.kind" aria-live="polite">
          <span class="assistant-icon" aria-hidden="true">
            <img v-if="assistantAvatar(visibleBubble.provider)" class="avatar-image" :src="assistantAvatar(visibleBubble.provider)" alt="">
            <template v-else>{{ assistant.icon }}</template>
          </span>
          <div class="assistant-content">
            <div class="assistant-heading">
              <strong>{{ assistant.name }}</strong>
              <span>{{ visibleBubble.model }}</span>
            </div>
            <p v-if="visibleBubble.status === 'running'">正在回复…</p>
            <p v-else>{{ visibleBubble.text }}</p>
          </div>
          <button class="ai-text-button assistant-close" type="button" aria-label="关闭助手气泡"
            @click="dismissBubble(selected)">×</button>
        </section>
      </Transition>

      <section v-if="selected === PUBLIC_CONVERSATION && agentApproval" class="group-agent-approval" aria-label="授权 Agent 读取群聊">
        <div>
          <strong>授权本次 Agent 任务</strong>
          <p>仅使用你登录后、发出 @ 前的公共群聊记录，并随当前指令发送给 DeepSeek（{{ agentApproval.model }}）。授权仅本次有效。</p>
        </div>
        <label>
          读取范围
          <select v-model.number="agentLimit" :disabled="agentBusy">
            <option v-for="count in agentLimits" :key="count" :value="count">
              {{ count ? '最近 ' + count + ' 条消息' : '仅处理当前指令' }}
            </option>
          </select>
        </label>
        <div class="group-agent-actions">
          <button type="button" class="ai-secondary-button" :disabled="agentBusy" @click="decideAgent(false)">取消任务</button>
          <button type="button" class="primary-button" :disabled="agentBusy" @click="decideAgent(true)">授权并执行</button>
        </div>
      </section>

      <form class="composer" @submit.prevent="sendMessage">
        <p v-if="selected === PUBLIC_CONVERSATION && agentNotice" role="status" class="notice-text assistant-notice">{{ agentNotice }}</p>
        <p v-if="sendErrors.has(selected)" role="alert" class="error-text">{{ sendErrors.get(selected) }}</p>
        <p v-if="assistantNotices.has(selected)" role="status" class="notice-text assistant-notice">{{ assistantNotices.get(selected) }}</p>
        <div v-if="activeChat.peer && peerOnline" class="companion-actions" aria-label="小火人快捷互动">
          <button v-for="action in COMPANION_ACTIONS" :key="action.label" type="button" class="ai-text-button"
            @click="insertMention(assistant.mention + ' ' + action.request)">{{ action.label }}</button>
        </div>
        <div class="composer-box">
          <textarea
            ref="composer" v-model="draft" rows="2" maxlength="2000" aria-label="消息内容"
            :placeholder="activeChat.peer ? '发送私聊消息' : '发送到公共聊天室'"
            @keydown="onComposerKeydown"
          ></textarea>
          <div class="composer-actions">
            <div class="assistant-controls">
              <button v-if="selected === PUBLIC_CONVERSATION" type="button" class="assistant-trigger"
                @click="insertMention(GROUP_AGENT_MENTION)">{{ GROUP_AGENT_MENTION }}</button>
              <button type="button" class="assistant-trigger" @click="insertMention(assistant.mention)">{{ assistant.mention }}</button>
              <select v-if="providers.length" v-model="assistantProvider" aria-label="聊天助手模型"
                :title="assistantProvider === 'demo' ? '本地规则演示' : '发送 @ 时会把本会话的近期消息交给所选云端模型'">
                <option v-for="provider in providers" :key="provider.id" :value="provider.id" :disabled="!provider.available">
                  {{ provider.name }}{{ provider.available ? '' : ' · 未配置' }}
                </option>
              </select>
            </div>
            <button type="submit" class="primary-button" :disabled="!draft.trim() || sending">发送</button>
          </div>
        </div>
      </form>
    </section>
  </main>
</template>
