<script setup>
import { computed } from 'vue'

const props = defineProps({
  node: { type: Object, required: true },
  providers: { type: Array, required: true },
})
const status = { pending: '等待中', running: '生成中', done: '已完成', error: '失败', cancelled: '已停止' }
const model = computed(() => props.providers.find((item) => item.id === props.node.profile.provider))
</script>

<template>
  <article class="ai-node" :class="['node-' + node.stage, 'node-' + node.status]">
    <header class="ai-node-header">
      <span class="ai-node-avatar" aria-hidden="true">{{ node.profile.name[0] }}</span>
      <div class="ai-node-identity">
        <strong>{{ node.profile.name }}</strong>
        <span>{{ node.stage === 'plan' ? '主持分工' : node.stage === 'summary' ? '主持汇总' : node.profile.role }}</span>
      </div>
      <span class="ai-badge tag" :data-status="node.status">{{ status[node.status] }}</span>
    </header>
    <p class="ai-node-model" :title="model?.model">{{ model?.name ?? node.profile.provider }}</p>
    <p v-if="node.assignment" class="ai-assignment">{{ node.assignment }}</p>
    <p v-if="node.text" class="ai-node-text">{{ node.text }}</p>
  </article>
</template>
