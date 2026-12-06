// 服务端功能注册表。新功能在本目录新建模块，并把工厂函数加入 FEATURES；不需要修改 chat.js。
import { voiceFeature } from "./voice.js"
import { agentOsFeature } from "./agent-os.js"
import { inspectionFeature } from "./inspection.js"
import { researchFeature } from "./research.js"

export const FEATURES = [
  voiceFeature,
  agentOsFeature,
  inspectionFeature,
  researchFeature,
]
