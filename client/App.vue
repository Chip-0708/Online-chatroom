<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'

const user = ref(null)
const users = ref([])
const privateChats = reactive(new Map())
const messages = reactive(new Map())
const drafts = reactive(new Map())
const sendErrors = reactive(new Map())
const selected = ref(PUBLIC_CONVERSATION)
const messageList = ref(null)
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
const onlinePeers = computed(() => users.value.filter((person) => person.id !== user.value?.id))
const peerOnline = computed(() => (
  activeChat.value.peer && users.value.some((person) => person.id === activeChat.value.peer.id)
))
const currentMessages = computed(() => messages.get(selected.value) ?? [])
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
  drafts.clear()
  sendErrors.clear()
  selected.value = PUBLIC_CONVERSATION
  registering.value = false
  authNotice.value = ''
}

function rememberPrivateChat(peer, id = privateConversationId(user.value.id, peer.id)) {
  if (!privateChats.has(id)) privateChats.set(id, { id, name: peer.name, peer })
  return id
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
  } else if (event.type === 'disconnected' && user.value) {
    resetSession()
    authNotice.value = '连接已断开，请重新登录。'
  }
}

onMounted(() => {
  unsubscribe = window.chat.onEvent(handleEvent)
})
onUnmounted(() => unsubscribe?.())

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
      }
    }
  } catch {
    authError.value = '客户端暂时无法完成操作，请重试。'
  } finally {
    authBusy.value = false
  }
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
    const response = await window.chat.send({ to: peer?.id ?? null, text })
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

    <section class="conversation" aria-labelledby="conversation-title">
      <header class="conversation-header">
        <div class="conversation-heading">
          <span v-if="!activeChat.peer" class="channel-mark" aria-hidden="true">#</span>
          <h1 id="conversation-title">{{ activeChat.name }}</h1>
        </div>
        <span v-if="activeChat.peer" class="connection-status">
          <span class="status-dot" :class="{ offline: !peerOnline }" aria-hidden="true"></span>
          {{ peerOnline ? '在线' : '离线' }}
        </span>
        <span v-else class="connection-status">
          <span class="status-dot" aria-hidden="true"></span>{{ users.length }} 人在线
        </span>
      </header>

      <div ref="messageList" class="message-list" role="log" aria-label="聊天消息">
        <div v-if="!currentMessages.length" class="empty-chat">
          <div class="empty-chat-mark" aria-hidden="true">{{ activeChat.peer ? activeChat.name[0].toUpperCase() : '#' }}</div>
          <p>还没有消息</p>
        </div>
        <article v-for="message in currentMessages" :key="message.messageId" class="message">
          <span class="avatar" :class="{ self: message.sender.id === user.id }" aria-hidden="true">
            {{ message.sender.name[0].toUpperCase() }}
          </span>
          <div class="message-content">
            <header class="message-meta">
              <span class="message-author">{{ message.sender.name }}</span>
              <time :datetime="message.sentAt">{{ timeFormat.format(new Date(message.sentAt)) }}</time>
            </header>
            <p>{{ message.text }}</p>
          </div>
        </article>
      </div>

      <form class="composer" @submit.prevent="sendMessage">
        <p v-if="sendErrors.has(selected)" role="alert" class="error-text">{{ sendErrors.get(selected) }}</p>
        <div class="composer-box">
          <textarea
            v-model="draft" rows="2" maxlength="2000" aria-label="消息内容"
            :placeholder="activeChat.peer ? '发送私聊消息' : '发送到公共聊天室'"
            @keydown="onComposerKeydown"
          ></textarea>
          <div class="composer-actions">
            <span class="keyboard-hint">Enter 发送 · Shift + Enter 换行</span>
            <button type="submit" class="primary-button" :disabled="!draft.trim() || sending">发送</button>
          </div>
        </div>
      </form>
    </section>
  </main>
</template>
