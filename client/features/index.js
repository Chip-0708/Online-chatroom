/**
 * 客户端功能注册表。新功能在此追加一项，不需要修改 App.vue。
 */
import { overlayFeature } from "./overlay/index.js";
import { agentOsFeature } from "./agent-os/index.js";
import { researchFeature } from "./research/index.js";
import { voiceFeature } from "./voice/index.js";

export const FEATURES = [
  overlayFeature,
  agentOsFeature,
  researchFeature,
  voiceFeature,
];
