export const AI_CONVERSATION = 'room:ai'
export const MIN_EXPERTS = 2
export const MAX_EXPERTS = 5
export const ASSISTANT_BUBBLE_MS = 18_000

export const SOCIAL_ASSISTANTS = {
  private: { name: '小火人', mention: '@小火人', icon: '🔥' },
  public: { name: '群聊助手', mention: '@群聊助手', icon: '✦' },
}

// 常驻 AI 人设。id 带 ai: 前缀，不会与账号 UUID 冲突；客户端从这里得到人设列表，
// 服务端的 presence 列表只包含真人，在线人数和断线测试的语义不变。
export const AI_CHARACTER_PREFIX = 'ai:'

export const MUTSUMI = {
  id: 'ai:mutsumi',
  name: '若叶睦',
  mention: '@若叶睦',
  bot: true,
  icon: '睦',
  tagline: '……嗯。Ave Mujica 的吉他手。',
}

export const GROUP_HELPER = {
  id: 'ai:group-helper',
  name: '群聊助手',
  mention: '@群聊助手',
  bot: true,
  icon: '✦',
  tagline: '群聊总结、梳理共识与整理待办。',
}

export const SPARK = {
  id: 'ai:spark',
  name: '小火人',
  mention: '@小火人',
  bot: true,
  icon: '🔥',
  tagline: '活泼的私聊搭子，擅长接梗和抛话题。',
}

export const AI_CHARACTERS = [MUTSUMI, GROUP_HELPER, SPARK]

export function isAiCharacterId(id) {
  return typeof id === 'string' && id.startsWith(AI_CHARACTER_PREFIX)
}

export function findAiCharacter(id) {
  return AI_CHARACTERS.find((character) => character.id === id) ?? null
}

export const PROFILE_FIELDS = [
  { key: 'name', label: '昵称', limit: 24, required: true },
  { key: 'role', label: '角色', limit: 48, required: true },
  { key: 'personality', label: '性格与语气', limit: 120 },
  { key: 'bio', label: '基本信息与专长', limit: 240 },
]

export function makeTeam(providers = ['demo']) {
  const options = providers.length ? providers : ['demo']
  return {
    host: { name: '小策', role: '主持人', personality: '沉着、有条理', bio: '擅长拆解问题、协调专家和汇总决策。', provider: options[0] },
    experts: [
      { name: '架构师', role: '方案设计', personality: '务实、偏好可落地的方案', bio: '擅长系统设计和实施步骤。', provider: options[0] },
      { name: '审阅员', role: '风险审阅', personality: '严谨、敢于提出反例', bio: '擅长找出边界条件和验证方法。', provider: options[1 % options.length] },
      { name: '执行官', role: '任务分工', personality: '简洁、注重交付', bio: '擅长列出负责人、依赖和验收标准。', provider: options[2 % options.length] },
    ],
  }
}
