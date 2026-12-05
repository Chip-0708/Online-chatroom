// 浏览器朗读（Web Speech API speechSynthesis）共享状态管理。
// 负责：单条消息朗读/停止、私聊若叶睦“自动朗读”开关持久化、切换/登出时干净停止。

import { ref } from 'vue'

const AUTO_READ_STORAGE_KEY = 'oc:voice:autoReadMutsumi'

export const ttsSupported = typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined'
export const speakingMessageId = ref(null)

function loadAutoReadPref() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(AUTO_READ_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export const autoReadMutsumi = ref(loadAutoReadPref())

export function setAutoReadMutsumi(enabled) {
  const next = Boolean(enabled)
  autoReadMutsumi.value = next
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUTO_READ_STORAGE_KEY, next ? '1' : '0')
    }
  } catch {
    // 隐私模式或禁用存储时忽略持久化失败
  }
  if (!next) stopSpeaking()
}

function pickChineseVoice() {
  if (!ttsSupported) return null
  try {
    const voices = window.speechSynthesis.getVoices?.() ?? []
    return (
      voices.find((v) => /^zh(-CN|_CN)?/i.test(v.lang)) ||
      voices.find((v) => /^zh/i.test(v.lang)) ||
      null
    )
  } catch {
    return null
  }
}

export function stopSpeaking() {
  if (ttsSupported) {
    try {
      window.speechSynthesis.cancel()
    } catch {
      // 忽略部分浏览器在未播放时 cancel 抛错
    }
  }
  speakingMessageId.value = null
}

export function speakMessage(messageId, text) {
  if (!ttsSupported) return false
  const cleanText = typeof text === 'string' ? text.trim() : ''
  if (!cleanText) return false

  stopSpeaking()
  try {
    const utterance = new SpeechSynthesisUtterance(cleanText)
    utterance.lang = 'zh-CN'
    utterance.rate = 1.0
    const voice = pickChineseVoice()
    if (voice) utterance.voice = voice

    speakingMessageId.value = messageId
    utterance.onend = () => {
      if (speakingMessageId.value === messageId) speakingMessageId.value = null
    }
    utterance.onerror = () => {
      if (speakingMessageId.value === messageId) speakingMessageId.value = null
    }
    window.speechSynthesis.speak(utterance)
    return true
  } catch {
    speakingMessageId.value = null
    return false
  }
}

export function toggleSpeakMessage(messageId, text) {
  if (speakingMessageId.value === messageId) {
    stopSpeaking()
    return false
  }
  return speakMessage(messageId, text)
}

// 供自动朗读去重，避免多组件实例或重复事件反复触发。
const autoReadSeen = new Set()

export function shouldAutoReadOnce(messageId) {
  if (!messageId || autoReadSeen.has(messageId)) return false
  autoReadSeen.add(messageId)
  if (autoReadSeen.size > 200) {
    const oldest = autoReadSeen.values().next().value
    autoReadSeen.delete(oldest)
  }
  return true
}
