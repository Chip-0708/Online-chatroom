<script setup>
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'

const props = defineProps({ message: Object, operation: Object })
const app = inject('app')
const receipt = ref(null)
const busy = ref(false)
const errorText = ref('')
let expiredTimer
let unsubscribe
const operation = computed(() => receipt.value ?? props.operation ?? props.message?.nodeOperation)
const labels = {
  pending: '待确认',
  running: '执行中',
  completed: '已完成',
  expired: '已过期',
  failed: '执行失败',
  unknown: '结果未确认',
}

watch(operation, (current) => {
  clearTimeout(expiredTimer)
  if (current?.status !== 'pending') return
  expiredTimer = setTimeout(() => {
    if (!busy.value && operation.value?.status === 'pending') receipt.value = { ...current, status: 'expired' }
  }, Math.max(0, current.expiresAt - Date.now()))
}, { immediate: true })

onMounted(() => {
  if (!props.operation) return
  unsubscribe = app.chat.onEvent((event) => {
    if (event.type === 'agentos:operation' && event.operation.id === props.operation.id) receipt.value = event.operation
  })
})
onUnmounted(() => {
  unsubscribe?.()
  clearTimeout(expiredTimer)
})

async function confirm() {
  if (busy.value || operation.value?.status !== 'pending') return
  const { id } = operation.value
  busy.value = true
  errorText.value = ''
  try {
    const reply = await app.chat.request('agentos:confirm', { id })
    if (reply.ok) {
      if (operation.value?.status === 'pending') receipt.value = reply.result
    } else if (reply.code === 'CONFIRMATION_NOT_FOUND') receipt.value = { ...operation.value, status: 'expired' }
    else errorText.value = reply.message ?? '未收到确认结果。'
  } catch {
    errorText.value = '未收到确认结果。'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section v-if="operation" class="node-operation" aria-label="节点操作">
    <header>
      <code>{{ operation.node }} / {{ operation.tool }}</code>
      <span role="status">{{ labels[operation.status] }}</span>
    </header>
    <p>{{ operation.summary }}</p>
    <time v-if="operation.status === 'pending'" :datetime="new Date(operation.expiresAt).toISOString()">
      有效至 {{ new Date(operation.expiresAt).toLocaleTimeString('zh-CN', { hour12: false }) }}
    </time>
    <button v-if="operation.status === 'pending'" type="button" class="primary-button" :disabled="busy" @click="confirm">
      {{ busy ? '提交中…' : '确认执行' }}
    </button>
    <p v-if="operation.error || errorText" role="alert">{{ operation.error || errorText }}</p>
    <details v-if="operation.result !== undefined">
      <summary>执行结果</summary>
      <pre>{{ JSON.stringify(operation.result, null, 2) }}</pre>
    </details>
  </section>
</template>

<style scoped>
.node-operation {
  display: grid;
  gap: .55rem;
  max-width: 42rem;
  min-width: 0;
  padding: .75rem 1rem;
  background: var(--surface);
  border: 1px solid var(--line);
}
.node-operation header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: .35rem 1rem;
}
.node-operation code {
  overflow-wrap: anywhere;
}
.node-operation button {
  justify-self: start;
}
.node-operation details {
  min-width: 0;
}
.node-operation pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
