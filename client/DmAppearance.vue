<script setup>
import { reactive, ref } from 'vue'
import { APPEARANCE_DEFAULTS, APPEARANCE_THEMES, COMPANION_TONES } from '../shared/dm-appearance.js'
import AppearanceImage from './AppearanceImage.vue'
import { AVATAR_PRESETS } from '../shared/avatar-presets.js'
import { assistantAvatar } from './assistant-avatar.js'

const props = defineProps({
  peerId: { type: String, required: true },
  settings: { type: Object, default: () => APPEARANCE_DEFAULTS },
})
const dialog = ref(null)
const draft = ref(null)
const saving = ref(false)
const loading = reactive({ avatar: false, background: false })
const error = ref('')
let original

function open() {
  original = { ...props.settings }
  draft.value = { ...original }
  error.value = ''
  dialog.value.showModal()
}

async function save() {
  if (saving.value || loading.avatar || loading.background) return
  const patch = Object.fromEntries(Object.entries(draft.value).filter(([key, value]) => original[key] !== value))
  if (!Object.keys(patch).length) {
    dialog.value.close()
    return
  }
  saving.value = true
  error.value = ''
  try {
    const response = await window.chat.setAppearance({ peerId: props.peerId, patch })
    if (response.ok) dialog.value?.close()
    else error.value = response.message
  } catch {
    error.value = '无法保存设置，请重试。'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <button type="button" class="ai-secondary-button" @click="open">私聊外观</button>
  <dialog ref="dialog" class="ai-dialog dm-appearance-dialog" aria-labelledby="dm-settings-title">
    <form v-if="draft" class="ai-settings" @submit.prevent="save">
      <header class="ai-settings-header">
        <h2 id="dm-settings-title">私聊外观</h2>
        <button type="button" class="ai-text-button" :disabled="saving" @click="dialog.close()">关闭</button>
      </header>
      <div class="ai-settings-body">
        <p class="ai-settings-note">双方共享这些设置。保存后，对方会在私聊里收到一条文字提示。</p>
        <label class="dm-setting-option">聊天底色
          <select v-model="draft.theme">
            <option v-for="option in APPEARANCE_THEMES" :key="option.value" :value="option.value">{{ option.name }}</option>
          </select>
        </label>
        <label class="dm-setting-option">助手语气
          <select v-model="draft.tone">
            <option v-for="option in COMPANION_TONES" :key="option.value" :value="option.value">{{ option.name }}</option>
          </select>
        </label>
        <label class="dm-setting-option">预设头像
          <select :value="draft.avatarPreset ?? ''" @change="draft.avatarPreset = $event.target.value || null; draft.avatar = null">
            <option value="">跟随模型</option>
            <option v-for="option in AVATAR_PRESETS" :key="option.id" :value="option.id">{{ option.name }}</option>
          </select>
        </label>
        <img v-if="draft.avatarPreset && !draft.avatar" class="dm-avatar-preview" :src="assistantAvatar(null, draft)" alt="预设头像预览">
        <AppearanceImage v-model="draft.avatar" label="助手头像" kind="avatar" @busy="loading.avatar = $event" />
        <AppearanceImage v-model="draft.background" label="聊天背景图片" kind="background" @busy="loading.background = $event" />
      </div>
      <footer class="ai-settings-footer">
        <p v-if="error" class="error-text" role="alert">{{ error }}</p>
        <button type="submit" class="primary-button" :disabled="saving || loading.avatar || loading.background">保存设置</button>
      </footer>
    </form>
  </dialog>
</template>
