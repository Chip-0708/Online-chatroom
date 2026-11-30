# TCP 桌面聊天室

基于 Node.js TCP Socket 的多人聊天室，客户端使用 Electron 和 Vue 3。支持账号注册登录、公共群聊、一对一私聊、在线列表和异常断线清理。

## 在 Windows 上运行

准备 Node.js 24，在项目目录运行以下命令。首次启动客户端时可能需要联网下载 Electron 运行时。

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run server
```

保留服务端窗口。另开三个 PowerShell 窗口，在每个窗口的项目目录运行下面的命令。

```powershell
npm.cmd run client
```

默认地址为 `127.0.0.1:7000`。要更换端口，在服务端和各客户端终端设置同一个 `$env:CHAT_PORT`。服务端使用 `data/accounts.sqlite` 保存账号。聊天消息只保留在当前登录会话的界面中。

## 三客户端验收

1. 在三个窗口分别注册并登录 `Alice`、`Bob`、`Carol`。账号支持 3–20 位字母、数字或下划线，密码为 8–128 个字符。
2. Alice 在公共聊天室发送消息，三个窗口各显示一条。Alice 点击在线用户 Bob 并发送私聊，Bob 左栏出现 Alice 的私聊，Carol 收不到这条消息。
3. 在 Bob 的客户端终端按 `Ctrl+C`，或者结束对应的 Electron 进程。Alice 和 Carol 的在线列表移除 Bob，仍能在公共聊天室收发消息。Alice 此时向 Bob 私聊会收到离线提示，草稿会保留。
4. 退出所有客户端并重启服务端，已有账号可以直接登录。

运行自动化测试。

```powershell
npm.cmd test
```

测试包括 TCP 拆包与粘包、跨字节块的 UTF-8 字符、坏帧隔离、重复登录、私聊隔离、断线清理和账号持久化。TCP 集成测试使用临时端口。

## 代码入口

| 位置 | 职责 |
|---|---|
| `client/App.vue` | 登录、会话列表、在线用户和聊天界面 |
| `client/main.js` 和 `client/tcp.js` | Electron 进程通信和客户端 TCP 连接 |
| `shared/frames.js` | 共享编解码和每条连接独立的拆帧状态 |
| `server/index.js` 和 `server/chat.js` | TCP 连接管理、账号会话、消息投递和在线状态 |

每帧由 4 字节大端长度和最多 64 KiB 的 UTF-8 JSON 正文组成。请求使用 `{ type, requestId, payload }`，支持 `register`、`login` 和 `send`。注册和登录的 payload 为 `{ name, password }`，发送为 `{ to, text }`，其中 `to: null` 发送至公共聊天室，私聊则使用对方的账号 ID。响应使用相同的 `requestId`，在线列表和新消息由服务端主动推送。

编解码模块可以独立抽成协议库。服务端为每条消息生成 `messageId` 和 `conversationId`，以后接入 Agent 时可以围绕同一会话 ID 加入授权历史读取和异步回发。

界面的会话列表与消息布局参考 [The Lounge](https://thelounge.chat/)。
