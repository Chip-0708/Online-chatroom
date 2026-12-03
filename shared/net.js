// 聊天室的网络入口：连接由内嵌的 Rustack 协议栈承载。
//
// 对外仍暴露与 node:net 同名的 createConnection / createServer，应用层不感知
// 下面的 stdio 网关与复用帧。

export { createRustackConnection as createConnection } from './net/rustack/client.js'
export { createRustackServer as createServer } from './net/rustack/server.js'
