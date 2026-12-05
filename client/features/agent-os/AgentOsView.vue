<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { privateConversationId } from '../../../shared/messages.js'
import { MUTSUMI } from '../../../shared/ai.js'

const app = inject('app')
const nodes = ref([])
const query = ref('')
const filter = ref('')
const loading = ref(true)
const loaded = ref(false)
const discoveryError = ref('')
const now = ref(Date.now())
const mode = ref('node')
const target = ref('')
const toolName = ref('')
const argumentsText = ref('{}')
const editor = ref(null)
const runnerHeading = ref(null)
const busy = ref(false)
const runError = ref('')
const execution = ref(null)
const confirmation = ref(null)
let requestId = 0
let eventRevision = 0
let session = 0
let ticker
let unsubscribe

const capabilities = computed(() => [...new Set(nodes.value.flatMap(n => n.capabilities))].sort())
const filterOptions = computed(() => filter.value && !capabilities.value.includes(filter.value)
  ? [...capabilities.value, filter.value]
  : capabilities.value)
const toolCount = computed(() => new Set(nodes.value.flatMap(n => n.tools.map(t => t.name))).size)
const onlineCount = computed(() => nodes.value.filter(n => n.status === 'online').length)
const visibleNodes = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return nodes.value.filter(n => (!filter.value || n.capabilities.includes(filter.value)) &&
    [n.id, n.name, n.ip, n.meta?.host, n.meta?.os, n.meta?.arch, n.meta?.role, n.meta?.region,
      n.meta?.tailscaleIp, ...(n.meta?.gpus ?? []), ...n.capabilities, ...n.tools.map(t => t.name)]
      .some(value => value?.toLowerCase().includes(needle)))
})
const targets = computed(() => mode.value === 'node'
  ? nodes.value.map(n => ({ value: n.id, label: n.name }))
  : capabilities.value.map(c => ({ value: c, label: c })))
const tools = computed(() => {
  const available = new Map()
  for (const n of nodes.value) {
    if (mode.value === 'node' ? n.id !== target.value : !n.capabilities.includes(target.value)) continue
    for (const tool of n.tools) if (!available.has(tool.name)) available.set(tool.name, tool)
  }
  return [...available.values()].sort((a, b) => a.name.localeCompare(b.name))
})
const tool = computed(() => tools.value.find(t => t.name === toolName.value))
const schemaText = computed(() => JSON.stringify(tool.value?.inputSchema ?? {}, null, 2))
const output = computed(() => JSON.stringify(execution.value?.result, null, 2))

function sample(schema = {}, depth = 0) {
  if (Object.hasOwn(schema, 'default')) return schema.default
  if (schema.examples?.length) return schema.examples[0]
  if (Object.hasOwn(schema, 'const')) return schema.const
  if (schema.enum?.length) return schema.enum[0]
  if (depth >= 12) return null
  const variant = schema.oneOf?.[0] ?? schema.anyOf?.[0]
  if (variant) return sample(variant, depth + 1)
  const type = Array.isArray(schema.type) ? schema.type.find(t => t !== 'null') : schema.type
  if (type === 'object' || schema.properties) {
    return Object.fromEntries(Object.entries(schema.properties ?? {})
      .map(([key, child]) => [key, sample(child, depth + 1)]))
  }
  if (type === 'array') return []
  if (type === 'integer' || type === 'number') return schema.minimum ?? 0
  if (type === 'boolean') return false
  return type === 'null' ? null : ''
}

function resetResult() {
  execution.value = null
  confirmation.value = null
  runError.value = ''
}

watch([mode, target, toolName], () => {
  resetResult()
  argumentsText.value = JSON.stringify(sample({ type: 'object', ...tool.value?.inputSchema }), null, 2)
}, { flush: 'sync' })

watch([targets, busy], () => {
  if (!busy.value && !targets.value.some(t => t.value === target.value)) target.value = targets.value[0]?.value ?? ''
}, { immediate: true, flush: 'sync' })
watch([tools, busy], () => {
  if (!busy.value && !tool.value) toolName.value = tools.value[0]?.name ?? ''
}, { immediate: true, flush: 'sync' })

async function refresh() {
  const id = ++requestId
  const revision = eventRevision
  loading.value = true
  discoveryError.value = ''
  try {
    const response = await app.chat.request('agentos:nodes', {})
    if (id !== requestId || revision !== eventRevision) return
    if (!response.ok) throw new Error(response.message || response.code || '节点读取失败')
    nodes.value = response.result.nodes
    loaded.value = true
  } catch (error) {
    if (id === requestId && revision === eventRevision) discoveryError.value = error.message || '节点读取失败'
  } finally {
    if (id === requestId) loading.value = false
  }
}

onMounted(() => {
  unsubscribe = app.chat.onEvent(event => {
    if (event.type !== 'nodes' || !Array.isArray(event.nodes)) return
    eventRevision++
    nodes.value = event.nodes
    loaded.value = true
    discoveryError.value = ''
  })
  refresh()
  ticker = setInterval(() => { now.value = Date.now() }, 5000)
})
watch(app.user, () => {
  session++
  nodes.value = []
  busy.value = false
  loaded.value = false
  filter.value = ''
  query.value = ''
  resetResult()
  refresh()
})
onBeforeUnmount(() => {
  requestId++
  session++
  unsubscribe?.()
  clearInterval(ticker)
})

function metadata(n) {
  const m = n.meta ?? {}
  return [['HOST', m.host], ['OS', m.os], ['ARCH', m.arch], ['ROLE', m.role], ['REGION', m.region],
    ['TAILSCALE', m.tailscaleIp], ['GPUs', m.gpus?.join(' · ')]].filter(([, value]) => value)
}
function heartbeat(value) {
  const stamp = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value)
  if (!Number.isFinite(stamp)) return '未知'
  const seconds = Math.max(0, Math.floor((now.value - stamp) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return `${Math.floor(seconds / 86400)} 天前`
}
async function pickTool(n, t) {
  mode.value = 'node'
  target.value = n.id
  toolName.value = t.name
  await nextTick()
  runnerHeading.value?.focus()
}
function askMutsumi(n) {
  app.open(app.user?.value?.id ? privateConversationId(app.user.value.id, MUTSUMI.id) : 'room:general')
  app.setDraft(`看看 ${n.name} 的状态`)
}

async function invoke(pending = null) {
  if (busy.value || !tool.value) return
  const currentSession = session
  runError.value = ''
  let payload
  if (pending) {
    const { original, node, token, keys } = pending
    const args = { ...original.arguments }
    for (const key of keys) args[key] = token
    payload = { node, tool: original.tool, arguments: args }
  } else {
    let args
    try {
      args = JSON.parse(argumentsText.value)
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是 JSON 对象')
    } catch (error) {
      runError.value = `参数格式错误 · ${error.message}`
      editor.value?.focus()
      return
    }
    payload = { [mode.value]: target.value, tool: toolName.value, arguments: args }
  }
  const originalSchema = tool.value.inputSchema
  resetResult()
  busy.value = true
  try {
    const response = await app.chat.request('agentos:invoke', payload)
    if (currentSession !== session) return
    if (!response.ok) throw new Error(response.message || response.code || '调用失败')
    execution.value = response.result
    const { result, node } = response.result
    if (result?.needs_confirmation === true && result.token) {
      const routedTool = nodes.value.find(n => n.id === node || n.name === node)?.tools.find(t => t.name === payload.tool)
      const properties = (routedTool?.inputSchema ?? originalSchema)?.properties ?? {}
      const keys = ['confirm_token', 'token'].filter(key => Object.hasOwn(properties, key))
      confirmation.value = { original: payload, node, token: result.token, keys: keys.length ? keys : ['token'] }
    }
  } catch (error) {
    if (currentSession === session) runError.value = error.message || '调用失败'
  } finally {
    if (currentSession === session) busy.value = false
  }
}
</script>

<template>
  <section class="console" aria-label="Agent OS 分布式控制台">
    <header class="mast">
      <div class="mast-row">
        <h1>AGENT OS <span>// DISTRIBUTED MESH</span></h1>
        <button class="refresh" type="button" :disabled="loading" @click="refresh">
          <span aria-hidden="true">↻</span> {{ loading ? 'Refreshing…' : 'Refresh' }}
        </button>
      </div>
      <div class="counters" role="status">
        <span><b>{{ nodes.length }}</b> NODES</span><span><b>{{ capabilities.length }}</b> CAPABILITIES</span>
        <span title="按工具名称去重"><b>{{ toolCount }}</b> TOOLS</span><span class="online-count">{{ onlineCount }} ONLINE</span>
      </div>
      <div class="filters">
        <label class="search"><span aria-hidden="true">⌕</span><input v-model="query" type="search" aria-label="搜索节点、能力或工具" placeholder="搜索节点、能力或工具" /></label>
        <div class="chips" role="group" aria-label="按能力筛选节点">
          <button type="button" class="chip" :aria-pressed="!filter" @click="filter = ''">全部</button>
          <button v-for="cap in filterOptions" :key="cap" type="button" class="chip" :aria-pressed="cap === filter" @click="filter = filter === cap ? '' : cap">{{ cap }}</button>
        </div>
      </div>
    </header>

    <section class="directory" aria-label="分布式节点">
      <div class="section-title"><h2>Distributed Node Grid</h2><span>{{ visibleNodes.length }} / {{ nodes.length }}</span></div>
      <p v-if="discoveryError" class="error" role="alert">{{ discoveryError }}</p>
      <div v-if="visibleNodes.length" class="grid">
        <article v-for="n in visibleNodes" :key="n.id" class="card">
          <header class="card-head">
            <div><h3>{{ n.name }}</h3><code class="ip">{{ n.ip || 'IP 未上报' }}</code></div>
            <span class="status" :class="{ online: n.status === 'online' }"><i aria-hidden="true"></i>{{ n.status }}</span>
          </header>
          <dl v-if="metadata(n).length" class="metadata">
            <template v-for="[label, value] in metadata(n)" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template>
          </dl>
          <div class="metrics">
            <div v-for="[label, value] in [['MEM', n.metrics?.memUsedPct], ['GPU', n.metrics?.gpuUtil]]" :key="label" class="meter">
              <span>{{ label }}</span><strong>{{ Number.isFinite(value) ? `${Math.round(value)}%` : '—' }}</strong>
              <span class="track" aria-hidden="true"><i :style="{ width: `${Math.min(100, Math.max(0, value || 0))}%` }"></i></span>
            </div>
            <div class="metric"><span>LOAD</span> {{ n.metrics?.load?.map(v => v.toFixed(2)).join(' / ') || '—' }}</div>
            <div class="metric"><span>JOBS</span> {{ n.metrics?.activeJobs ?? '—' }}</div>
          </div>
          <div class="heartbeat">最近心跳 <span>{{ heartbeat(n.lastSeen) }}</span></div>
          <div v-if="n.capabilities.length" class="chips"><span v-for="cap in n.capabilities" :key="cap" class="cap">{{ cap }}</span></div>
          <div v-if="n.tools.length" class="tools"><button v-for="t in n.tools" :key="t.name" type="button" :title="t.description" :disabled="busy" @click="pickTool(n, t)"><span aria-hidden="true">›</span> {{ t.name }}</button></div>
          <button type="button" class="ask" @click="askMutsumi(n)">在聊天中询问若叶睦 <span aria-hidden="true">↗</span></button>
        </article>
      </div>
      <div v-else-if="loaded && !nodes.length" class="empty">
        <h3>等待节点接入</h3><p>在节点主机上运行以下命令接入 ecosystem 节点，将账号和节点名替换为实际值。</p>
        <pre><code>node agent/ecosystem/node.js --server https://lain.candlest.cc --user &lt;账号&gt; --name &lt;节点名&gt;</code></pre>
      </div>
      <div v-else-if="loaded" class="empty"><p role="status">没有匹配的节点</p><button type="button" @click="query = ''; filter = ''">清除筛选</button></div>
      <p v-else-if="loading" role="status">正在读取节点…</p>
    </section>

    <section class="runner" aria-label="Interactive MCP Tool Runner">
      <div class="section-title"><h2 ref="runnerHeading" tabindex="-1">Interactive MCP Tool Runner</h2><span>CAPABILITY ROUTER</span></div>
      <div class="workbench">
        <form @submit.prevent="invoke()">
          <fieldset :disabled="busy">
            <legend class="sr-only">调用配置</legend>
            <div class="modes" role="group" aria-label="路由模式">
              <button type="button" :aria-pressed="mode === 'node'" @click="mode = 'node'">指定节点调用</button>
              <button type="button" :aria-pressed="mode === 'capability'" @click="mode = 'capability'">按能力自动路由</button>
            </div>
            <div class="selectors">
              <label>{{ mode === 'node' ? '目标节点' : '目标能力' }}<select v-model="target" :disabled="!targets.length"><option v-if="!targets.length" value="">暂无目标</option><option v-for="t in targets" :key="t.value" :value="t.value">{{ t.label }}</option></select></label>
              <label>MCP 工具<select v-model="toolName" :disabled="!tools.length"><option v-if="!tools.length" value="">暂无工具</option><option v-for="t in tools" :key="t.name" :value="t.name">{{ t.name }}</option></select></label>
            </div>
            <p v-if="tool?.description" class="description">{{ tool.description }}</p>
            <details v-if="tool"><summary>输入 schema</summary><pre>{{ schemaText }}</pre></details>
            <label class="args">JSON 参数<textarea ref="editor" v-model="argumentsText" rows="7" spellcheck="false" autocapitalize="off" :disabled="!tool" @input="resetResult"></textarea></label>
            <button class="run" type="submit" :disabled="busy || !tool"><span aria-hidden="true">▷</span> {{ busy ? '执行中…' : 'Run' }}</button>
          </fieldset>
        </form>
        <div class="result">
          <h3>执行结果</h3>
          <div aria-live="polite" aria-atomic="true">
            <p v-if="runError" class="error">{{ runError }}</p>
            <p v-else-if="busy" class="idle">正在等待节点响应…</p>
            <p v-else-if="execution" class="receipt">{{ nodes.find(n => n.id === execution.node)?.name ?? execution.node }} <span>· {{ execution.durationMs }} ms</span></p>
            <p v-else class="idle">等待调用</p>
          </div>
          <div v-if="confirmation" class="warning" role="region" aria-label="执行确认">
            <strong role="status">需要确认执行</strong><p>{{ execution.result.summary }}</p>
            <button type="button" :disabled="busy" @click="invoke(confirmation)">确认执行 (携带 Token)</button>
          </div>
          <pre v-if="execution" tabindex="0" aria-label="JSON 执行结果">{{ output }}</pre>
        </div>
      </div>
    </section>
  </section>
</template>

<style scoped>
.console {
  color-scheme: dark;
  width: 100%;
  min-width: 0;
  max-width: 100rem;
  margin-inline: auto;
  padding: clamp(1rem, 3vw, 2.5rem);
  background: var(--bg);
  color: var(--text);
  font: .875rem/1.55 var(--font-sans);
  overflow-wrap: anywhere;
}
.console :is(h1, h2, h3, p, dl, dd, pre) { margin: 0; }
.console :is(button, input, textarea, select) { font: inherit; color: inherit; }
.console button {
  padding: .45rem .75rem;
  border: 1px solid var(--line-strong);
  border-radius: .3rem;
  background: var(--surface-2);
  cursor: pointer;
  overflow-wrap: anywhere;
}
.console button:hover:enabled { color: var(--cyan-hover); border-color: var(--cyan); }
.console :is(button, select, textarea):disabled { opacity: .55; cursor: default; }
.console :is(button, input, textarea, select, summary, [tabindex]):focus-visible {
  outline: 2px solid var(--cyan);
  outline-offset: 3px;
}
.mast { padding-bottom: 1.25rem; border-bottom: 1px solid var(--line-cyan); }
.mast-row, .section-title, .card-head, .heartbeat { display: flex; justify-content: space-between; align-items: center; gap: .75rem; }
.mast-row h1 { color: var(--text-bright); font: 700 clamp(1.6rem, 4vw, 3rem)/1.15 var(--font-mono); letter-spacing: -.055em; }
.mast-row h1 span { display: inline-block; color: var(--cyan); font-size: .42em; letter-spacing: .065em; }
.console .refresh { flex: none; font-family: var(--font-mono); }
.counters, .filters, .chips, .tools, .modes { display: flex; align-items: center; flex-wrap: wrap; gap: .45rem; }
.counters { margin: 1rem 0 1.5rem; gap: .55rem 1.35rem; }
.counters, .section-title > span, .metadata dt, .metrics, .status, .chip, .cap, .ip, .tools button, .receipt, .heartbeat span { font-family: var(--font-mono); }
.counters, .section-title > span { color: var(--muted); font-size: .72rem; letter-spacing: .065em; }
.counters b { color: var(--text-bright); font-size: 1.05rem; }
.online-count { color: var(--cyan); }
.filters { gap: .75rem 1rem; }
.search { display: flex; align-items: center; gap: .5rem; padding-inline-start: .75rem; width: min(100%, 19rem); background: var(--bg-deep); border: 1px solid var(--line-strong); border-radius: .3rem; }
.search span { color: var(--cyan); font-size: 1.2rem; }
.search input { min-width: 0; width: 100%; padding: .55rem; background: transparent; border: 0; }
.filters .chips { flex: 1 1 18rem; }
.console .chip, .cap { font-size: .75rem; padding: .22rem .58rem; border-radius: .2rem; }
.console [aria-pressed='true'] { background: var(--cyan-soft); color: var(--cyan); border-color: var(--line-cyan); }
.directory, .runner { margin-top: clamp(1.5rem, 3vw, 2.5rem); }
.section-title { margin-bottom: .85rem; flex-wrap: wrap; }
.section-title h2 { font: 600 clamp(1.05rem, 2vw, 1.3rem)/1.3 var(--font-mono); color: var(--text-bright); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr)); gap: .9rem; }
.card, .empty, .workbench { background: var(--surface); border-radius: .4rem; }
.card { min-width: 0; display: flex; flex-direction: column; align-items: stretch; gap: .9rem; padding: 1.15rem; box-shadow: inset 0 1px var(--line-strong); }
.card-head { align-items: flex-start; }
.card h3, .empty h3, .result h3 { color: var(--text-bright); font-size: 1rem; }
.ip { color: var(--cyan); }
.status { display: inline-flex; align-items: center; gap: .5rem; color: var(--amber); font-size: .75rem; }
.status i { width: .5rem; height: .5rem; background: currentColor; border-radius: 50%; }
.status.online { color: var(--cyan); }
.online i { animation: heartbeat 3s ease-out infinite; }
@keyframes heartbeat { 0%, 45% { box-shadow: 0 0 0 0 var(--line-cyan); } 85%, 100% { box-shadow: 0 0 0 .32rem transparent; } }
.metadata { display: grid; grid-template-columns: auto 1fr; gap: .15rem 1rem; align-items: baseline; }
.metadata dt, .metrics span, .heartbeat, .idle, .description, .empty p { color: var(--muted); }
.metadata dt, .metrics { font-size: .73rem; }
.metadata dd { min-width: 0; }
.metrics { display: grid; grid-template-columns: 1fr 1fr; gap: .55rem 1rem; padding: .75rem; background: var(--bg-deep); border-radius: .25rem; }
.meter { display: grid; grid-template-columns: 1fr auto; align-items: center; }
.track { grid-column: 1 / -1; height: .2rem; background: var(--surface-3); }
.track i { display: block; height: 100%; background: var(--cyan); }
.meter:nth-child(2) .track i { background: var(--violet); }
.heartbeat { font-size: .75rem; }
.cap { background: var(--surface-3); color: var(--text); }
.console .tools button { font: .78rem var(--font-mono); padding: .4rem .55rem; background: var(--bg); }
.tools button span { color: var(--cyan); }
.console .ask { align-self: flex-start; margin-top: auto; color: var(--mutsumi-bright); border-color: var(--mutsumi-border); background: var(--mutsumi-surface); }
.empty, .workbench { padding: clamp(1rem, 2vw, 1.5rem); }
.empty { display: grid; justify-items: start; gap: .7rem; }
.console pre, .console textarea { font: .82rem/1.65 var(--font-mono); background: var(--bg-deep); }
.console pre { padding: .85rem; max-width: 100%; max-height: 30rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; border-radius: .25rem; }
.empty pre { color: var(--cyan); }
.workbench { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); gap: 1.5rem; }
.workbench fieldset { display: grid; gap: .85rem; min-width: 0; padding: 0; margin: 0; border: 0; }
.selectors { display: grid; grid-template-columns: 1fr 1fr; gap: .7rem; }
.selectors label, .args { display: grid; min-width: 0; gap: .35rem; font-size: .8rem; color: var(--muted); }
.console select, .console textarea { width: 100%; min-width: 0; border: 1px solid var(--line-strong); border-radius: .25rem; padding: .55rem; color: var(--text); background: var(--bg-deep); }
.console textarea { resize: vertical; }
.description, .console summary { font-size: .82rem; }
.console summary { cursor: pointer; color: var(--cyan); }
.console details[open] summary { margin-bottom: .5rem; }
.console .run { justify-self: start; min-width: 6rem; font: 600 .9rem var(--font-mono); color: var(--bg-deep); background: var(--cyan); border-color: var(--cyan); }
.console .run:hover:enabled { background: var(--cyan-hover); color: var(--bg-deep); }
.result { min-width: 0; padding: 1rem; background: var(--bg-deep); border-radius: .3rem; }
.result > *, .result .receipt, .result .idle { margin-bottom: .65rem; }
.result pre { padding: 0; color: var(--text); }
.receipt { color: var(--cyan); }
.receipt span { color: var(--muted); }
.console .error, .warning { padding: .75rem; border-radius: .25rem; }
.console .error { background: var(--red-soft); color: var(--red); margin-bottom: .65rem; }
.warning { background: var(--amber-soft); color: var(--amber); }
.warning p { margin-block: .35rem .65rem; white-space: pre-wrap; }
.console .warning button { border-color: var(--amber); color: var(--amber); background: var(--bg-deep); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (max-width: 52rem) { .workbench { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 35rem) {
  .mast-row h1 span { display: block; margin-top: .4rem; }
  .search { width: 100%; }
  .selectors { grid-template-columns: minmax(0, 1fr); }
  .counters { gap: .45rem .8rem; }
}
@media (prefers-reduced-motion: reduce) { .online i { animation: none; } }
</style>
