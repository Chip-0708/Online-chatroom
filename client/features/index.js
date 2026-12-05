// 客户端功能注册表。新功能在本目录新建子目录，导出功能对象并加入 FEATURES；不需要修改 App.vue。
//
// 功能对象的字段（除 id、label 外均可选）：
//
//   id              唯一标识；有 view 时，选中该功能对应会话 ID `feature:<id>`
//   label、icon     左栏“工具”分组中的名称和图标（单个字符）
//   view            Vue 组件，占据右侧主区域
//   composerAction  Vue 组件，显示在输入框下方的按钮区；props: { conversation }
//   messageAction   Vue 组件，显示在每条消息正文下方；props: { message }
//
// 组件通过 inject('app') 取得应用接口：
//   chat            window.chat：request(type, payload)、onEvent(callback) → 取消函数、send、status …
//   user、users、selected、overlay、assistantProvider     Vue ref（只读使用）
//   sendText(text)  以当前会话发送一条消息（与点击“发送”相同）
//   setDraft(text)  替换当前会话的输入框内容
//   open(id)        切换到会话或功能视图（PUBLIC_CONVERSATION、`feature:<id>` 等）
import { overlayFeature } from './overlay/index.js'

export const FEATURES = [
  overlayFeature,
]
