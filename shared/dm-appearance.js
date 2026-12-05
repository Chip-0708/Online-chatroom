export const APPEARANCE_DEFAULTS = Object.freeze({ theme: 'default', background: null, avatar: null, avatarPreset: null, tone: 'playful' })
export const APPEARANCE_IMAGE_LIMIT = 24_000
export const APPEARANCE_IMAGE_EDGE = { avatar: 192, background: 640 }
export const APPEARANCE_THEMES = [
  { value: 'default', name: '原色' }, { value: 'mist', name: '雾蓝' },
  { value: 'peach', name: '暖杏' }, { value: 'forest', name: '浅绿' },
]
export const COMPANION_TONES = [
  { value: 'playful', name: '轻松俏皮', guidance: '语气轻松，可接梗，但玩笑落在事情上，不嘲讽任何一方。' },
  { value: 'gentle', name: '温柔体贴', guidance: '先回应真实情绪，保持温柔和分寸。气氛低落时别硬开玩笑。' },
  { value: 'curious', name: '好奇活泼', guidance: '抓住一个对话细节，问一个两人都好接的短问题。' },
]
export const COMPANION_ACTIONS = [
  { label: '接个梗', request: '接个梗', guidance: '顺着刚才的具体细节接一句友善的梗。' },
  { label: '暖心一句', request: '暖心一句', guidance: '用一句贴着刚才的事表达理解或鼓励，少用套话。' },
  { label: '双人接龙', request: '来一轮双人接龙', guidance: '顺着正在聊的话题出一道小游戏，给两个人一句规则和一个起头。' },
]
