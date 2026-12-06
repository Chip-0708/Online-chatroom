<script setup>
import { computed } from 'vue'
import { speakingMessageId, toggleSpeakMessage, ttsSupported } from './tts.js'

const props = defineProps({
  message: { type: Object, required: true },
})

const isBotMessage = computed(() => Boolean(props.message?.sender?.bot && props.message.text))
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
  padding: 2px 8px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
}

.voice-speak-icon {
  font-size: 11px;
  line-height: 1;
}
</style>
