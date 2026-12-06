<script setup>
import { computed } from 'vue'

const props = defineProps({ message: { type: Object, required: true } })
const inspection = computed(() => props.message.inspection)
const settled = computed(() => inspection.value.steps.filter((step) => step.durationMs !== undefined).length)
const labels = {
  pending: '等待分派', running: '执行中', completed: '已完成',
  unavailable: '无可用节点', failed: '失败', partial: '部分完成',
}
</script>

<template>
  <section v-if="inspection" class="inspection" aria-label="跨节点巡检">
    <header>
      <h3>跨节点巡检</h3>
      <span role="status">{{ labels[inspection.status] }} · {{ settled }}/{{ inspection.steps.length }}</span>
    </header>
    <progress :value="settled" :max="inspection.steps.length" aria-label="巡检回执进度" />
    <ol>
      <li v-for="step in inspection.steps" :key="step.label">
        <div class="step">
          <strong>{{ step.label }}</strong>
          <code v-if="step.node">{{ step.node }}</code>
          <span>{{ labels[step.status] }}</span>
          <code v-if="step.durationMs !== undefined">{{ step.durationMs }} ms</code>
          <span v-if="step.cached">缓存</span>
        </div>
        <p v-if="step.summary">{{ step.summary }}</p>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.inspection {
  display: grid;
  gap: .8rem;
  padding: .85rem 1rem;
  max-width: 42rem;
  min-width: 0;
  background: var(--surface);
  border: 1px solid var(--line);
}
.inspection header, .step {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: .3rem .7rem;
}
.inspection header {
  justify-content: space-between;
}
.inspection h3, .inspection p, .inspection ol {
  margin: 0;
}
.inspection h3 {
  font: 600 1.1rem var(--font-book);
}
.inspection progress {
  display: block;
  width: 100%;
  height: .25rem;
  appearance: none;
  border: 0;
  background: var(--surface-2);
}
.inspection progress::-webkit-progress-bar {
  background: var(--surface-2);
}
.inspection progress::-webkit-progress-value {
  background: var(--accent);
}
.inspection progress::-moz-progress-bar {
  background: var(--accent);
}
.inspection ol {
  display: grid;
  gap: .68rem;
  padding: 0;
  list-style: none;
}
.inspection p {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.step code, .step span, .inspection header span {
  color: var(--muted);
  font-size: .82rem;
}
</style>
