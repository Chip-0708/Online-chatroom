<script setup>
import { ref } from 'vue'
import { prepareAppearanceImage } from './appearance-image.js'

const props = defineProps({
  modelValue: { type: String, default: null },
  label: { type: String, required: true },
  kind: { type: String, required: true },
})
const emit = defineEmits(['update:modelValue', 'busy'])
const busy = ref(false)
const error = ref('')

async function selectImage(event) {
  const input = event.currentTarget
  const [file] = input.files
  input.value = ''
  if (!file) return
  busy.value = true
  error.value = ''
  emit('busy', true)
  try {
    emit('update:modelValue', await prepareAppearanceImage(file, props.kind))
  } catch (failure) {
    error.value = failure.message
  } finally {
    busy.value = false
    emit('busy', false)
  }
}
</script>

<template>
  <div class="appearance-image">
    <img v-if="modelValue" :src="modelValue" alt="" :class="'preview-' + kind">
    <label>
      {{ label }}
      <input type="file" accept="image/png,image/jpeg,image/webp" :disabled="busy" @change="selectImage">
    </label>
    <button v-if="modelValue" type="button" class="ai-text-button" :disabled="busy"
      @click="$emit('update:modelValue', null)">移除图片</button>
    <span v-if="error" class="error-text" role="alert">{{ error }}</span>
  </div>
</template>
