import ResearchCard from './research/ResearchCard.vue';
import InspectionCard from './agent-os/InspectionCard.vue';
import NodeOperationCard from './agent-os/NodeOperationCard.vue';
/**
 * 客户端功能注册表：聊天作为统一主入口，其余可视化/运维视图收敛到单一「管理面板」。
 */
import { adminFeature } from "./admin/index.js";
import { voiceFeature } from "./voice/index.js";

export const FEATURES = [
  adminFeature,
  { id: 'research-progress', messageAction: ResearchCard },
  { id: 'agent-os-operations', messageAction: NodeOperationCard },
  { id: 'agent-os-inspection', messageAction: InspectionCard },
  voiceFeature,
];
