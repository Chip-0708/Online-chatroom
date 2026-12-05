<script>
let workbenchCount = 0
</script>

<script setup>
import { computed, defineComponent, h, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

const app = inject('app')
const prefix = `research-workbench-${++workbenchCount}`
const presets = [
  'World Model & VLA 2026 前沿进展与 DiT 架构对比',
  '多引擎 Agent 编排与分布式自发现 Agent OS 设计',
  '用户态 TCP 与 WebSocket 覆盖网络传输优化',
]
const sources = { arxiv: 'alphaXiv', github: 'GitHub', huggingface: 'HuggingFace' }
const tabs = { report: '研究报告', evidence: '研究证据', verification: '核查结果' }
const statusLabels = {
  planning: '规划中', researching: '研究中', verifying: '核查中', synthesizing: '撰写中',
  pending: '等待中', queued: '排队中', running: '运行中', active: '运行中', done: '已完成',
  completed: '已完成', success: '已完成', cancelled: '已取消', skipped: '已跳过', error: '出错', failed: '出错',
}
const pipeline = [
  ['planning', 'Planner'], ['researching', 'Parallel Researchers'],
  ['verifying', 'Critic / Verifier'], ['synthesizing', 'Synthesizer'],
]
const topic = ref('')
const runs = shallowRef(new Map())
const selectedId = ref(null)
const run = computed(() => runs.value.get(selectedId.value))
const isLive = computed(() => pipeline.some(([status]) => status === run.value?.status))
const history = computed(() => [...runs.value.values()].sort((a, b) => timestamp(b.createdAt) - timestamp(a.createdAt)))
const mobileHistory = ref(false)
const loading = ref(false)
const listError = ref('')
const starting = ref(false)
const startError = ref('')
const tab = ref('report')
const filter = ref('all')
const tabBar = ref(null)
const topicInput = ref(null)
const operations = ref(new Map())
let updatesDuringList = null
let updatesDuringStart = null
let unsubscribe
let disposed = false

function timestamp(value) {
  const time = value == null ? NaN : new Date(value).getTime()
  return Number.isFinite(time) ? time : 0
}
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
function formatDate(value) {
  return timestamp(value) ? dateFormat.format(timestamp(value)) : ''
}
function duration(ms) {
  if (!Number.isFinite(ms)) return '—'
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}
function sourceKey(source) {
  const key = String(source ?? '').toLowerCase()
  return key === 'alphaxiv' ? 'arxiv' : key
}
function safeUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return null
  try { return new URL(value).href } catch { return null }
}
function saveRun(item) {
  if (disposed || !item?.runId) return
  updatesDuringList?.add(item.runId)
  runs.value = new Map(runs.value).set(item.runId, item)
}
async function request(type, payload) {
  const reply = await app.chat.request(`research:${type}`, payload)
  if (!reply?.ok) throw new Error(reply?.message || reply?.code || '请求失败')
  return reply.result
}
async function loadHistory() {
  if (loading.value) return
  loading.value = true
  listError.value = ''
  const changed = new Set()
  updatesDuringList = changed
  try {
    const result = await request('list', {})
    if (disposed) return
    const merged = new Map(result.runs.map(item => [item.runId, item]))
    for (const id of changed) merged.set(id, runs.value.get(id))
    runs.value = merged
    if (!merged.has(selectedId.value)) selectedId.value = history.value[0]?.runId ?? null
  } catch (error) { listError.value = `历史记录加载失败。${error.message || error}` }
  finally { loading.value = false; updatesDuringList = null }
}
onMounted(() => {
  unsubscribe = app.chat.onEvent(event => {
    if (event.type !== 'research:update' || !event.run?.runId) return
    updatesDuringStart?.add(event.run.runId)
    saveRun(event.run)
    if (!selectedId.value) selectedId.value = event.run.runId
  })
  loadHistory()
})
onBeforeUnmount(() => { disposed = true; unsubscribe?.() })
watch([selectedId, () => run.value?.status], ([id, status], [previousId, previousStatus]) => {
  if (id !== previousId) filter.value = 'all'
  if (id !== previousId || !previousStatus || status === 'done') tab.value = status === 'done' ? 'report' : 'evidence'
})
function selectRun(id) {
  selectedId.value = id
  mobileHistory.value = false
}
async function start() {
  const text = topic.value.trim()
  if (!text || starting.value || isLive.value) return
  starting.value = true
  startError.value = ''
  const changed = new Set()
  updatesDuringStart = changed
  try {
    const result = await request('start', { topic: text, providerId: app.assistantProvider.value, maxSources: 4, allowReplan: true })
    if (disposed) return
    if (!changed.has(result.runId)) saveRun(result)
    selectRun(result.runId)
  } catch (error) { startError.value = `启动失败。${error.message || error}` }
  finally { starting.value = false; updatesDuringStart = null }
}
const operation = computed(() => operations.value.get(selectedId.value) ?? {})
async function perform(action) {
  const item = run.value
  if (!item) return
  const id = item.runId
  const state = operations.value.get(id) ?? {}
  if (state[action]?.busy || (action === 'publish' && state.publish?.room)) return
  const update = value => operations.value.set(id, { ...operations.value.get(id), [action]: value })
  update({ busy: true })
  try {
    if (action === 'copy') {
      await navigator.clipboard.writeText(item.report)
      update({ message: '已复制 Markdown' })
    } else if (action === 'cancel') {
      const result = await request('cancel', { runId: id })
      const current = runs.value.get(id)
      if (current && result.status && (current === item || (result.cancelled && pipeline.some(([s]) => s === current.status)))) {
        saveRun({ ...current, status: result.status })
      }
      update({ message: result.cancelled ? '取消请求已确认' : `任务状态：${statusLabels[result.status] || result.status}` })
    } else {
      const result = await request('publish', { runId: id, to: null })
      if (!result.published) throw new Error('摘要未发送')
      const room = result.conversationId || 'room:general'
      update({ message: '摘要已发送', room: room.startsWith('room:') ? room : `room:${room}` })
    }
  } catch (error) { update({ message: `${{ copy: '复制', cancel: '取消', publish: '发送' }[action]}失败。${error.message || error}`, error: true }) }
}
function usePreset(text) {
  topic.value = text
  topicInput.value?.focus()
}
function navigateTabs(event) {
  const keys = Object.keys(tabs)
  const index = keys.indexOf(tab.value)
  const target = { ArrowLeft: (index + keys.length - 1) % keys.length, ArrowRight: (index + 1) % keys.length, Home: 0, End: keys.length - 1 }[event.key]
  if (target == null) return
  event.preventDefault()
  tab.value = keys[target]
  nextTick(() => tabBar.value?.querySelector('[aria-selected="true"]')?.focus())
}
const stages = computed(() => pipeline.map(([key, label], index) => {
  const stage = run.value?.stages?.[index]
  return { ...stage, label: stage?.label || label, status: stage?.status || (run.value?.status === key ? 'running' : 'pending') }
}))
const evidence = computed(() => (run.value?.evidence ?? []).filter(item => filter.value === 'all' || sourceKey(item.source) === filter.value))
const verification = computed(() => run.value?.verification)

const InlineText = defineComponent({
  props: { text: { type: String, required: true } },
  setup(props) {
    return () => {
      const parts = []
      const pattern = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)\)|\*\*([^*\n]+)\*\*|(https:\/\/[^\s<>"'`，。；！？、]+)/giu
      let end = 0
      for (const match of props.text.matchAll(pattern)) {
        parts.push(props.text.slice(end, match.index))
        end = match.index + match[0].length
        if (match[1]) parts.push(h('code', match[1]))
        else if (match[4]) parts.push(h('strong', match[4]))
        else {
          let url = match[3] || match[5].replace(/[.,;:!?\]]+$/u, '')
          if (match[5] && url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1)
          const href = safeUrl(url)
          parts.push(href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, match[2] || url) : match[2] || url)
          if (match[5]) parts.push(match[5].slice(url.length))
        }
      }
      parts.push(props.text.slice(end))
      return h('span', parts)
    }
  },
})
function cells(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/u).map(cell => cell.trim().replace(/\\\|/g, '|'))
}
function parseReport(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/
  const heading = /^ {0,3}(#{1,6})\s+(.+)$/
  const bullet = /^\s*([-+*]|\d+[.)])\s+(.+)$/
  const tableAt = i => lines[i]?.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')
  let i = 0
  while (i < lines.length) {
    const line = lines[i++]
    if (!line.trim()) continue
    const opening = line.match(fence)
    const title = line.match(heading)
    const marker = line.match(bullet)
    if (opening) {
      const code = []
      const closing = new RegExp(`^ {0,3}${opening[1][0]}{${opening[1].length},}\\s*$`)
      while (i < lines.length && !closing.test(lines[i])) code.push(lines[i++])
      if (i < lines.length) i++
      blocks.push({ kind: 'code', text: code.join('\n'), language: opening[2].trim() })
    } else if (title) {
      blocks.push({ kind: 'heading', tag: `h${Math.min(6, title[1].length + 1)}`, text: title[2] })
    } else if (tableAt(i - 1)) {
      const headers = cells(line)
      const rows = []
      i++
      while (i < lines.length && lines[i].includes('|') && !fence.test(lines[i]) && !heading.test(lines[i])) {
        const row = cells(lines[i++])
        rows.push(headers.map((_, n) => row[n] ?? ''))
      }
      blocks.push({ kind: 'table', headers, rows })
    } else if (marker) {
      const ordered = /^\d/.test(marker[1])
      const items = [marker[2]]
      let next
      while (i < lines.length && (next = lines[i].match(bullet)) && /^\d/.test(next[1]) === ordered) {
        items.push(next[2]); i++
      }
      blocks.push({ kind: 'list', tag: ordered ? 'ol' : 'ul', start: ordered ? parseInt(marker[1], 10) : undefined, items })
    } else {
      const paragraph = [line]
      while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) && !bullet.test(lines[i]) && !tableAt(i)) paragraph.push(lines[i++])
      blocks.push({ kind: 'paragraph', text: paragraph.join('\n') })
    }
  }
  return blocks
}
const blocks = computed(() => parseReport(run.value?.report || ''))
</script>

<template>
  <section class="workbench" lang="zh-CN" aria-label="深度研究工作台">
    <header class="masthead">
      <div class="wordmark"><span class="sigil" aria-hidden="true">◈</span><h1>MULTI-AGENT DEEP RESEARCH</h1></div>
      <p class="route">Planner → Parallel Researchers <span>(alphaXiv/arXiv + GitHub + HuggingFace + Overlay Nodes)</span> → Critic/Verifier <span>(PhyAgentOS loop)</span> → Synthesizer</p>
    </header>

    <form class="composer" @submit.prevent="start">
      <label class="field-label"><span>研究主题</span>
        <span class="input-row"><span class="prompt" aria-hidden="true">&gt;</span>
          <input ref="topicInput" v-model="topic" placeholder="输入研究问题" autocomplete="off" />
        </span>
      </label>
      <button v-if="isLive" class="action cancel" type="button" :disabled="operation.cancel?.busy || starting" @click="perform('cancel')">{{ operation.cancel?.busy ? '正在取消…' : '取消研究' }}</button>
      <button v-else class="action primary" type="submit" :disabled="starting || !topic.trim()">{{ starting ? '正在启动…' : '开始研究' }}</button>
      <div class="presets" aria-label="预设主题"><button v-for="text in presets" :key="text" type="button" @click="usePreset(text)">{{ text }}</button></div>
    </form>
    <p v-if="startError" class="error" role="alert">{{ startError }}</p>
    <p v-if="operation.cancel?.message" role="status" :class="{ error: operation.cancel.error }">{{ operation.cancel.message }}</p>

    <div class="workspace">
      <aside class="rail" aria-label="研究历史">
        <div class="rail-head"><h2>研究历史 <span class="count">{{ history.length }}</span></h2>
          <button class="history-toggle" type="button" :aria-expanded="mobileHistory" @click="mobileHistory = !mobileHistory">{{ mobileHistory ? '收起' : '展开' }}</button>
        </div>
        <div class="history-body" :class="{ expanded: mobileHistory }">
          <p v-if="listError" class="error" role="alert">{{ listError }} <button type="button" @click="loadHistory">重试</button></p>
          <p v-else-if="loading" role="status">正在加载…</p>
          <p v-else-if="!history.length" class="muted">暂无研究记录</p>
          <ul class="history-list">
            <li v-for="item in history" :key="item.runId">
              <button type="button" :aria-current="item.runId === selectedId ? 'true' : undefined" @click="selectRun(item.runId)">
                <span class="history-topic">{{ item.topic }}</span>
                <span class="metadata"><span :data-status="item.status">{{ statusLabels[item.status] || item.status }}</span><span>{{ formatDate(item.createdAt) }}</span></span>
              </button>
            </li>
          </ul>
        </div>
      </aside>

      <div class="results">
        <header v-if="run" class="run-head"><h2>{{ run.topic }}</h2>
          <div class="metadata"><span class="badge" :data-status="run.status" role="status">{{ statusLabels[run.status] || run.status }}</span>
            <span>{{ run.providerId }}</span><span v-if="run.createdAt">开始 {{ formatDate(run.createdAt) }}</span><span v-if="run.finishedAt">结束 {{ formatDate(run.finishedAt) }}</span>
            <span v-if="run.replanned" class="badge amber">已重新规划</span>
          </div>
        </header>
        <ol class="pipeline" aria-label="研究流程">
          <li v-for="stage in stages" :key="stage.label" :data-status="stage.status">
            <strong>{{ stage.label }}</strong>
            <span class="stage-state"><i aria-hidden="true"></i>{{ statusLabels[stage.status] || stage.status }}<span>{{ duration(stage.durationMs) }}</span></span>
            <p v-if="stage.detail">{{ stage.detail }}</p>
          </li>
        </ol>
        <div v-if="!run" class="empty">
          <span class="empty-glyph" aria-hidden="true">◈</span>
          <h2>{{ loading ? '正在读取研究记录' : '等待研究主题' }}</h2>
          <p>输入问题或选择预设主题以开始研究。</p>
        </div>
        <template v-else>
          <p v-if="run.error" class="error" role="alert">{{ run.error }}</p>
          <details v-if="run.plan?.summary || run.plan?.subQuestions?.length" class="plan" :key="run.runId">
            <summary>研究计划</summary><p v-if="run.plan.summary">{{ run.plan.summary }}</p>
            <ul v-if="run.plan.subQuestions?.length"><li v-for="(question, i) in run.plan.subQuestions" :key="i">{{ question }}</li></ul>
          </details>
          <div ref="tabBar" class="tab-bar" role="tablist" aria-label="研究结果" @keydown="navigateTabs">
            <button v-for="(label, key) in tabs" :id="`${prefix}-${key}`" :key="key" type="button" role="tab" :aria-controls="`${prefix}-panel-${key}`" :aria-selected="tab === key" :tabindex="tab === key ? 0 : -1" @click="tab = key">{{ label }}</button>
          </div>
          <section v-show="tab === 'report'" :id="`${prefix}-panel-report`" class="panel" role="tabpanel" :aria-labelledby="`${prefix}-report`" tabindex="0">
            <template v-if="run.report">
              <div class="toolbar">
                <button type="button" :disabled="operation.copy?.busy" @click="perform('copy')">复制 Markdown</button>
                <button type="button" :disabled="run.status !== 'done' || operation.publish?.busy || !!operation.publish?.room" @click="perform('publish')">{{ operation.publish?.busy ? '正在发送…' : '发送摘要到公共聊天室' }}</button>
              </div>
              <div class="feedback" aria-live="polite">
                <span v-if="operation.copy?.message" :class="{ error: operation.copy.error }">{{ operation.copy.message }}</span>
                <span v-if="operation.publish?.message" :class="{ error: operation.publish.error }">{{ operation.publish.message }}</span>
                <button v-if="operation.publish?.room" class="jump" type="button" @click="app.open(operation.publish.room)">前往公共聊天室 →</button>
              </div>
              <article class="report" aria-label="报告正文">
                <template v-for="(block, i) in blocks" :key="i">
                  <component :is="block.tag" v-if="block.kind === 'heading'"><InlineText :text="block.text" /></component>
                  <component :is="block.tag" v-else-if="block.kind === 'list'" :start="block.start"><li v-for="(item, j) in block.items" :key="j"><InlineText :text="item" /></li></component>
                  <div v-else-if="block.kind === 'table'" class="scroll" tabindex="0" role="region" aria-label="报告表格"><table>
                    <thead><tr><th v-for="(cell, j) in block.headers" :key="j" scope="col"><InlineText :text="cell" /></th></tr></thead>
                    <tbody><tr v-for="(row, j) in block.rows" :key="j"><td v-for="(cell, k) in row" :key="k"><InlineText :text="cell" /></td></tr></tbody>
                  </table></div>
                  <figure v-else-if="block.kind === 'code'" class="code-block"><figcaption v-if="block.language">{{ block.language }}</figcaption><pre tabindex="0"><code>{{ block.text }}</code></pre></figure>
                  <p v-else><InlineText :text="block.text" /></p>
                </template>
              </article>
            </template>
            <p v-else class="placeholder">暂无研究报告</p>
          </section>

          <section v-show="tab === 'evidence'" :id="`${prefix}-panel-evidence`" class="panel" role="tabpanel" :aria-labelledby="`${prefix}-evidence`" tabindex="0">
            <div class="filters" role="group" aria-label="按证据来源筛选">
              <button type="button" :aria-pressed="filter === 'all'" @click="filter = 'all'">全部 <span>{{ run.evidence?.length ?? 0 }}</span></button>
              <button v-for="(label, key) in sources" :key="key" type="button" :aria-pressed="filter === key" @click="filter = key">{{ label }} <span :aria-label="`来源统计 ${run.sourceStats?.[key]?.count ?? '待确认'}`">{{ run.sourceStats?.[key]?.count ?? '—' }}</span></button>
            </div>
            <p class="sr-only" role="status">当前显示 {{ evidence.length }} 条证据</p>
            <div class="cards"><article v-for="item in evidence" :key="item.id" class="card">
              <div class="metadata"><span class="source">{{ sources[sourceKey(item.source)] || item.source }}</span>
                <span v-if="item.year != null" class="badge">{{ item.year }}</span><span v-if="item.stars != null" class="badge">★ {{ item.stars }}</span><span v-if="item.downloads != null" class="badge">下载 {{ item.downloads }}</span>
              </div>
              <h3><a v-if="safeUrl(item.url)" :href="safeUrl(item.url)" target="_blank" rel="noopener noreferrer">{{ item.title }} <span aria-hidden="true">↗</span></a><template v-else>{{ item.title }}</template></h3>
              <p v-if="item.summary">{{ item.summary }}</p>
              <div class="metadata"><span v-if="item.arxivId">{{ item.arxivId }}</span><span v-if="item.language">{{ item.language }}</span><span v-if="item.pipelineTag">{{ item.pipelineTag }}</span></div>
            </article></div>
            <p v-if="!evidence.length" class="placeholder">{{ filter === 'all' ? '暂无研究证据' : '该来源暂无证据' }}</p>
          </section>

          <section v-show="tab === 'verification'" :id="`${prefix}-panel-verification`" class="panel" role="tabpanel" :aria-labelledby="`${prefix}-verification`" tabindex="0">
            <template v-if="verification">
              <div class="verdict"><span class="score">Critic <b>{{ verification.score ?? '—' }}</b> / 100</span><strong>{{ verification.verdict }}</strong><span v-if="verification.needsReplan" class="badge amber">建议重新规划</span></div>
              <p v-if="verification.summary">{{ verification.summary }}</p>
              <div v-for="(label, key) in { gaps: '证据缺口', contradictions: '矛盾项', suggestions: '建议' }" :key="key" class="check-group">
                <h3>{{ label }}</h3><ul v-if="verification[key]?.length"><li v-for="(entry, i) in verification[key]" :key="i">{{ entry }}</li></ul><p v-else class="muted">暂无记录</p>
              </div>
              <h3>引文核查</h3><div v-if="verification.citationChecks?.length" class="scroll" tabindex="0" role="region" aria-label="引文核查表"><table>
                <thead><tr><th scope="col">引用</th><th scope="col">来源</th><th scope="col">状态</th><th scope="col">说明</th></tr></thead>
                <tbody><tr v-for="(check, i) in verification.citationChecks" :key="i"><td><span class="ref">{{ check.ref ?? check.id }}</span> <a v-if="safeUrl(check.url)" :href="safeUrl(check.url)" target="_blank" rel="noopener noreferrer">{{ check.title || check.url }}</a><template v-else>{{ check.title }}</template></td><td>{{ sources[sourceKey(check.source)] || check.source }}</td><td>{{ check.status }}</td><td>{{ check.note }}</td></tr></tbody>
              </table></div><p v-else class="muted">暂无引文核查记录</p>
            </template>
            <p v-else class="placeholder">暂无核查结果</p>
          </section>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.workbench {
  min-width: 0;
  width: 100%;
  max-width: 96rem;
  margin-inline: auto;
  padding: clamp(1rem, 3vw, 3rem);
  background: var(--bg);
  color: var(--text);
  font: 0.94rem/1.6 var(--font-sans);
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.workbench :is(h1, h2, h3, h4, h5, h6, p, ol, ul, figure) { margin: 0; }
.workbench :is(ul, ol) { padding-inline-start: 1.4em; }
.workbench :is(button, input) { font: inherit; color: inherit; }
.workbench button {
  min-height: 2.2rem;
  padding: .3rem .75rem;
  border: 1px solid var(--line-strong);
  border-radius: .25rem;
  background: var(--surface);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.workbench button:hover:enabled { border-color: var(--cyan); color: var(--cyan-hover); }
.workbench button:disabled { cursor: default; color: var(--muted); background: var(--surface-2); border-color: var(--line); }
.workbench :deep(:focus-visible) { outline: 2px solid var(--cyan); outline-offset: 2px; }
.workbench :deep(a) { color: var(--cyan); text-underline-offset: .2em; }
.workbench :deep(a:hover) { color: var(--cyan-hover); }
.workbench h2 { font-size: 1.16rem; line-height: 1.45; color: var(--text-bright); }
.workbench h3 { font-size: 1rem; color: var(--text-bright); }
.masthead { padding-block: .4rem 1.4rem; }
.wordmark, .metadata, .toolbar, .filters, .feedback, .verdict, .presets, .rail-head { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
.wordmark { flex-wrap: nowrap; gap: .85rem; }
.sigil { color: var(--cyan); font: 2.6rem/1 var(--font-mono); }
.wordmark h1 { color: var(--text-bright); font: 700 clamp(1.25rem, 3vw, 2.3rem)/1.15 var(--font-mono); letter-spacing: -.045em; }
.masthead .route { margin-top: .7rem; max-width: 100ch; color: var(--muted); font: .8rem/1.7 var(--font-mono); }
.route span { color: var(--text); }
.composer { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: .7rem; padding: 1rem; background: var(--surface); }
.field-label { display: grid; gap: .45rem; color: var(--text); font-weight: 600; }
.input-row { display: flex; align-items: center; gap: .65rem; background: var(--bg-deep); border: 1px solid var(--line-strong); border-radius: .25rem; padding-inline: .8rem; }
.input-row:focus-within { border-color: var(--cyan); }
.prompt { font: 1.15rem var(--font-mono); color: var(--cyan); }
.input-row input { flex: 1; width: 100%; min-width: 0; min-height: 2.75rem; background: transparent; border: 0; font-weight: 400; }
.input-row input::placeholder { color: var(--muted); }
.composer .action { min-height: calc(2.75rem + 2px); padding-inline: 1.25rem; font-weight: 700; }
.composer .primary:enabled { background: var(--cyan); color: var(--bg-deep); border-color: var(--cyan); }
.composer .primary:hover:enabled { background: var(--cyan-hover); }
.composer .cancel { color: var(--amber); border-color: var(--amber); }
.presets { grid-column: 1 / -1; gap: .4rem; }
.presets button { font-size: .78rem; text-align: start; color: var(--muted); background: var(--bg); }
.workspace { display: grid; grid-template-columns: clamp(11rem, 19%, 16rem) minmax(0, 1fr); align-items: start; gap: clamp(1rem, 2.2vw, 2.4rem); margin-top: 1.6rem; }
.rail { min-width: 0; padding: .85rem .6rem; background: var(--sidebar); }
.rail-head { justify-content: space-between; padding: 0 .4rem .6rem; }
.rail-head h2 { font-size: .9rem; }
.count, .metadata, .stage-state, .ref { font: .75rem/1.55 var(--font-mono); color: var(--muted); }
.count { margin-inline-start: .4rem; }
.history-toggle { display: none; }
.history-body { max-height: 66vh; overflow-y: auto; padding: .25rem; }
.history-body > p { padding: .4rem; }
.rail .history-list, .results .pipeline { list-style: none; padding: 0; }
.history-list li + li { margin-top: .25rem; }
.history-list button { display: grid; width: 100%; gap: .45rem; padding: .65rem; text-align: start; background: transparent; border-color: transparent; }
.history-list button[aria-current="true"] { background: var(--cyan-soft); border-inline-start-color: var(--cyan); }
.history-topic { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.history-list .metadata { justify-content: space-between; }
.results, .panel { min-width: 0; }
.run-head { display: grid; gap: .6rem; margin-bottom: 1rem; }
.run-head h2 { font-size: clamp(1.15rem, 2vw, 1.6rem); }
.metadata { column-gap: .7rem; }
.badge { display: inline-block; background: var(--surface-3); border-radius: .2rem; padding: .1rem .4rem; font: .75rem/1.55 var(--font-mono); }
.badge.amber, [data-status="cancelled"] { color: var(--amber); }
[data-status="done"], [data-status="completed"], [data-status="success"] { color: var(--mutsumi-bright); }
:is([data-status="running"], [data-status="active"], [data-status="planning"], [data-status="researching"], [data-status="verifying"], [data-status="synthesizing"]) { color: var(--cyan); }
.error, [data-status="error"], [data-status="failed"] { color: var(--red); }
.workbench p.error { margin-block: .65rem; }
.pipeline { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: .4rem; color: var(--muted); }
.pipeline li { background: var(--surface-2); padding: .7rem; border-top: 2px solid currentColor; }
.pipeline li:is([data-status="pending"], [data-status="queued"]) { border-color: var(--line-strong); }
.pipeline strong { display: block; font: 600 .82rem/1.45 var(--font-mono); color: var(--text); }
.stage-state { display: flex; align-items: baseline; flex-wrap: wrap; gap: .3rem; margin-top: .4rem; color: inherit; }
.stage-state i { align-self: center; width: .4rem; height: .4rem; background: currentColor; border-radius: 50%; }
.stage-state span { margin-inline-start: auto; color: var(--muted); }
.pipeline p { margin-top: .5rem; font-size: .8rem; color: var(--muted); white-space: pre-line; }
.empty { display: grid; justify-items: center; align-content: center; gap: .45rem; min-height: 16rem; margin-top: 1rem; text-align: center; background: radial-gradient(ellipse at center, var(--cyan-soft), transparent 70%); }
.empty-glyph { color: var(--cyan); font: 2.5rem/1.2 var(--font-mono); }
.empty p, .muted, .placeholder { color: var(--muted); }
.plan { margin-top: 1rem; }
.plan summary { cursor: pointer; width: fit-content; color: var(--cyan); }
.plan p, .plan ul { margin-top: .5rem; }
.tab-bar { display: flex; margin-top: 1.2rem; gap: .25rem; box-shadow: inset 0 -1px var(--line); }
.tab-bar button { background: transparent; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: var(--muted); padding: .65rem .9rem; }
.tab-bar button[aria-selected="true"] { color: var(--cyan); border-bottom-color: var(--cyan); }
.panel { padding-block: 1.1rem; }
.toolbar button, .filters button { font-size: .82rem; }
.filters button[aria-pressed="true"] { background: var(--cyan-soft); color: var(--cyan); border-color: var(--line-cyan); }
.filters button span { margin-inline-start: .25rem; font-family: var(--font-mono); }
.feedback { font-size: .83rem; color: var(--mutsumi-bright); }
.feedback:not(:empty) { margin-top: .55rem; }
.feedback .jump { color: var(--cyan); border: none; background: transparent; text-decoration: underline; }
.report { margin-top: 1.15rem; max-width: 86ch; line-height: 1.85; }
.report > * + * { margin-top: .8rem; }
.report > :is(h2, h3, h4, h5, h6):not(:first-child) { margin-top: 1.6rem; }
.report p { white-space: pre-line; }
.report :deep(code) { font: .87em/1.6 var(--font-mono); background: var(--surface-2); color: var(--mutsumi-bright); padding: .08em .3em; }
.code-block { background: var(--bg-deep); border-inline-start: 2px solid var(--line-strong); }
.code-block figcaption { padding: .4rem .85rem 0; font: .75rem var(--font-mono); color: var(--muted); }
.code-block pre { overflow-x: auto; margin: 0; padding: .85rem; }
.code-block pre code { padding: 0; background: transparent; }
.scroll { max-width: 100%; overflow-x: auto; }
.workbench table { width: 100%; border-collapse: collapse; font-size: .85rem; }
.workbench :is(td, th) { padding: .52rem .7rem; min-width: 5rem; text-align: start; vertical-align: top; border-bottom: 1px solid var(--line); }
.workbench th { color: var(--text-bright); background: var(--surface-2); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 19rem), 1fr)); gap: .7rem; margin-top: .9rem; }
.card { padding: 1rem; background: var(--surface); min-width: 0; }
.card h3, .card p, .card .metadata:not(:first-child):not(:empty) { margin-top: .5rem; }
.card h3 a { color: var(--text-bright); text-decoration-color: var(--line-strong); }
.card h3 a span, .source { color: var(--cyan); }
.card p { font-size: .88rem; white-space: pre-line; }
.verdict { margin-bottom: .8rem; }
.score { padding: .4rem .75rem; background: var(--violet-soft); color: var(--violet); font: .84rem var(--font-mono); }
.score b { font-size: 1.3rem; }
.check-group { margin-block: 1rem; }
.check-group ul { margin-top: .3rem; }
.placeholder { padding: 1.5rem .25rem; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@container (max-width: 56rem) {
  .workspace { grid-template-columns: 1fr; }
  .history-toggle { display: inline-block; }
  .rail-head { padding-bottom: 0; }
  .history-body { display: none; max-height: 18rem; }
  .history-body.expanded { display: block; margin-top: .5rem; }
  .history-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }
}
@container (max-width: 38rem) {
  .pipeline { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .composer { grid-template-columns: 1fr; }
  .presets { display: flex; flex-wrap: nowrap; overflow-x: auto; padding: .2rem; }
  .presets button { flex: none; max-width: 86%; }
  .tab-bar button { flex: 1; padding-inline: .25rem; }
  .wordmark { align-items: flex-start; }
  .sigil { font-size: 1.75rem; }
}
@media (prefers-reduced-motion: reduce) {
  .workbench button { transition: none; }
}
</style>
