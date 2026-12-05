<script setup>
import { computed } from 'vue'

const props = defineProps({
  node: { type: Object, required: true },
  providers: { type: Array, required: true },
})
const statuses = { pending: '等待中', running: '生成中', error: '失败', cancelled: '已停止', skipped: '跳过' }
const model = computed(() => props.providers.find((item) => item.id === props.node.profile.provider))
</script>

<template>
  <article class="ai-node" :class="['node-' + node.stage, 'node-' + node.status]">
    <span class="ai-node-avatar" aria-hidden="true">
      <img v-if="node.avatar" class="avatar-image" :src="node.avatar" alt="">
      <template v-else>{{ node.profile.name[0] }}</template>
    </span>
    <div class="ai-speech">
      <header class="ai-node-header">
        <div class="ai-node-identity" :title="model?.model ?? node.profile.provider">
          <strong>{{ node.profile.name }}</strong>
          <span>{{ node.profile.role }}</span>
        </div>
        <span v-if="statuses[node.status]" class="ai-badge" :data-status="node.status">{{ statuses[node.status] }}</span>
      </header>
      <p v-if="node.text" class="ai-node-text">{{ node.text }}</p>
    </div>
  </article>
</template>

<style scoped>
.ai-node {
  display: flex;
  gap: 8px;
  padding: 7px 8px;
  border: 0;
  border-bottom: 1px solid var(--ai-edge);
  border-radius: 0;
  background: transparent;
}
.ai-node-header { gap: 4px; min-height: 20px; }
.ai-node-avatar { width: 26px; height: 26px; }
.ai-speech { flex: 1; min-width: 0; }
.ai-node-identity { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; }
.ai-node-text { margin-top: 2px; }
.node-summary { background: white; border: 1px solid var(--ai-edge); border-radius: 8px; }
.node-error .ai-node-text { color: #923b43; }
</style>
