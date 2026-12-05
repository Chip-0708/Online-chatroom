<script setup>
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import { MUTSUMI } from '../../../shared/ai.js'
import {
  autoReadMutsumi,
  setAutoReadMutsumi,
  shouldAutoReadOnce,
  speakMessage,
  stopSpeaking,
  ttsSupported,
} from './tts.js'

const CHUNK_BYTES = 24 * 1024 // 保守低于 32 KiB 服务端上限，编码 base64 后帧长约 32 KiB < 64 KiB
const MIN_HOLD_MS = 250

const props = defineProps({
  conversation: { type: Object, required: true },
})

const app = inject('app')

const isMutsumiChat = computed(() => props.conversation?.peer?.id === MUTSUMI.id)

const serverStatus = ref({ checked: false, configured: false, provider: null, maxChunkBytes: 32 * 1024 })
const mode = ref('idle') // 'idle' | 'recording' | 'uploading' | 'recognizing'
const statusHint = ref('')
const errorText = ref('')
const pressing = ref(false)

let pressStartedAt = 0
let activeRecorder = null
let activeStream = null
let activeRecognition = null
let activeBackend = null // 'server' | 'browser' | null
let recordedBlobs = []
let recordedMime = 'audio/webm'
let recognitionTranscript = ''
let hintTimer = null
let unsubscribeEvent = null

function getSpeechRecognitionCtor() {
  if (typeof window === 'undefined') return null
  return window.SpeechRecognition || window.webkitSpeechRecognition || null
}

const mediaRecorderSupported = computed(() => (
  typeof window !== 'undefined' &&
  typeof window.MediaRecorder !== 'undefined' &&
  typeof navigator !== 'undefined' &&
  Boolean(navigator.mediaDevices?.getUserMedia)
))

const browserSpeechSupported = computed(() => Boolean(getSpeechRecognitionCtor()))

const effectiveBackend = computed(() => {
  if (serverStatus.value.configured && mediaRecorderSupported.value) return 'server'
  if (browserSpeechSupported.value) return 'browser'
  return 'none'
})

const unavailableReason = computed(() => {
  if (effectiveBackend.value !== 'none') return ''
  if (serverStatus.value.configured && !mediaRecorderSupported.value) {
    return '当前浏览器不支持录音（MediaRecorder / getUserMedia）'
  }
  if (!serverStatus.value.checked) {
    return '正在检测语音识别能力…'
  }
  return '服务端未配置语音识别，且当前浏览器不支持 SpeechRecognition'
})

const buttonLabel = computed(() => {
  if (mode.value === 'recording') return '松开结束'
  if (mode.value === 'uploading' || mode.value === 'recognizing') return '识别中…'
  if (effectiveBackend.value === 'none') return '语音不可用'
  return '按住说话'
})

const buttonTitle = computed(() => {
  if (effectiveBackend.value === 'none') return unavailableReason.value
  if (effectiveBackend.value === 'server') {
    return `按住说话（服务端识别${serverStatus.value.provider ? ` · ${serverStatus.value.provider}` : ''}），松开后文字填入输入框`
  }
  return '按住说话（浏览器语音识别），松开后文字填入输入框'
})

function setTemporaryHint(text, isError = false) {
  clearTimeout(hintTimer)
  if (isError) {
    errorText.value = text
    statusHint.value = ''
  } else {
    statusHint.value = text
    errorText.value = ''
  }
  if (text) {
    hintTimer = setTimeout(() => {
      statusHint.value = ''
      errorText.value = ''
    }, 4500)
  }
}

async function queryServerVoiceStatus() {
  if (!app?.chat || !app.user?.value) return
  try {
    const response = await app.chat.request('voice:status', {})
    if (response?.ok && response.result) {
      serverStatus.value = {
        checked: true,
        configured: Boolean(response.result.configured),
        provider: response.result.provider ?? null,
        maxChunkBytes: response.result.maxChunkBytes ?? 32 * 1024,
      }
      return
    }
  } catch {
    // 查询失败时保持未配置状态，允许自动降级到浏览器 SpeechRecognition
  }
  serverStatus.value = { checked: true, configured: false, provider: null, maxChunkBytes: 32 * 1024 }
}

function uint8ToBase64(bytes) {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

function makeStreamId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '')
  }
  return `v_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return ''
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/ogg;codecs=opus',
    'audio/webm',
    'audio/mp4',
  ]
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime)) || ''
}

function releaseMediaStream() {
  if (activeStream) {
    for (const track of activeStream.getTracks()) track.stop()
    activeStream = null
  }
}

function putRecognizedTextIntoDraft(text) {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) {
    setTemporaryHint('未识别到语音内容，请再试一次。', true)
    return
  }
  app.setDraft(clean)
  setTemporaryHint('已填入输入框，请确认后发送。', false)
}

async function uploadAndTranscribe(blob, mimeType) {
  mode.value = 'uploading'
  const id = makeStreamId()
  try {
    const buffer = new Uint8Array(await blob.arrayBuffer())
    if (buffer.length === 0) {
      setTemporaryHint('录音内容为空，请按住稍长一点再说话。', true)
      return
    }
    const chunkSize = Math.min(CHUNK_BYTES, serverStatus.value.maxChunkBytes || CHUNK_BYTES)
    let seq = 0
    for (let offset = 0; offset < buffer.length; offset += chunkSize) {
      const slice = buffer.subarray(offset, Math.min(offset + chunkSize, buffer.length))
      const res = await app.chat.request('voice:chunk', {
        id,
        seq,
        data: uint8ToBase64(slice),
        mimeType,
      })
      if (!res?.ok) {
        await app.chat.request('voice:cancel', { id }).catch(() => {})
        setTemporaryHint(res?.message || '上传语音分块失败。', true)
        return
      }
      seq += 1
    }

    mode.value = 'recognizing'
    const endRes = await app.chat.request('voice:end', { id, mimeType, lang: 'zh-CN' })
    if (!endRes?.ok) {
      if (endRes?.code === 'not_configured') {
        serverStatus.value = { ...serverStatus.value, checked: true, configured: false, provider: null }
        setTemporaryHint(
          browserSpeechSupported.value
            ? '服务端未配置识别服务，已自动切换为浏览器识别，请再按一次。'
            : '服务端未配置识别服务，且浏览器不支持语音识别。',
          true,
        )
        return
      }
      setTemporaryHint(endRes?.message || '服务端语音识别失败。', true)
      return
    }
    putRecognizedTextIntoDraft(endRes.result?.text ?? '')
  } catch {
    await app.chat.request('voice:cancel', { id }).catch(() => {})
    setTemporaryHint('语音上传或识别出错，请重试。', true)
  } finally {
    mode.value = 'idle'
  }
}

async function startServerRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (!pressing.value) {
      for (const track of stream.getTracks()) track.stop()
      mode.value = 'idle'
      activeBackend = null
      return
    }
    activeStream = stream
    recordedBlobs = []
    const mime = pickRecorderMime()
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
    recordedMime = recorder.mimeType || mime || 'audio/webm'
    activeRecorder = recorder

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) recordedBlobs.push(event.data)
    }
    recorder.onstop = () => {
      const blobs = recordedBlobs
      recordedBlobs = []
      const mimeType = recordedMime
      activeRecorder = null
      releaseMediaStream()
      const duration = Date.now() - pressStartedAt
      if (duration < MIN_HOLD_MS) {
        mode.value = 'idle'
        setTemporaryHint('按住时间太短，请按住说话后再松开。', true)
        return
      }
      const blob = new Blob(blobs, { type: mimeType })
      void uploadAndTranscribe(blob, mimeType)
    }
    recorder.onerror = () => {
      activeRecorder = null
      releaseMediaStream()
      mode.value = 'idle'
      setTemporaryHint('录音失败，请检查麦克风权限。', true)
    }

    recorder.start(250)
  } catch {
    releaseMediaStream()
    activeRecorder = null
    activeBackend = null
    pressing.value = false
    mode.value = 'idle'
    setTemporaryHint('无法访问麦克风，请检查浏览器权限。', true)
  }
}

function startBrowserRecognition() {
  const Ctor = getSpeechRecognitionCtor()
  if (!Ctor) {
    mode.value = 'idle'
    pressing.value = false
    setTemporaryHint(unavailableReason.value, true)
    return
  }
  try {
    const recognition = new Ctor()
    recognition.lang = 'zh-CN'
    recognition.interimResults = true
    recognition.continuous = false
    recognitionTranscript = ''
    activeRecognition = recognition

    recognition.onresult = (event) => {
      let combined = ''
      for (let i = 0; i < event.results.length; i += 1) {
        combined += event.results[i][0]?.transcript ?? ''
      }
      recognitionTranscript = combined
    }
    recognition.onerror = (event) => {
      activeRecognition = null
      activeBackend = null
      pressing.value = false
      mode.value = 'idle'
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setTemporaryHint('麦克风或浏览器语音识别权限被拒绝。', true)
      } else if (event.error !== 'aborted' && event.error !== 'no-speech') {
        setTemporaryHint(`语音识别失败（${event.error}）。`, true)
      } else if (event.error === 'no-speech') {
        setTemporaryHint('未检测到语音输入。', true)
      }
    }
    recognition.onend = () => {
      const text = recognitionTranscript
      recognitionTranscript = ''
      activeRecognition = null
      activeBackend = null
      pressing.value = false
      const wasShort = Date.now() - pressStartedAt < MIN_HOLD_MS
      mode.value = 'idle'
      if (wasShort && !text.trim()) {
        setTemporaryHint('按住时间太短，请按住说话后再松开。', true)
        return
      }
      if (text.trim()) putRecognizedTextIntoDraft(text)
    }

    recognition.start()
  } catch {
    activeRecognition = null
    activeBackend = null
    pressing.value = false
    mode.value = 'idle'
    setTemporaryHint('无法启动浏览器语音识别。', true)
  }
}

function beginHold(event) {
  if (event?.type === 'mousedown' && event.button !== 0) return
  if (event?.cancelable) event.preventDefault()
  if (pressing.value || mode.value !== 'idle') return
  if (effectiveBackend.value === 'none') {
    setTemporaryHint(unavailableReason.value, true)
    return
  }

  stopSpeaking()
  errorText.value = ''
  statusHint.value = ''
  pressing.value = true
  pressStartedAt = Date.now()
  mode.value = 'recording'
  activeBackend = effectiveBackend.value

  if (activeBackend === 'server') {
    void startServerRecording()
  } else {
    startBrowserRecognition()
  }
}

function finishHold(cancelled = false) {
  if (!pressing.value) return
  pressing.value = false

  if (activeBackend === 'server') {
    const recorder = activeRecorder
    activeBackend = null
    if (recorder && recorder.state !== 'inactive') {
      if (cancelled) {
        recorder.onstop = () => {
          recordedBlobs = []
          activeRecorder = null
          releaseMediaStream()
          mode.value = 'idle'
        }
      }
      try {
        recorder.stop()
      } catch {
        activeRecorder = null
        releaseMediaStream()
        mode.value = 'idle'
      }
    } else {
      releaseMediaStream()
      mode.value = 'idle'
    }
    return
  }

  if (activeBackend === 'browser') {
    const recognition = activeRecognition
    if (recognition) {
      try {
        if (cancelled) {
          recognitionTranscript = ''
          recognition.abort()
        } else {
          mode.value = 'recognizing'
          recognition.stop()
        }
      } catch {
        activeRecognition = null
        activeBackend = null
        mode.value = 'idle'
      }
    } else {
      activeBackend = null
      mode.value = 'idle'
    }
  }
}

function onWindowRelease() {
  if (pressing.value) finishHold(false)
}

function onAutoReadChange(event) {
  setAutoReadMutsumi(event.target.checked)
}

function handleChatEvent(event) {
  if (event?.type === 'disconnected') {
    stopSpeaking()
    return
  }
  if (event?.type !== 'message') return
  const msg = event.message
  if (!msg || !msg.sender?.bot || msg.sender.id !== MUTSUMI.id) return
  if (!autoReadMutsumi.value || !ttsSupported) return
  if (!isMutsumiChat.value || app.selected?.value !== msg.conversationId) return
  if (!shouldAutoReadOnce(msg.messageId)) return
  speakMessage(msg.messageId, msg.text)
}

watch(() => app.selected?.value, () => {
  stopSpeaking()
})

watch(() => app.user?.value, (nextUser) => {
  if (nextUser) {
    void queryServerVoiceStatus()
  } else {
    stopSpeaking()
    finishHold(true)
  }
}, { immediate: true })

onMounted(() => {
  window.addEventListener('mouseup', onWindowRelease)
  window.addEventListener('touchend', onWindowRelease)
  window.addEventListener('touchcancel', onWindowRelease)
  unsubscribeEvent = app.chat?.onEvent?.(handleChatEvent) ?? null
})

onUnmounted(() => {
  window.removeEventListener('mouseup', onWindowRelease)
  window.removeEventListener('touchend', onWindowRelease)
  window.removeEventListener('touchcancel', onWindowRelease)
  unsubscribeEvent?.()
  clearTimeout(hintTimer)
  finishHold(true)
  stopSpeaking()
})
</script>

<template>
  <span class="voice-composer">
    <button
      type="button"
      class="voice-ptt-btn"
      :class="{ 'voice-recording': mode === 'recording', 'voice-busy': mode === 'uploading' || mode === 'recognizing' }"
      :disabled="effectiveBackend === 'none' || mode === 'uploading' || mode === 'recognizing'"
      :aria-pressed="mode === 'recording'"
      :title="buttonTitle"
      @mousedown="beginHold"
      @touchstart.prevent="beginHold"
      @touchend.prevent="finishHold(false)"
      @touchcancel.prevent="finishHold(true)"
      @contextmenu.prevent
    >
      <span class="voice-ptt-dot" aria-hidden="true"></span>
      <span>{{ buttonLabel }}</span>
    </button>

    <label
      v-if="isMutsumiChat"
      class="voice-autoread"
      :class="{ 'voice-autoread-disabled': !ttsSupported }"
      :title="ttsSupported ? '开启后自动朗读若叶睦的新回复' : '当前浏览器不支持语音朗读'"
    >
      <input
        type="checkbox"
        :checked="autoReadMutsumi"
        :disabled="!ttsSupported"
        @change="onAutoReadChange"
      />
      <span>自动朗读</span>
    </label>

    <span v-if="errorText" class="voice-status voice-error" role="alert">{{ errorText }}</span>
    <span v-else-if="statusHint" class="voice-status" role="status">{{ statusHint }}</span>
    <span v-else-if="effectiveBackend === 'none' && serverStatus.checked" class="voice-status voice-muted">
      {{ unavailableReason }}
    </span>
  </span>
</template>

<style scoped>
.voice-composer {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.voice-ptt-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--line, #cbd4e1);
  border-radius: 5px;
  padding: 4px 8px;
  background: transparent;
  color: var(--text, #222d3c);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.voice-ptt-btn:hover:not(:disabled) {
  background: var(--selection, #e3ecfb);
  border-color: var(--blue, #315eb0);
}

.voice-ptt-btn.voice-recording {
  background: #fdecec;
  border-color: #d64545;
  color: #a52b36;
}

.voice-ptt-btn.voice-busy {
  opacity: 0.75;
}

.voice-ptt-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.55;
}

.voice-ptt-btn.voice-recording .voice-ptt-dot {
  background: #d64545;
  opacity: 1;
}

.voice-autoread {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--muted, #566477);
  cursor: pointer;
  user-select: none;
}

.voice-autoread input {
  margin: 0;
  accent-color: var(--green, #287956);
}

.voice-autoread-disabled {
  opacity: 0.55;
  cursor: default;
}

.voice-status {
  font-size: 11px;
  color: var(--muted, #566477);
}

.voice-error {
  color: #a52b36;
}

.voice-muted {
  opacity: 0.85;
}
</style>
