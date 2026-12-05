<script setup>
defineProps({ task: { type: Object, required: true } })

const labels = {
  read_room_history: '读取已授权的群聊记录',
  publish_room_reply: '发布任务结果',
}
</script>

<template>
  <div class="group-agent-trace">
    <p v-if="task.status === 'running'" class="notice-text" role="status">
      Agent 处理中<span v-if="task.authorizedCount != null"> · 已授权 {{ task.authorizedCount }} 条群聊消息</span>
    </p>
    <p v-if="task.text" class="error-text" role="status">{{ task.text }}</p>
    <details v-if="task.traces.length">
      <summary>工具调用记录 · {{ task.traces.length }} 次</summary>
      <ol>
        <li v-for="trace in task.traces" :key="trace.callId">
          <strong>{{ labels[trace.name] }}</strong>
          <span>{{ trace.status === 'succeeded' ? '成功' : '失败' }} · {{ trace.durationMs }} ms</span>
          <span v-if="trace.messageCount != null">读取 {{ trace.messageCount }} 条消息</span>
          <span v-if="trace.recipientCount != null">发送到 {{ trace.recipientCount }} 个在线连接</span>
          <span v-if="trace.error" class="error-text">{{ trace.error }}</span>
          <code :title="'DeepSeek 调用 ID · ' + trace.callId">{{ trace.name }} · {{ trace.callId }}</code>
          <small>DeepSeek 响应 · {{ trace.providerResponseId }}</small>
        </li>
      </ol>
    </details>
  </div>
</template>
