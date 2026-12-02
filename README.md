# TCP 桌面聊天室

基于 Node.js TCP Socket 的多人聊天室，客户端使用 Electron 和 Vue 3。支持账号注册登录、公共群聊、一对一私聊、在线列表和异常断线清理。

## 当前进度与 TCP 交接

**本次已完成**。多 AI 协作室、角色与模型设置、私聊小火人、公共群聊助手，以及这些功能的应用层消息和测试。现阶段使用 Node.js `node:net` 建立连接，由操作系统的 TCP 协议栈传输。现有的长度前缀帧负责在字节流里划分 JSON 消息，供当前联调和演示使用。

**待 TCP 组员完成**。

| 待办 | 涉及位置与对接要求 |
| --- | --- |
| 实现课程要求的自研 TCP 协议 | TCP 组员负责协议设计、客户端与服务端实现以及独立验证。连接状态、序号与确认、重传等行为按课程要求和组内方案确定。 |
| 接入新的传输层 | 替换 `client/tcp.js` 和 `server/index.js` 中使用 `node:net` 的连接及收发适配。根据新协议决定是否复用 `shared/frames.js` 的长度前缀。若监听或探活方式改变，同步更新 `scripts/start-local.js`。 |
| 联调真人聊天与 AI 功能 | 复用 `server/chat.js` 的会话入口及 `server/ai-*.js` 的 AI 逻辑。新传输层需能交付完整的应用层消息、保留请求回执与异步事件，并在断线时触发会话清理。切换后重新验证群聊、私聊隔离、AI 回发和断线取消。 |

## AI 功能

- **多 AI 协作室**。登录后从左栏进入。每轮由主持人分工，2–5 位专家并行回答，最后主持人根据可用意见汇总。界面实时显示发言树和节点状态。可以停止当前轮次，也可以带上最近一次成功的结论继续追问。
- **成员设置**。每个角色可单独选择模型、填写昵称、角色、性格与语气、基本信息与专长。配置保存在当前账号的本机客户端。
- **私聊小火人**。在一对一私聊发送 `@小火人 给这个话题接个梗`，双方都能看到它结合近期对话生成的气泡。
- **公共群聊助手**。在公共聊天室发送 `@群聊助手 总结刚才的待办`，在线成员可以看到同一个回复。两个会话的输入框都提供快捷 @ 按钮和助手模型选择。发送时可在 @ 名称后加空格或标点，再写指令。
- 助手只在收到指定的 @ 后显示，回复气泡约 18 秒后自动消失，也可以手动关闭。每次最多取当前会话的 12 条近期真人消息。选用云端模型时，服务端会在触发后把这段上下文和本次指令发给所选模型。

协作轮次仅对发起人可见，跟随登录会话。私聊助手的上下文和回复限定在同一对在线会话内。没有模型密钥时仍可选「本地演示」，使用规则生成结果来展示完整流程。

### 配置模型

从项目根目录复制配置模板，然后在新建的 `.env` 中填写所需的服务端密钥。也可以直接使用系统环境变量。修改配置后重启服务端，客户端重新登录后会刷新模型列表。

```powershell
Copy-Item .env.example .env
```

| 模型 | 服务端变量 | 默认模型 |
| --- | --- | --- |
| DeepSeek | `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` | `deepseek-flash` |
| 智谱 GLM | `GLM_API_KEY`（或 `ZHIPU_API_KEY`）、`GLM_MODEL` | `glm-4.7` |
| 豆包 | `ARK_API_KEY`（或 `DOUBAO_API_KEY`）、`DOUBAO_MODEL` | `doubao-seed-2-0-lite-260428` |

豆包可在 `DOUBAO_MODEL` 中填写已开通的模型 ID 或火山方舟推理接入点 ID。 [DeepSeek 接口](https://api-docs.deepseek.com/api/create-chat-completion/) · [智谱 GLM 接口](https://docs.bigmodel.cn/cn/guide/models/text/glm-4.7) · [火山方舟接口](https://docs.volcengine.com/docs/ark/chat-api?lang=zh)

## 在 Windows 上运行

### 一键启动

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run local
```

`local` 会在本机启动后台服务并打开 Electron 客户端。已有兼容当前应用层消息的服务时会复用它，每次执行都可以打开一个独立客户端窗口。后台日志保存在 `data/server.stdout.log` 和 `data/server.stderr.log`。

### 分别启动服务端和客户端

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

测试覆盖 TCP 拆包与粘包、跨字节块的 UTF-8 字符、坏帧隔离、账号和真人聊天流程，并验证 AI 并行分支、部分失败、继续追问、取消请求、@ 触发与私聊隔离。集成测试使用临时端口，AI 测试使用可控的模拟模型。

## 代码入口

| 位置 | 职责 |
|---|---|
| `client/App.vue` | 登录、会话列表、在线用户和聊天界面 |
| `client/main.js` 和 `client/tcp.js` | Electron 进程通信和客户端 TCP 连接 |
| `shared/frames.js` | 共享编解码和每条连接独立的拆帧状态 |
| `server/index.js` 和 `server/chat.js` | TCP 连接管理、账号会话、消息投递和在线状态 |
| `server/ai-team.js` | 角色分工、并行执行、汇总和取消 |
| `server/ai-assistants.js` | @ 触发、上下文隔离及短时回复 |
| `server/ai-models.js` | DeepSeek、GLM、豆包和本地演示适配 |

当前运行版本的每帧由 4 字节大端长度和最多 64 KiB 的 UTF-8 JSON 正文组成。请求使用 `{ type, requestId, payload }`，支持 `register`、`login` 和 `send`。注册和登录的 payload 为 `{ name, password }`，发送为 `{ to, text }`，其中 `to: null` 发送至公共聊天室，私聊则使用对方的账号 ID。响应使用相同的 `requestId`，在线列表和新消息由服务端主动推送。

## AI 应用层消息

下表为当前聊天程序的应用层消息。新传输层接入时，使用 `requestId` 匹配请求和响应，使用 `runId` 匹配 AI 轮次。`ai:start` 的回执和 `ai:round` 推送分别处理，首个轮次事件可能先于回执到达。`ai:round` 只发给发起连接，`ai:assistant` 只发给原会话成员。

| 请求或事件 | 作用 |
| --- | --- |
| `ai:catalog` 请求 | 获取模型的名称、ID 和配置状态 |
| `ai:start` 请求 | 提交 `{ question, host, experts, previousRunId? }`，立即确认并返回轮次 ID |
| `ai:stop` 请求 | 取消本连接的指定轮次 |
| `ai:round` 服务端事件 | 发起人接收节点、异步状态、回复内容和整轮状态 |
| `send` 请求 | 人聊可用可选字段 `assistantProvider` 选择本次 @ 的模型 |
| `ai:assistant` 服务端事件 | 原会话成员接收助手气泡的生成状态与短时回复 |

协作节点携带 `parentId` 和 `dependsOn`。主持分工结束后，服务端通过 `Promise.all` 发起各专家请求。收到所有分支结果后，用成功的发言汇总；单个专家失败会保留其状态和其他专家的结果。模型工作异步推送，TCP 仍可在等待期间处理真人消息。

界面的会话列表与消息布局参考 [The Lounge](https://thelounge.chat/)。
