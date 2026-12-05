<script setup>
import { PROFILE_FIELDS } from '../shared/ai.js'

defineProps({
  profile: { type: Object, required: true },
  providers: { type: Array, required: true },
  heading: { type: String, required: true },
  removable: Boolean,
})
defineEmits(['remove'])
</script>

<template>
  <fieldset class="ai-profile">
    <legend class="eyebrow">{{ heading }}</legend>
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
    </div>
  </fieldset>
</template>
