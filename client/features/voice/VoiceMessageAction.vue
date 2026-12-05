<script setup>
import { computed } from 'vue'
import { speakingMessageId, toggleSpeakMessage, ttsSupported } from './tts.js'

const props = defineProps({
  message: { type: Object, required: true },
})

const isBotMessage = computed(() => Boolean(props.message?.sender?.bot))
const isSpeaking = computed(() => speakingMessageId.value === props.message?.messageId)

function onToggleSpeak() {
  if (!ttsSupported) return
  toggleSpeakMessage(props.message.messageId, props.message.text)
}
</script>

<template>
  <div v-if="isBotMessage" class="voice-msg-actions">
    <button
      type="button"
      class="voice-speak-btn"
      :class="{ 'voice-speaking': isSpeaking }"
      :disabled="!ttsSupported"
      :aria-pressed="isSpeaking"
      :title="ttsSupported ? (isSpeaking ? '停止朗读' : '朗读这条回复') : '当前浏览器不支持语音朗读'"
      @click="onToggleSpeak"
    >
      <span class="voice-speak-icon" aria-hidden="true">{{ isSpeaking ? '■' : '♪' }}</span>
      <span>{{ isSpeaking ? '停止朗读' : '朗读' }}</span>
    </button>
  </div>
</template>

<style scoped>
.voice-msg-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.voice-speak-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--line, #dce3ee);
  border-radius: 5px;
  padding: 2px 8px;
  background: transparent;
  color: var(--muted, #566477);
  font-size: 12px;
  line-height: 1.5;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.voice-speak-btn:hover:not(:disabled) {
  background: var(--selection, #e3ecfb);
  color: var(--text, #222d3c);
  border-color: var(--blue, #315eb0);
}

.voice-speak-btn.voice-speaking {
  background: #e5efe6;
  color: #2f6a3f;
  border-color: #9dc2a5;
}

.voice-speak-icon {
  font-size: 11px;
  line-height: 1;
}
</style>
