<script setup>
import { PROFILE_FIELDS } from '../shared/ai.js'
import { AVATAR_PRESETS } from '../shared/avatar-presets.js'
import AppearanceImage from './AppearanceImage.vue'

defineProps({
  profile: { type: Object, required: true },
  providers: { type: Array, required: true },
  heading: { type: String, required: true },
  removable: Boolean,
})
defineEmits(['remove', 'avatar-busy'])
</script>

<template>
  <fieldset class="ai-profile">
    <legend>{{ heading }}</legend>
    <button v-if="removable" type="button" class="ai-text-button profile-remove" @click="$emit('remove')">
      移除
    </button>
    <div class="ai-profile-fields">
      <label v-for="field in PROFILE_FIELDS" :key="field.key">
        {{ field.label }}
        <input v-model="profile[field.key]" :required="field.required" :maxlength="field.limit">
      </label>
      <label class="ai-model-field">
        模型
        <select v-model="profile.provider" required>
          <option v-for="provider in providers" :key="provider.id" :value="provider.id" :disabled="!provider.available">
            {{ provider.name }} · {{ provider.available ? provider.model : '未配置' }}
          </option>
        </select>
      </label>
      <label class="ai-model-field">
        预设头像
        <select :value="profile.avatarPreset ?? ''" @change="profile.avatarPreset = $event.target.value || null; profile.avatar = null">
          <option value="">跟随模型</option>
          <option v-for="option in AVATAR_PRESETS" :key="option.id" :value="option.id">{{ option.name }}</option>
        </select>
      </label>
    </div>
    <AppearanceImage v-model="profile.avatar" label="角色头像" kind="avatar" @busy="$emit('avatar-busy', $event)" />
  </fieldset>
</template>
