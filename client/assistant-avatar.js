import deepseek from './assets/avatars/deepseek-silver.png'
import glm from './assets/avatars/glm-violet.png'
import doubao from './assets/avatars/doubao-peach.png'
import deepseekNavy from './assets/avatars/deepseek-navy.png'

const files = new Map([['deepseek', deepseek], ['glm', glm], ['doubao', doubao], ['deepseek-navy', deepseekNavy]])

export function assistantAvatar(provider, { avatar, avatarPreset } = {}) {
  return avatar || files.get(avatarPreset) || files.get(provider) || null
}
