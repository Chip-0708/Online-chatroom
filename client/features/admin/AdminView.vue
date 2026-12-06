<script setup>
import { ref } from "vue"
import OverlayView from "../overlay/OverlayView.vue"
import AgentOsView from "../agent-os/AgentOsView.vue"
import ResearchView from "../research/ResearchView.vue"

defineProps({ active: { type: Boolean, default: true } })

const tab = ref("overlay")
const tabs = [
  { id: "overlay", label: "网络拓扑", meta: "Rustack / SSE" },
  { id: "agent-os", label: "节点与工具", meta: "Agent OS / MCP" },
  { id: "research", label: "深度研究记录", meta: "Multi-Agent Swarm" },
]
</script>

<template>
  <section class="admin-panel" aria-label="管理员面板">
    <header class="admin-tabs" role="tablist" aria-label="管理面板切换">
      <div class="admin-title">
        <span class="eyebrow">ADMIN // CONSOLE</span>
        <span class="admin-hint">普通成员仅需使用聊天室；此处供查看覆盖网络、分布式节点与深度研究记录</span>
      </div>
      <div class="tab-strip">
        <button
          v-for="item in tabs"
          :key="item.id"
          type="button"
          role="tab"
          class="admin-tab"
          :aria-selected="tab === item.id"
          @click="tab = item.id"
        >
          <span>{{ item.label }}</span>
          <span class="tab-meta">{{ item.meta }}</span>
        </button>
      </div>
    </header>
    <div class="admin-body">
      <OverlayView v-if="active && tab === 'overlay'" />
      <AgentOsView v-if="tab === 'agent-os'" />
      <ResearchView v-if="tab === 'research'" />
    </div>
  </section>
</template>

<style scoped>
.admin-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg);
}
.admin-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem 1.25rem;
  padding: 0.7rem 1.15rem;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.admin-title {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}
.eyebrow {
  font-family: var(--font-mono);
  font-size: 0.72rem;
  letter-spacing: 0.08em;
  color: var(--muted);
}
.admin-hint {
  font-size: 0.8rem;
  color: var(--muted);
}
.tab-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.admin-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  height: 2rem;
  padding: 0 0.75rem;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--text);
  font-size: 0.8125rem;
  cursor: pointer;
}
.admin-tab[aria-selected="true"] {
  background: var(--text);
  color: var(--bg);
  border-color: var(--text);
}
.tab-meta {
  font-family: var(--font-mono);
  font-size: 0.68rem;
  opacity: 0.72;
}
.admin-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
</style>
