<script setup>
import { computed, nextTick, onMounted, onUnmounted, provide, reactive, ref, watch } from 'vue'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'
import { AI_CHARACTERS, AI_CONVERSATION, ASSISTANT_BUBBLE_MS, MUTSUMI, SOCIAL_ASSISTANTS } from '../shared/ai.js'
import AiRoom from './AiRoom.vue'
import { FEATURES } from './features/index.js'

const user = ref(null)
const users = ref([])
const privateChats = reactive(new Map())
const messages = reactive(new Map())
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
const bubbleTimers = new Map()
const noticeTimers = new Map()
const name = ref('')
const password = ref('')
const registering = ref(false)
const authBusy = ref(false)
const authError = ref('')
const authNotice = ref('')
const sending = ref(false)
const agentRuns = reactive(new Map())
const agentErrors = reactive(new Map())
const consentIds = ref([])
const consentBusy = ref(false)
const overlay = ref(window.chat.status())
const myNodes = ref([])
const drawerOpen = ref(false)
const agentErrorTimers = new Map()
let unsubscribe

// 功能扩展点（client/features/）：左栏工具、主区域视图、输入区按钮、消息下方按钮。
const viewFeatures = FEATURES.filter((feature) => feature.view)
const actionFeatures = FEATURES.filter((feature) => feature.composerAction)
const messageFeatures = FEATURES.filter((feature) => feature.messageAction)
const featureKey = (feature) => `feature:${feature.id}`
const showingFeature = computed(() => viewFeatures.some((feature) => selected.value === featureKey(feature)))

const publicChat = { id: PUBLIC_CONVERSATION, name: '公共聊天室', peer: null }
const activeChat = computed(() => privateChats.get(selected.value) ?? publicChat)
const onlinePeers = computed(() => users.value.filter((person) => person.id !== user.value?.id))
const isBotChat = computed(() => Boolean(activeChat.value.peer?.bot))
const peerOnline = computed(() => (
  activeChat.value.peer && (isBotChat.value || users.value.some((person) => person.id === activeChat.value.peer.id))
))
const humanChats = computed(() => [...privateChats.values()].filter((chat) => !chat.peer.bot))
const consentGranted = computed(() => consentIds.value.includes(user.value?.id))
const consentNames = computed(() => users.value.filter((person) => consentIds.value.includes(person.id)).map((person) => person.name))
const activeRun = computed(() => {
  let latest
  for (const run of agentRuns.values()) if (run.conversationId === selected.value && run.status === 'running') latest = run
  return latest
})
const characterMention = MUTSUMI.mention
const currentMessages = computed(() => messages.get(selected.value) ?? [])
const assistant = computed(() => SOCIAL_ASSISTANTS[activeChat.value.peer ? 'private' : 'public'])
const visibleBubble = computed(() => assistantBubbles.get(selected.value))
const draft = computed({
  get: () => drafts.get(selected.value) ?? '',
  set: (value) => drafts.set(selected.value, value),
})
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

// 真实覆盖网络启动序列：完全由 overlay 实际状态驱动，不做假进度。
const bootSteps = computed(() => {
  const s = overlay.value ?? { state: 'idle' }
  if (s.state === 'online') {
    return [
      { key: 'wasm', status: 'ok', tag: '[ OK ]', text: 'Rustack.wasm 协议栈已加载 · 加入覆盖网络' },
      { key: 'lease', status: 'ok', tag: '[ OK ]', text: '获得覆盖网络租约', code: s.ip, tail: s.network ? `(${s.network})` : '' },
      { key: 'tcp', status: 'ok', tag: '[ OK ]', text: 'TCP 链路就绪 →', code: `${s.server}:${s.port}`, tail: '· 三次握手待命', cursor: true },
    ]
  }
  if (s.state === 'offline') {
    return [
      { key: 'wasm', status: 'ok', tag: '[ OK ]', text: 'Rustack.wasm 协议栈已加载' },
      { key: 'offline', status: 'error', tag: '[DOWN]', text: '与覆盖网络中继的连接已断开，请刷新页面重连。' },
    ]
  }
  if (s.state === 'error') {
    return [
      { key: 'wasm', status: 'ok', tag: '[ OK ]', text: '初始化覆盖网络节点' },
      { key: 'err', status: 'error', tag: '[FAIL]', text: s.message || '无法连接覆盖网络中继' },
    ]
  }
  return [
    { key: 'join', status: 'active', tag: '[INIT]', text: '加载 Rustack.wasm 并连接覆盖网络中继…', cursor: true },
  ]
})

function senderAvatar(sender) {
  if (sender?.icon) return sender.icon
  return (sender?.name?.[0] ?? '?').toUpperCase()
}

function resetSession() {
  user.value = null
  users.value = []
  privateChats.clear()
  messages.clear()
  drafts.clear()
  sendErrors.clear()
  for (const timers of [bubbleTimers, noticeTimers]) {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
  assistantBubbles.clear()
  assistantNotices.clear()
  agentRuns.clear()
  agentErrors.clear()
  for (const timer of agentErrorTimers.values()) clearTimeout(timer)
  agentErrorTimers.clear()
  consentIds.value = []
  myNodes.value = []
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

function handleAgentRun(event) {
  agentRuns.set(event.runId, event)
  if (agentRuns.size > 60) agentRuns.delete(agentRuns.keys().next().value)
  if (event.conversationId.startsWith('dm:')) rememberPrivateChat(MUTSUMI, event.conversationId)
  if (event.status === 'error') {
    const id = event.conversationId
    clearTimeout(agentErrorTimers.get(id))
    agentErrors.set(id, `若叶睦没有回复：${event.error}`)
    agentErrorTimers.set(id, setTimeout(() => {
      agentErrors.delete(id)
      agentErrorTimers.delete(id)
    }, 8000))
  }
}

function askAboutNode(node) {
  const id = rememberPrivateChat(MUTSUMI)
  selected.value = id
  drawerOpen.value = false
  if (!drafts.get(id)) drafts.set(id, `看看 ${node.name} 的状态`)
  void nextTick(() => composer.value?.focus())
}

function runFor(message) {
  return message.agentRunId ? agentRuns.get(message.agentRunId) : null
}

function formatArgs(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 1)
}

async function toggleConsent() {
  if (consentBusy.value) return
  consentBusy.value = true
  try {
    const response = await window.chat.setAiConsent(!consentGranted.value)
    if (response.ok) consentIds.value = response.result.userIds
  } finally {
    consentBusy.value = false
  }
}

function handleEvent(event) {
  if (event.type === 'presence') {
    users.value = event.users
  } else if (event.type === 'message') {
    const message = event.message
    if (message.recipient) {
      const peer = message.sender.id === user.value?.id ? message.recipient : message.sender
      rememberPrivateChat(peer, message.conversationId)
    }
    const conversation = messages.get(message.conversationId)
    if (conversation) conversation.push(message)
    else messages.set(message.conversationId, [message])
  } else if (event.type === 'ai:round') {
    aiRoom.value?.receive(event)
  } else if (event.type === 'ai:assistant' && user.value) {
    handleAssistant(event)
  } else if (event.type === 'ai:agent') {
    handleAgentRun(event)
  } else if (event.type === 'ai:consent') {
    consentIds.value = event.userIds
  } else if (event.type === 'nodes') {
    myNodes.value = event.nodes
  } else if (event.type === 'overlay') {
    overlay.value = event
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

watch(selected, () => { drawerOpen.value = false })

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
    consentIds.value = response.result.consent ?? []
    myNodes.value = response.result.nodes ?? []
  } catch {
    if (user.value === account) catalogError.value = '无法读取模型配置，请重新登录。'
  }
}

function insertMention(mention = assistant.value.mention) {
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

provide('app', {
  chat: window.chat,
  user,
  users,
  selected,
  overlay,
  assistantProvider,
  sendText(text) {
    draft.value = text
    return sendMessage()
  },
  setDraft(text) {
    draft.value = text
  },
  open(id) {
    selected.value = id
  },
})

function onComposerKeydown(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void sendMessage()
}
</script>

<template>
  <main v-if="!user" class="auth-layout">
    <section class="auth-panel" aria-labelledby="auth-title">
      <div class="auth-header">
        <div class="app-mark" aria-hidden="true">#</div>
        <div class="auth-title-group">
          <div class="auth-kicker">
            <span>LAYER 07</span>
            <span class="auth-kicker-tag">RUSTACK OVERLAY</span>
          </div>
          <h1 id="auth-title">WIRED // lain</h1>
        </div>
      </div>
      <p class="auth-intro">{{ registering ? '注册新的覆盖网络接入凭证' : '验证身份以接入覆盖网络聊天室' }}</p>
      <div class="boot-terminal" :class="'overlay-' + overlay.state" role="status" aria-live="polite">
        <div class="boot-terminal-bar">
          <span>OVERLAY::BOOT_SEQ</span>
          <span class="boot-terminal-state">
            <span class="status-dot" :class="{ pulse: overlay.state === 'online' }" aria-hidden="true"></span>
            {{ overlay.state === 'online' ? 'ONLINE' : overlay.state === 'offline' ? 'OFFLINE' : overlay.state === 'error' ? 'ERROR' : 'LINKING' }}
          </span>
        </div>
        <ol class="boot-lines">
          <li v-for="(step, idx) in bootSteps" :key="step.key" class="boot-line" :class="['step-' + step.status, 'boot-step-' + idx]">
            <span class="boot-line-tag" aria-hidden="true">{{ step.tag }}</span>
            <span>
              {{ step.text }}
              <code v-if="step.code">{{ step.code }}</code>
              <template v-if="step.tail"> {{ step.tail }}</template>
              <span v-if="step.cursor" class="boot-cursor" aria-hidden="true"></span>
            </span>
          </li>
        </ol>
      </div>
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
      <div class="auth-footer">
        <button type="button" class="link-button" :disabled="authBusy" @click="changeMode">
          {{ registering ? '← 返回登录' : '注册新账号 →' }}
        </button>
        <span class="auth-wire-hint">IPv4 / TCP over WASM</span>
      </div>
    </section>
  </main>

  <main v-else class="chat-layout" :class="{ 'drawer-open': drawerOpen }">
    <button type="button" class="drawer-toggle" :aria-expanded="drawerOpen" aria-controls="sidebar"
      aria-label="打开会话列表" @click="drawerOpen = !drawerOpen">☰</button>
    <div class="drawer-backdrop" aria-hidden="true" @click="drawerOpen = false"></div>
    <aside id="sidebar" class="sidebar" aria-label="会话和成员">
      <div class="sidebar-brand">
        <span class="app-mark" aria-hidden="true">#</span>
        <span>WIRED</span>
        <span class="brand-sub">lain</span>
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

        <section v-if="viewFeatures.length" class="nav-section">
          <h2>工具</h2>
          <button
            v-for="feature in viewFeatures" :key="feature.id" type="button" class="nav-row feature-nav"
            :class="{ selected: selected === featureKey(feature) }"
            :aria-current="selected === featureKey(feature) ? 'true' : undefined"
            @click="selected = featureKey(feature)"
          >
            <span class="nav-icon" aria-hidden="true">{{ feature.icon ?? '◇' }}</span>
            <span class="nav-name">{{ feature.label }}</span>
          </button>
        </section>

        <section class="nav-section">
          <h2>AI 角色</h2>
          <button
            v-for="character in AI_CHARACTERS" :key="character.id" type="button" class="nav-row character-row"
            :class="{ selected: activeChat.peer?.id === character.id }"
            :aria-current="activeChat.peer?.id === character.id ? 'true' : undefined"
            @click="selected = rememberPrivateChat(character); drawerOpen = false"
          >
            <span class="nav-icon character-icon" aria-hidden="true">{{ character.icon }}</span>
            <span class="nav-name">{{ character.name }}</span>
            <span class="bot-badge">AI</span>
          </button>
        </section>

        <section v-if="myNodes.length" class="nav-section">
          <h2>我的节点 <span>{{ myNodes.length }}</span></h2>
          <button
            v-for="node in myNodes" :key="node.id" type="button" class="nav-row node-row"
            :title="`工具：${node.tools.map((tool) => tool.name).join('、')}`" @click="askAboutNode(node)"
          >
            <span class="nav-icon node-icon" aria-hidden="true">◆</span>
            <span class="nav-name">{{ node.name }}</span>
            <span class="node-ip">{{ node.ip }}</span>
          </button>
        </section>

        <section v-if="humanChats.length" class="nav-section">
          <h2>私聊</h2>
          <button
            v-for="chat in humanChats" :key="chat.id" type="button" class="nav-row"
            :class="{ selected: selected === chat.id }" :aria-current="selected === chat.id ? 'true' : undefined"
            @click="selected = chat.id"
          >
            <span class="nav-initial" aria-hidden="true">{{ chat.name[0].toUpperCase() }}</span>
            <span class="nav-name">{{ chat.name }}</span>
          </button>
        </section>

        <section class="nav-section online-section">
          <h2>在线用户 <span>{{ users.length }}</span></h2>
          <TransitionGroup name="presence" tag="div" class="presence-list">
            <button
              v-for="peer in onlinePeers" :key="peer.id" class="nav-row online-user" type="button"
              @click="selected = rememberPrivateChat(peer); drawerOpen = false"
            >
              <span class="status-dot pulse" aria-hidden="true"></span>
              <span class="nav-name">{{ peer.name }}</span>
            </button>
          </TransitionGroup>
          <p v-if="!onlinePeers.length" class="sidebar-empty">暂无其他在线用户</p>
        </section>
      </nav>

      <div class="profile">
        <span class="avatar self" aria-hidden="true">{{ user.name[0].toUpperCase() }}</span>
        <div class="profile-text">
          <div class="profile-name" :title="user.name">{{ user.name }}</div>
          <div v-if="overlay.ip" class="profile-meta" title="本机在覆盖网络中的地址">{{ overlay.ip }} · Rustack</div>
        </div>
        <button type="button" class="logout-button" @click="logout">退出</button>
      </div>
    </aside>

    <AiRoom ref="aiRoom" v-show="selected === AI_CONVERSATION" :user-id="user.id" :providers="providers" :catalog-error="catalogError" />

    <component
      :is="feature.view" v-for="feature in viewFeatures" v-show="selected === featureKey(feature)"
      :key="feature.id" class="feature-view"
    />

    <section v-show="selected !== AI_CONVERSATION && !showingFeature" class="conversation" aria-labelledby="conversation-title">
      <header class="conversation-header">
        <div class="conversation-heading">
          <span v-if="!activeChat.peer" class="channel-mark" aria-hidden="true">#</span>
          <h1 id="conversation-title">{{ activeChat.name }}</h1>
        </div>
        <span v-if="activeChat.peer" class="connection-status">
          <span class="status-dot" :class="{ offline: !peerOnline, pulse: peerOnline }" aria-hidden="true"></span>
          {{ isBotChat ? 'AI 角色 · 常驻' : peerOnline ? '在线' : '离线' }}
        </span>
        <template v-else>
          <button type="button" class="consent-toggle" :class="{ granted: consentGranted }" :disabled="consentBusy"
            :aria-pressed="consentGranted" :title="consentNames.length ? `已授权：${consentNames.join('、')}` : '暂无成员授权'"
            @click="toggleConsent">
            <span class="label-long">{{ consentGranted ? '已授权若叶睦读取我的发言' : '未授权若叶睦读取我的发言' }}</span>
            <span class="label-short">{{ consentGranted ? '睦可读' : '睦不可读' }}</span>
            <span class="consent-count">{{ consentNames.length }}/{{ users.length }}</span>
          </button>
          <span class="connection-status">
            <span class="status-dot pulse" aria-hidden="true"></span>{{ users.length }} 人在线
          </span>
        </template>
      </header>

      <div ref="messageList" class="message-list" role="log" aria-label="聊天消息">
        <div v-if="!currentMessages.length" class="empty-chat">
          <div class="empty-chat-mark" aria-hidden="true">{{ activeChat.peer ? activeChat.name[0].toUpperCase() : '#' }}</div>
          <p>还没有消息</p>
        </div>
        <article v-for="message in currentMessages" :key="message.messageId" class="message"
          :class="{ 'message-bot': message.sender.bot, 'message-self': message.sender.id === user.id }">
          <span class="avatar" :class="{ self: message.sender.id === user.id, bot: message.sender.bot }" aria-hidden="true">
            {{ senderAvatar(message.sender) }}
          </span>
          <div class="message-content">
            <header class="message-meta">
              <span class="message-author">{{ message.sender.name }}</span>
              <span v-if="message.sender.bot" class="bot-badge">AI</span>
              <time :datetime="message.sentAt">{{ timeFormat.format(new Date(message.sentAt)) }}</time>
            </header>
            <p>{{ message.text }}</p>
            <component :is="feature.messageAction" v-for="feature in messageFeatures" :key="feature.id" :message="message" />
            <details v-if="runFor(message)" class="tool-log">
              <summary>
                工具调用记录 · {{ runFor(message).steps.length }} 次
                · {{ runFor(message).provider }} / {{ runFor(message).model }}
                · 由 {{ runFor(message).requestedBy }} 触发
              </summary>
              <ol>
                <li v-for="(step, index) in runFor(message).steps" :key="step.id + index" :class="'tool-' + step.status">
                  <div class="tool-head">
                    <code>{{ step.name }}</code>
                    <span class="tool-status">{{ step.status === 'ok' ? '成功' : '失败' }}</span>
                    <span v-if="step.origin === 'server'" class="tool-origin">服务端代发</span>
                    <span class="tool-ms">{{ step.ms }} ms</span>
                  </div>
                  <div class="tool-io"><span>参数</span><pre>{{ formatArgs(step.arguments) }}</pre></div>
                  <div class="tool-io"><span>结果</span><pre>{{ formatArgs(step.result) }}</pre></div>
                </li>
              </ol>
            </details>
          </div>
        </article>
      </div>

      <Transition name="assistant-pop">
        <section v-if="visibleBubble" :key="visibleBubble.id" class="assistant-bubble"
          :class="'assistant-' + visibleBubble.kind" aria-live="polite">
          <span class="assistant-icon" aria-hidden="true">{{ assistant.icon }}</span>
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

      <form class="composer" @submit.prevent="sendMessage">
        <p v-if="activeRun" role="status" class="agent-typing">
          <span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          若叶睦正在回复（{{ activeRun.requestedBy }} 触发）
          <template v-if="activeRun.steps.length"> · 已调用 {{ activeRun.steps.map((step) => step.name).join(' → ') }}</template>
        </p>
        <p v-if="agentErrors.has(selected)" role="alert" class="error-text">{{ agentErrors.get(selected) }}</p>
        <p v-if="sendErrors.has(selected)" role="alert" class="error-text">{{ sendErrors.get(selected) }}</p>
        <p v-if="assistantNotices.has(selected)" role="status" class="notice-text assistant-notice">{{ assistantNotices.get(selected) }}</p>
        <div class="composer-box">
          <textarea
            ref="composer" v-model="draft" rows="2" maxlength="2000" aria-label="消息内容"
            :placeholder="isBotChat ? '和若叶睦说话' : activeChat.peer ? '发送私聊消息' : '发送到公共聊天室'"
            @keydown="onComposerKeydown"
          ></textarea>
          <div class="composer-actions">
            <div class="assistant-controls">
              <button v-if="!isBotChat" type="button" class="assistant-trigger" @click="insertMention()">{{ assistant.mention }}</button>
              <button v-if="!activeChat.peer" type="button" class="assistant-trigger character-trigger"
                @click="insertMention(characterMention)">{{ characterMention }}</button>
              <select v-if="providers.length" v-model="assistantProvider" aria-label="助手与若叶睦使用的模型"
                :title="assistantProvider === 'demo' ? '本地规则演示' : '发送 @ 时会把本会话的近期消息交给所选云端模型'">
                <option v-for="provider in providers" :key="provider.id" :value="provider.id" :disabled="!provider.available">
                  {{ provider.name }}{{ provider.available ? '' : ' · 未配置' }}
                </option>
              </select>
              <component :is="feature.composerAction" v-for="feature in actionFeatures" :key="feature.id" :conversation="activeChat" />
            </div>
            <button type="submit" class="primary-button" :disabled="!draft.trim() || sending">发送</button>
          </div>
        </div>
      </form>
    </section>
  </main>
</template>
