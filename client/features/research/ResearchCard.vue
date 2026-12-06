<script setup>
import { computed, inject, ref } from 'vue'

const props = defineProps({ message: { type: Object, required: true } })
const app = inject('app')
const research = computed(() => props.message.research)
const labels = {
  planning: '规划中', researching: '研究中', verifying: '核查中',
  synthesizing: '撰写中', done: '已完成', cancelled: '已取消', error: '出错',
}
const active = computed(() => ['planning', 'researching', 'verifying', 'synthesizing'].includes(research.value?.status))
const cancelling = ref(false)
const error = ref('')

async function cancel() {
  if (cancelling.value || !active.value || !research.value.runId) return
  cancelling.value = true
  error.value = ''
  try {
    const reply = await app.chat.request('research:cancel', { runId: research.value.runId })
    if (!reply.ok) error.value = reply.message
  } catch {
    error.value = '取消请求失败。'
  } finally {
    cancelling.value = false
  }
}
</script>

<template>
  <section v-if="research" class="research-card" aria-label="深度研究进度">
    <strong>{{ research.topic }}</strong>
    <span role="status">{{ labels[research.status] }}<template v-if="research.total"> · {{ research.settled }}/{{ research.total }} 个分支</template></span>
    <progress v-if="active && research.total" :value="research.settled" :max="research.total" aria-label="研究分支进度" />
    <button v-if="active && research.runId" class="link-button" type="button" :disabled="cancelling" @click="cancel">取消研究</button>
    <span v-if="error" role="alert" class="error-text">{{ error }}</span>
  </section>
</template>

<style scoped>
.research-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .25rem .8rem;
  margin-block: .35rem;
  color: var(--muted);
  font-size: .8125rem;
}
.research-card strong { color: var(--text); overflow-wrap: anywhere; }
.research-card progress { width: min(8rem, 100%); height: .4rem; accent-color: var(--accent); }
.research-card button { padding: .15rem .4rem; }
</style>
