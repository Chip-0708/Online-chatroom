// 服务端功能注册表。新功能在本目录新建模块，并把工厂函数加入 FEATURES；不需要修改 chat.js。
//
// 工厂函数 create(ctx) 返回一个功能对象，所有字段可选：
//
//   name                               功能名，用于日志
//   requests: { [type]: handler }      处理请求 type；handler(session, payload) 的返回值作为回执的 result，
//                                      抛出 ChatError 则回执失败。默认要求已登录；
//   publicRequests: string[]           列出的 type 不要求登录（例如 Agent 节点的请求）
//   onLogin(session)                   用户登录后
//   onDisconnect(session)              连接断开时（含未登录连接）
//   onPublicMessage(session, message)  公共聊天室出现新消息后
//
// ctx 提供：
//   online        Map<userId, session>，session.user / session.send(event) / session.isOpen()
//   broadcast(event)、sendTo(userId, event)
//   models        模型目录与调用（server/ai-models.js）
//   agentNodes    Agent 节点注册表（server/agent-nodes.js）
//   relay         覆盖网络中继（shared/overlay/relay.js）；测试或未传入时为 null
//   ChatError     抛出带错误码的业务错误
import { voiceFeature } from './voice.js'

export const FEATURES = [
  voiceFeature,
]
