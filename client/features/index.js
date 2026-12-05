/**
 * 客户端功能注册表。新功能在此追加一项，不需要修改 App.vue。
 *
 * 字段（全部可选，除 id 外）：
 *   id              唯一标识
 *   label / icon    在左栏“工具”区块显示入口（提供 view 时生效）
 *   view            主区域全屏组件（用户点击左栏入口时展示）
 *   composerAction  输入区右侧的按钮组件
 *   messageAction   每条消息下方的按钮组件（收到 prop :message）
 *
 * 所有组件可通过 inject("app") 访问：
 *   send(type, payload)       向服务端发应用层请求，返回 Promise
 *   on(type, fn)              订阅服务端推送事件，返回取消函数
 *   user / online / messages  当前登录用户、在线列表、当前会话消息（ref）
 *   activeTarget / overlay    当前会话（{ kind, id, name }）、覆盖网络状态
 *   draft / setDraft(text)    输入框内容（ref）
 */
import { overlayFeature } from "./overlay/index.js";
import { voiceFeature } from "./voice/index.js";

export const FEATURES = [
  overlayFeature,
  voiceFeature,
];
