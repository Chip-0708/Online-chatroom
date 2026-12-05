import VoiceComposerAction from './VoiceComposerAction.vue'
import VoiceMessageAction from './VoiceMessageAction.vue'

export const voiceFeature = {
  id: 'voice',
  label: '语音',
  composerAction: VoiceComposerAction,
  messageAction: VoiceMessageAction,
}
