<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { AI_CONTEXT_TURNS, makeTeam, MAX_EXPERTS, MIN_EXPERTS } from '../shared/ai.js'
import AiNode from './AiNode.vue'
import AiProfile from './AiProfile.vue'
import { assistantAvatar } from './assistant-avatar.js'

const props = defineProps({
  userId: { type: String, required: true },
  providers: { type: Array, required: true },
  catalogError: { type: String, default: '' },
})

const team = ref(null)
const editing = ref(null)
const dialog = ref(null)
const editorError = ref('')
const rounds = ref([])
const currentId = ref('')
const question = ref('')
const composer = ref(null)
const body = ref(null)
const summary = ref(null)
const busy = ref(false)
const stopping = ref(false)
const avatarUploads = ref(0)
const error = ref('')
const newTopic = ref(false)
const current = computed(() => rounds.value.find((round) => round.id === currentId.value))
const running = computed(() => rounds.value.find((round) => round.status === 'running'))
const summaryReady = computed(() => current.value?.nodes.at(-1)?.status === 'done')
const latest = computed(() => rounds.value.findLast((round) => round.status === 'done'))
const contextTurns = computed(() => latest.value && !newTopic.value ? Math.min(latest.value.contextCount + 1, AI_CONTEXT_TURNS) : 0)
const realProviders = computed(() => props.providers.filter((provider) => provider.available && !provider.demo))
const storageKey = computed(() => `tcp-chat:ai-team:${props.userId}`)
const statusNames = { running: '进行中', done: '已完成', error: '有错误', cancelled: '已停止' }

function defaultTeam() {
  return makeTeam(realProviders.value.map(({ id }) => id))
}

watch(() => props.providers, (providers) => {
  if (!providers.length) return
  const defaults = defaultTeam()
  let saved
  try {
    saved = JSON.parse(localStorage.getItem(storageKey.value) ?? 'null')
  } catch {
    // 浏览器存储不可用时，仍可以配置本次会话的成员。
  }
  if (!saved?.host || !Array.isArray(saved.experts) || saved.experts.length < MIN_EXPERTS || saved.experts.length > MAX_EXPERTS) {
    team.value = defaults
    return
  }
  const values = [saved.host, ...saved.experts]
  if (values.some((profile) => !profile || typeof profile.name !== 'string' || typeof profile.role !== 'string')) {
    team.value = defaults
    return
  }
  for (const profile of values) {
    if (!providers.some((provider) => provider.available && provider.id === profile.provider)) {
      profile.provider = defaults.host.provider
    }
  }
  team.value = saved
}, { immediate: true })

function openEditor() {
  editing.value = JSON.parse(JSON.stringify(team.value))
  editorError.value = ''
  dialog.value.showModal()
}

function addExpert() {
  const experts = editing.value.experts
  let number = experts.length + 1
  while (experts.some(({ name }) => name === `专家 ${number}`)) number += 1
  experts.push({ name: `专家 ${number}`, role: '补充分析', personality: '', bio: '', provider: editing.value.host.provider })
}

function useHostModel() {
  for (const profile of editing.value.experts) profile.provider = editing.value.host.provider
}

function trackAvatarUpload(busy) {
  avatarUploads.value = Math.max(0, avatarUploads.value + (busy ? 1 : -1))
}

function saveTeam() {
  if (avatarUploads.value) return
  const profiles = [editing.value.host, ...editing.value.experts]
  const names = profiles.map((profile) => profile.name.trim().toLowerCase())
  if (profiles.some((profile) => !profile.name.trim() || !profile.role.trim())) {
    editorError.value = '请填写所有人的昵称和角色。'
    return
  }
  if (new Set(names).size !== names.length) {
    editorError.value = '主持人与专家的昵称不能重复。'
    return
  }
  team.value = editing.value
  try {
    localStorage.setItem(storageKey.value, JSON.stringify(team.value))
  } catch {
    error.value = '当前设置已生效。此客户端无法保存成员配置。'
  }
  dialog.value.close()
}

function receive(event) {
  if (!event.nodeId && event.status === 'running') {
    const avatars = new Map([team.value.host, ...team.value.experts].map((profile) => [profile.name.trim(), assistantAvatar(profile.provider, profile)]))
    const nodes = event.nodes.map((node) => ({ ...node, avatar: avatars.get(node.profile.name) }))
    rounds.value.push({ id: event.runId, status: event.status, question: event.question, nodes,
      previousRunId: event.previousRunId, contextCount: event.contextCount ?? Number(Boolean(event.previousRunId)) })
    if (rounds.value.length > 20) rounds.value.shift()
    currentId.value = event.runId
    return
  }
  const round = rounds.value.find(({ id }) => id === event.runId)
  if (!round) return
  if (event.nodeId) {
    const node = round.nodes.find(({ id }) => id === event.nodeId)
    if (node) Object.assign(node, { status: event.status, text: event.text, assignment: event.assignment ?? node.assignment })
    return
  }
  round.status = event.status
  if (event.status === 'done') newTopic.value = false
  if (event.status === 'cancelled' || event.status === 'error') {
    for (const node of round.nodes) {
      if (node.status === 'running' || node.status === 'pending') node.status = 'cancelled'
    }
  }
  if (event.text) error.value = event.text
}

defineExpose({ receive })

async function start() {
  const text = question.value.trim()
  if (!team.value || !text || busy.value || running.value) return
  busy.value = true
  error.value = ''
  try {
    const configuration = JSON.parse(JSON.stringify(team.value))
    for (const profile of [configuration.host, ...configuration.experts]) {
      delete profile.avatar
      delete profile.avatarPreset
    }
    const previousRunId = newTopic.value ? null : (latest.value?.id ?? null)
    const response = await window.chat.startAi({ question: text, previousRunId, ...configuration })
    if (!response.ok) error.value = response.message
    else if (question.value.trim() === text) question.value = ''
  } catch {
    error.value = '无法启动协作，请重试。'
  } finally {
    busy.value = false
  }
}

async function stop() {
  if (!running.value || stopping.value) return
  stopping.value = true
  try {
    const response = await window.chat.stopAi(running.value.id)
    if (!response.ok) error.value = response.message
  } catch {
    error.value = '停止请求发送失败。'
  } finally {
    stopping.value = false
  }
}

async function toggleTopic() {
  newTopic.value = !newTopic.value
  await nextTick()
  composer.value?.focus()
}

watch(currentId, () => { if (body.value) body.value.scrollTop = 0 })

function goToSummary() {
  summary.value?.scrollIntoView({ block: 'start' })
  summary.value?.focus({ preventScroll: true })
}

function composerKey(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void start()
}
</script>

<template>
  <section class="ai-room" aria-labelledby="ai-room-title">
    <header class="ai-room-header">
      <div class="ai-room-icon" aria-hidden="true">✦</div>
      <h1 id="ai-room-title">多 AI 协作室</h1>
      <button class="ai-secondary-button" type="button" :disabled="!team" @click="openEditor">成员设置</button>
    </header>

    <div ref="body" class="ai-body">
      <p v-if="catalogError" class="ai-inline-error" role="alert">{{ catalogError }}</p>
      <div v-else-if="!team" class="ai-empty" role="status">正在读取模型配置…</div>

      <template v-if="team">
        <div class="ai-roster" aria-label="当前协作成员">
          <button v-for="(profile, index) in [team.host, ...team.experts]" :key="index" type="button"
            class="ai-person" :title="profile.bio || profile.role" @click="openEditor">
            <span :data-color="index % 4" class="ai-person-avatar" aria-hidden="true">
              <img v-if="assistantAvatar(profile.provider, profile)" class="avatar-image" :src="assistantAvatar(profile.provider, profile)" alt="">
              <template v-else>{{ profile.name[0] }}</template>
            </span>
            <span><strong>{{ profile.name }}</strong><small>{{ profile.role }}</small></span>
          </button>
        </div>

        <div v-if="!current" class="ai-empty">
          <div class="ai-empty-icon" aria-hidden="true">✳</div>
          <h2>让多个 AI 一起解题</h2>
          <p>成员先各自给建议，再互相补充，最后由主持人收个尾。</p>
          <button type="button" class="ai-example" @click="question = '我们有四名组员、两周时间，请为计算机网络课程的多人聊天室设计任务分工、依赖和验收计划。'; composer?.focus()">
            为四人课程小组制定分工
          </button>
        </div>

        <div v-else class="ai-board">
          <div class="ai-round-nav" v-if="rounds.length > 1">
            <label>查看协作轮次
              <select v-model="currentId">
                <option v-for="(round, index) in rounds" :key="round.id" :value="round.id">
                  {{ index + 1 }} · {{ round.question.slice(0, 36) }}
                </option>
              </select>
            </label>
          </div>
          <div class="ai-question">
            <div class="ai-question-meta"><strong>{{ current.contextCount ? '你 · 继续讨论' : '你' }}</strong>
              <button v-if="summaryReady" type="button" class="ai-text-button ai-summary-link" @click="goToSummary">查看汇总 ↓</button>
              <span class="ai-badge" :data-status="current.status" role="status">{{ statusNames[current.status] }}</span>
            </div>
            <p>{{ current.question }}</p>
          </div>

          <div class="ai-tree" aria-label="发言树：分工、独立发言、交叉评审、结论">
            <div class="ai-stage-title">主持分工</div>
            <AiNode v-if="current.nodes[0]" :node="current.nodes[0]" :providers="providers" />
            <div class="ai-branches">
              <div class="ai-stage-title">独立发言</div>
              <div class="ai-branch-list">
                <AiNode v-for="node in current.nodes.filter((item) => item.stage === 'expert')" :key="node.id"
                  :node="node" :providers="providers" />
              </div>
            </div>
            <div v-if="current.nodes.some((item) => item.stage === 'review')" class="ai-branches">
              <div class="ai-stage-title">交叉评审</div>
              <div class="ai-branch-list">
                <AiNode v-for="node in current.nodes.filter((item) => item.stage === 'review')" :key="node.id"
                  :node="node" :providers="providers" />
              </div>
            </div>
            <section ref="summary" class="ai-summary" tabindex="-1" aria-label="汇总结果">
              <div class="ai-stage-title ai-merge">结论</div>
              <AiNode v-if="current.nodes.at(-1)" :node="current.nodes.at(-1)" :providers="providers" />
            </section>
          </div>

        </div>
      </template>
    </div>

    <form class="ai-composer" @submit.prevent="start">
      <p v-if="error" role="alert" class="ai-inline-error">{{ error }}</p>
      <div v-if="latest && !running" class="ai-follow-label">
        <span>{{ contextTurns ? '继续当前话题 · 参考最近 ' + contextTurns + ' 轮记录' : '新话题' }}</span>
        <button type="button" class="ai-text-button" @click="toggleTopic">{{ newTopic ? '继续原话题' : '另起话题' }}</button>
      </div>
      <div class="ai-input-shell">
        <textarea ref="composer" v-model="question" rows="2" maxlength="2000" aria-label="向 AI 提问"
          placeholder="输入希望团队一起解决的问题…" @keydown="composerKey"></textarea>
        <div class="ai-input-actions">
          <span>Enter 发送 · Shift + Enter 换行</span>
          <button v-if="running" type="button" class="ai-secondary-button" :disabled="stopping" @click="stop">停止</button>
          <button v-else class="primary-button" type="submit" :disabled="!team || !question.trim() || busy">开始协作</button>
        </div>
      </div>
    </form>

    <dialog ref="dialog" class="ai-dialog" aria-labelledby="ai-settings-title">
      <form v-if="editing" class="ai-settings" @submit.prevent="saveTeam">
        <header class="ai-settings-header">
          <h2 id="ai-settings-title">协作成员设置</h2>
          <button type="button" class="ai-text-button" @click="dialog.close()">关闭</button>
        </header>
        <div class="ai-settings-body">
          <AiProfile :profile="editing.host" :providers="providers" heading="主持人" @avatar-busy="trackAvatarUpload" />
          <AiProfile v-for="(profile, index) in editing.experts" :key="index" :profile="profile"
            :providers="providers" :heading="'专家 ' + (index + 1)" :removable="editing.experts.length > MIN_EXPERTS && !avatarUploads"
            @remove="editing.experts.splice(index, 1)" @avatar-busy="trackAvatarUpload" />
          <button type="button" class="ai-secondary-button" :disabled="editing.experts.length >= MAX_EXPERTS" @click="addExpert">＋ 添加专家</button>
          <button type="button" class="ai-secondary-button use-host-model" @click="useHostModel">全部使用主持人模型</button>
          <p class="ai-settings-note">每位成员可选同一个模型并设定独立的角色。云端模型会收到本轮所用的协作记录。</p>
        </div>
        <footer class="ai-settings-footer">
          <p v-if="editorError" class="ai-inline-error" role="alert">{{ editorError }}</p>
          <button type="button" class="ai-secondary-button" :disabled="avatarUploads > 0" @click="editing = defaultTeam(); editorError = ''">恢复默认</button>
          <button type="submit" class="primary-button" :disabled="avatarUploads > 0">保存配置</button>
        </footer>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.ai-branch-list { grid-template-columns: minmax(0, 1fr); gap: 0; }
.ai-branches { margin: 8px 0; }
.ai-stage-title { margin-bottom: 3px; }
.ai-question { padding: 10px 12px; }
.ai-follow-label { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.use-host-model { margin-left: 6px; }
</style>
