# TCP 桌面聊天室

基于自研 Rustack 协议栈的多人聊天室，客户端使用 Electron 和 Vue 3。支持账号注册登录、公共群聊、一对一私聊、在线列表和异常断线清理。

## 传输层

聊天室使用内嵌的自研 Rustack 协议栈（源码在 `rustack/`）承载客户端与服务端连接；内核 TCP 版本的代码保存在远程仓库的单独分支。应用层协议仍是 `shared/frames.js` 的 4 字节长度前缀 JSON 帧，请求回执、在线状态、断线清理和 AI 异步事件的行为不变。

## AI 功能

- **多 AI 协作室**。登录后从左栏进入。每轮由主持人简短分工，2–5 位成员独立并行发言，再阅读同伴观点并行补充，最后由主持人给出结论。发言树显示各阶段的进度。可以随时停止当前轮次。
- **连续话题**。下一条提问默认使用同一话题最近 4 个已完成轮次的问题、成员短评和结论。点「另起话题」可从空白上下文开始。上下文限于当前登录的协作室。
- **成员设置**。每个角色可单独选择模型、填写昵称、角色、性格与语气、基本信息与专长。多个角色可使用同一个模型，并按各自理解独立发言。配置保存在当前账号的本机客户端。首轮和交叉评审分别限制在 100 和 72 字符内，主持结论最多 190 字符。
- **私聊小火人**。在一对一私聊发送 `@小火人 给这个话题接个梗`，双方都能在对话里看到小火人以独立昵称和头像发出的消息。
- **公共群聊助手**。在公共聊天室发送 `@群聊助手 总结刚才的待办`，在线成员可以看到同一个回复。两个会话的输入框都提供快捷 @ 按钮和助手模型选择。发送时可在 @ 名称后加空格或标点，再写指令。
- 助手只在收到指定的 @ 后回复。公共群聊助手的气泡约 18 秒后自动消失，也可以手动关闭。小火人的回复留在当前登录的私聊消息流中。每次最多取当前会话的 12 条近期真人消息。选用云端模型时，服务端会在触发后把这段上下文和本次指令发给所选模型。

协作轮次仅对发起人可见，跟随登录会话。私聊助手的上下文和回复限定在同一对在线会话内。没有模型密钥时仍可选「本地演示」，使用规则生成结果来展示完整流程。

### 公共群聊的 `@agent`

1. 在公共聊天室发送 `@agent 总结已确认事项，把待办按负责人、期限和交付物列出来`。
2. 发起人选择本次读取范围并点「授权并执行」。范围限于发起人登录后、发出 @ 前的公共群聊消息，最多最近 24 条。可选「仅处理当前指令」。取消或授权过期时，服务端直接结束任务。
3. DeepSeek 请求调用 `read_room_history` 和 `publish_room_reply`。两项工具由聊天室服务端执行，完整结果以普通消息回发给在线群成员。点开「工具调用记录」可查看 DeepSeek 返回的调用 ID、响应 ID、实际执行状态、耗时和读写数量。

DeepSeek 密钥优先读服务端环境变量 `DS-KEY`，也支持 `DEEPSEEK_API_KEY`。授权后才调用 DeepSeek，私聊消息、登录前的消息和发出 @ 后的消息均在授权范围之外。旧的 `@群聊助手` 继续提供短气泡。

### 私聊互动与外观

- 双人私聊可以点「接个梗」「暖心一句」或「双人接龙」填入输入框，再发送 `@小火人` 指令。助手参考当前私聊，短时间内也可接续上次回复。
- 「私聊外观」可以上传助手头像、设置底色或背景图片，也能给这段私聊选择助手语气。设置由双方共享，保存在服务端。对方在线时看到一条聊天内文字提示，离线时重新进入这段私聊可以看到最近的修改。
- 私聊助手与协作室成员可用审核通过的预设头像，也可以上传自己的图。私聊设置双方同步，协作室角色设置保存在本机客户端。

### 普通权限的 Windows 本机验收

无需创建虚拟网卡即可在本机测试桌面界面、应用层协议和真实 DeepSeek 工具调用。先执行 `npm.cmd ci` 和 `npm.cmd run build`，然后运行 `npm.cmd run local:test`。服务只绑定 `127.0.0.1`，默认使用 `data/agent-local.sqlite`。重复运行可打开多个客户端。Rustack/Wintun 链路验收使用下文的管理员启动方式。

### 配置模型

从项目根目录复制配置模板，然后在新建的 `.env` 中填写所需的服务端密钥。也可以直接使用系统环境变量。修改配置后重启服务端，客户端重新登录后会刷新模型列表。

```powershell
Copy-Item .env.example .env
```

| 模型 | 服务端变量 | 默认模型 |
| --- | --- | --- |
| DeepSeek | `DS-KEY`（或 `DEEPSEEK_API_KEY`）、`DEEPSEEK_MODEL` | `deepseek-flash` |
| 智谱 GLM | `GLM_API_KEY`（或 `ZHIPU_API_KEY`）、`GLM_MODEL` | `glm-4.7` |
| 豆包 | `ARK_API_KEY`（或 `DOUBAO_API_KEY`）、`DOUBAO_MODEL` | `doubao-seed-2-0-lite-260428` |

豆包可在 `DOUBAO_MODEL` 中填写已开通的模型 ID 或火山方舟推理接入点 ID。 [DeepSeek 接口](https://api-docs.deepseek.com/api/create-chat-completion/) · [智谱 GLM 接口](https://docs.bigmodel.cn/cn/guide/models/text/glm-4.7) · [火山方舟接口](https://docs.volcengine.com/docs/ark/chat-api?lang=zh)

## 在 Windows 上运行

准备 Node.js 24 和 Rust 工具链。Rustack 需要创建虚拟网卡，服务端和客户端都要在管理员终端运行（Linux 用 root）。首次启动客户端时可能需要联网下载 Electron 运行时。

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run build:gateway
npm.cmd run server
```

保留服务端窗口（虚拟网络 `10.0.0.2:7000`）。另开管理员 PowerShell 窗口，在项目目录启动客户端：

```powershell
npm.cmd run client
```

同一台机器开多个客户端时，客户端会自动选择空闲的虚拟 IP 和对应占位地址；也可以显式设置 `$env:RUSTACK_IP`（例如 `10.0.0.1`、`10.0.0.3`）。要更换端口，在服务端和所有客户端终端设置同一个 `$env:CHAT_PORT`。服务端使用 `data/accounts.sqlite` 保存账号。聊天消息只保留在当前登录会话的界面中。

## 使用 Rustack

聊天室内置了自研用户态 TCP/IP 协议栈（源码在 `rustack/`），客户端与服务端的所有连接都由它承载。网关需要创建虚拟网卡（Windows 的 Wintun / Linux 的 TUN），因此要以管理员（Windows）或 root（Linux）运行。

先构建内嵌网关（首次或修改 Rustack 后执行）：

```powershell
npm run build:gateway
```

在管理员终端启动服务端，它会在虚拟网络 `10.0.0.2:7000` 上监听：

```powershell
npm run server
```

另开管理员终端启动客户端；同一台机器多开时，客户端会自动选择空闲的虚拟 IP 和对应占位地址，也可以显式设置 `RUSTACK_IP`（例如 `10.0.0.1`、`10.0.0.3`）。Linux 上以 root 执行同样的命令。

```powershell
$env:RUSTACK_IP = "10.0.0.1"
npm run client
```

客户端目标默认是 `RUSTACK_SERVER_IP:CHAT_PORT`（`10.0.0.2:7000`）；网关路径默认是 `rustack/target/debug/rustack-chat-gateway(.exe)`，可用 `RUSTACK_GATEWAY` 覆盖。

## 三客户端验收

1. 在三个窗口分别注册并登录 `Alice`、`Bob`、`Carol`。账号支持 3–20 位字母、数字或下划线，密码为 8–128 个字符。
2. Alice 在公共聊天室发送消息，三个窗口各显示一条。Alice 点击在线用户 Bob 并发送私聊，Bob 左栏出现 Alice 的私聊，Carol 收不到这条消息。
3. 在 Bob 的客户端终端按 `Ctrl+C`，或者结束对应的 Electron 进程。Alice 和 Carol 的在线列表移除 Bob，仍能在公共聊天室收发消息。Alice 此时向 Bob 私聊会收到离线提示，草稿会保留。
4. 退出所有客户端并重启服务端，已有账号可以直接登录。

运行自动化测试。

```powershell
npm.cmd test
```

测试覆盖 TCP 拆包与粘包、跨字节块的 UTF-8 字符、坏帧隔离、账号和真人聊天流程，并验证 AI 并行分支、部分失败、继续追问、取消请求、@ 触发与私聊隔离。聊天链路走 Rustack，需要管理员/root（创建虚拟网卡），普通权限下自动跳过；纯逻辑测试不需要权限。AI 测试使用可控的模拟模型。

## 代码入口

| 位置 | 职责 |
|---|---|
| `client/App.vue` | 登录、会话列表、在线用户和聊天界面 |
| `client/main.js` 和 `client/tcp.js` | Electron 进程通信和客户端连接 |
| `shared/net.js` 和 `shared/net/rustack/` | 传输层入口：内核 TCP 或 Rustack 子进程网关 |
| `shared/frames.js` | 共享编解码和每条连接独立的拆帧状态 |
| `server/index.js` 和 `server/chat.js` | 连接管理、账号会话、消息投递和在线状态 |
| `rustack/` | 内嵌的自研 TCP/IP 协议栈与聊天网关 |
| `server/ai-team.js` | 角色分工、并行执行、汇总和取消 |
| `server/ai-assistants.js` | @ 触发、上下文隔离及短时回复 |
| `server/ai-models.js` | DeepSeek、GLM、豆包和本地演示适配 |
| `server/group-agent.js` | 群聊授权、读取快照、发布结果和工具审计 |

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
| `ai:assistant` 服务端事件 | 原会话成员接收助手生成状态，公共群聊助手通过此事件回复 |
| `message` 中的 `companion` | 小火人在私聊发言，携带所用模型和触发消息 ID |
| `agent:approval` 服务端事件 | 仅发起连接收到一次性授权范围及结果 |
| `agent:authorize` 请求 | 发起人提交 `{ id, approve, limit }` 以授权指定条数或取消 |
| `agent:task` 服务端事件 | 公共聊天室接收任务状态和经过记录的工具执行结果 |

协作节点携带 `parentId` 和 `dependsOn`。主持分工后，首轮与交叉评审各自通过 `Promise.all` 并行执行。每条交叉评审关联该成员的首轮节点，并读取其他成员在首轮的有效发言。成员身份以轮内索引区分，同一模型的成员也有独立发言和评审。主持人依据成功的发言和评审汇总。`previousRunId` 接续最新的成功轮次，传 `null` 开始另一个话题。

界面的会话列表与消息布局参考 [The Lounge](https://thelounge.chat/)。
