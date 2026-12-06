# Rustack 覆盖网络聊天室

多人聊天室，客户端是网页，适配手机、平板和电脑。所有聊天连接都由自研的用户态 TCP/IP 协议栈 Rustack（`rustack/`，Rust）承载：浏览器和 Agent 节点把 Rustack 编译成 WebAssembly 运行，IPv4 包经 WebSocket 链路由中继转发。功能包括账号注册登录、公共群聊、一对一私聊、在线列表、异常断线清理、多 AI 协作、AI 角色若叶睦，以及接入各台机器能力的 Agent 节点。

## 架构

```text
浏览器（手机/平板/电脑）  Vue → 帧协议 → Rustack.wasm ─WebSocket─┐
Agent 节点（任意机器）      工具 → 帧协议 → Rustack.wasm ─WebSocket─┤
                                                               Relay ── Rustack.wasm → 帧协议 → 聊天服务
                                                                         服务端节点 10.0.0.2:7000
```

| 组成 | 定义 |
| --- | --- |
| 节点 | `Node = Rustack(TcpCore) + Link`。每个浏览器标签页、每个 Agent 节点和服务端各是一个节点，拥有一个 `10.0.0.0/24` 地址 |
| 链路 | `Link : send(ip_packet) / recv() → ip_packet`。WebSocket 链路的一条二进制消息是一个完整 IPv4 包；原生平台另有 TUN/Wintun 链路（`rustack-chat-gateway`） |
| 中继 | 三层转发，不解析 TCP、不保存连接状态 |
| 地址 | 节点连接中继时获得租约；服务端固定为 `10.0.0.2`，其余从 `10.0.0.3` 起轮转分配 |

中继对从链路 ℓ 收到的包 p 执行（`rustack/src/network/forward.rs`）：

```text
accept(p, ℓ) ⇔ valid(p) ∧ p.src = lease(ℓ) ∧ p.ttl > 1
forward(p)   = route[p.dst]，转发前 ttl ← ttl − 1
HC′ = ~(~HC + ~m + m′)                         首部校验和增量更新（RFC 1624 式 3）
```

`valid(p)` 检查版本、首部长度、总长度和首部校验和。`p.src = lease(ℓ)` 为入站源地址校验，节点只能使用分配给它的地址发包，与 WireGuard 的 cryptokey routing（AllowedIPs）和 RFC 2827 入口过滤同理。TCP 只在两端的 Rustack 中建立和终结，中继看不到连接状态。

TCP 核心（`TcpCore`）是不依赖线程和设备的状态机。同一份 Rust 源码有两种构建：原生构建通过虚拟网卡收发 IP 包；`wasm32-unknown-unknown` 构建（`rustack/src/wasm.rs`，无导入、约 92 KB）由宿主推进时钟、搬运 IP 包，浏览器、服务端和 Agent 节点共用。设计参考 Tailscale 网页客户端（tsconnect）：用户态协议栈编译为 WebAssembly，IP 包经 WebSocket 中继（DERP）转发。

### 面向覆盖网络的 TCP 参数

完整的设计说明、消融实验和实验记录见 [docs/network-optimization.md](docs/network-optimization.md)。

覆盖网络的链路有三个确定的性质：一条 WebSocket 消息承载一个完整 IPv4 包，不需要分片；链路下层是内核 TCP，包按序到达、不丢失；地址由中继统一分配，租约撤销即节点离开。Rustack 按这三点设置 TCP 的参数和行为，每一项都采用对应 RFC 的标准机制，原生 TUN 链路保持原有参数。

| 机制 | 规则 | 依据 | 覆盖网络中的取值 |
| --- | --- | --- | --- |
| MSS | `send_mss = min(MTU_local − 40, MSS_peer)`，`MSS_peer` 取自 SYN 的 MSS 选项，缺省 536 | RFC 9293 §3.7.1 | MTU = 65535，MSS = 65495；聊天帧（≤ 64 KiB）基本为单段 |
| 确认 | 按序数据第 1 段延迟 `ACK_DELAY`，有数据发出时捎带确认号；第 2 段、乱序段、重复段立即确认 | RFC 1122 §4.2.3.2 | `ACK_DELAY` = 40 ms；请求的确认由应答捎带 |
| 重传超时 | `RTTVAR ← ¾·RTTVAR + ¼·\|SRTT − R′\|`，`SRTT ← ⅞·SRTT + ⅛·R′`，`RTO = clamp(SRTT + max(G, 4·RTTVAR), 1 s, 60 s)`，超时后 `RTO ← 2·RTO`；发生过重传的段不取样本（Karn） | RFC 6298 | G = 100 ms（宿主驱动周期） |
| 放弃 | 未确认数据 R2 内没有确认进展即关闭连接 | RFC 9293 §3.8.3 | R2 = 20 s |
| 目的不可达 | 中继对无路由的包、以及租约撤销时最近发往该租约的每条流，以网关 `10.0.0.1` 为源回送 ICMP type 3 code 1（引用原始 IPv4 首部 + 8 字节）；节点只接受网关发出的 ICMP，收到后立即关闭被引用的连接 | RFC 792，RFC 1812 §4.3.2.8（限速） | 每对（源，目的）每秒至多 1 个 |

ICMP 主机不可达在 RFC 1122 §4.2.3.9 中默认按软错误处理。覆盖网络里租约撤销意味着该地址不会回到这条连接，因此 Rustack 把它作为硬错误处理。入站源地址校验保证节点无法冒用网关地址发送 ICMP。

**断线检测**。正常退出（退出登录、关闭页面）时客户端发送 FIN，服务端立即清理在线状态。异常断线分两种情况：

```text
链路关闭（进程退出、页面崩溃、连接被重置）  T_detect = 中继发现链路关闭 + 单程时延          ICMP
静默断网（链路未关闭，包不再到达）         T_detect ≤ max(10 + 3 × 3, R2) = 20 s         keepalive / R2
```

中继每 15 秒检查一次 WebSocket，上次 ping 之后没有收到 pong 的链路被关闭，静默断网随之转为链路关闭（15–30 秒）。`/api/overlay` 中的 `icmp` 与 `dropped.unreachable` 记录这两类事件。

**基准测试**。`npm run bench` 在进程内链路上注入固定 RTT，三个节点登录后，Alice 发 20 条短消息和 1 条 6 KB 长消息（三人都收到），再测两种异常断线。下表的“优化前”是固定 MSS 1024、逐段立即确认、固定 1 s RTO 的版本，在同一台机器上测得；逐项加入优化的消融结果见设计文档第 7 节。

| 指标 | RTT | 优化前 | 优化后 |
| --- | --- | --- | --- |
| 每条短消息的包数（链路上） | 2 ms / 600 ms / 1200 ms | 10 / 10 / 18 | 7 / 8 / 8 |
| 纯 ACK 占比 | 600 ms | 50% | 38% |
| 20 条短消息的重复数据段 | 1200 ms | 60 | 0 |
| 6 KB 长消息的包数 | 600 ms / 1200 ms | 56 / 110 | 8 / 8 |
| 链路关闭的检测时间 | 2 ms / 600 ms / 1200 ms | 18.8 s / 18.8 s / 19.8 s | 0.0 s / 0.3 s / 0.6 s |
| 静默断网的检测时间 | 2 ms / 600 ms / 1200 ms | 18.8 s / 18.8 s / 19.8 s | 20.0 s / 20.0 s / 20.1 s |

RTT 超过 1 s 时，固定 RTO 会在确认到达之前触发 go-back-N 重传，每个未确认段都重发一次；自适应 RTO 以实测 RTT 为准，不再出现这类重传。请求时延由 RTT 决定，优化前后相同。

应用层协议是 `shared/frames.js` 的 4 字节长度前缀 JSON 帧，浏览器与 Node 共用同一份实现。

## AI 功能

- **多 AI 协作室**。登录后从左栏进入。每轮由主持人分工，2–5 位专家并行回答，最后主持人根据可用意见汇总。界面实时显示发言树和节点状态。可以停止当前轮次，也可以带上最近一次成功的结论继续追问。
- **成员设置**。每个角色可单独选择模型、填写昵称、角色、性格与语气、基本信息与专长。配置保存在当前浏览器。
- **私聊小火人**。在一对一私聊发送 `@小火人 给这个话题接个梗`，双方都能看到它结合近期对话生成的气泡。
- **公共群聊助手**。在公共聊天室发送 `@群聊助手 总结刚才的待办`，在线成员可看到同一个回复。需要公开资料时可发 `@群聊助手 在 GitHub 找三个开源 IM 项目`，在工具记录核对查询和来源。
- 群成员可以点击 Agent 消息旁的「回复」继续询问。同一会话内的引用随消息保存。私聊列表按最近消息排序，未读状态跨登录保留，可按需加载更早的消息。多人同时请求同一个群聊 Agent 时，待处理请求按提交顺序运行。Agent 通过 `read_chat_history` 读取授权范围内的记录和引用内容。

在公共聊天室发送 `/研究 <课题>`。进度和完成摘要更新在同一条聊天消息。发起者可在卡片内取消任务，在「管理面板 → 深度研究记录」查看各研究员的查询、来源、分析和报告。分支调度使用 LangGraph，入口见 `server/features/research.js`。

### AI 角色：若叶睦

若叶睦是常驻聊天室的 AI 成员，以 function calling 的方式完成任务，每次工具调用都会留下记录。

- **入口**。左栏「AI 角色」中点击若叶睦即可私聊，她会回复每一条消息，并在需要回顾时调用 `read_chat_history`。在公共聊天室发送 `@若叶睦 总结一下刚才的待办`，所有在线成员都能看到她的回复。回复是正式消息，不会自动消失。
- **授权**。公共聊天室头部的按钮控制「是否允许若叶睦读取我的发言」，按钮上显示已授权人数，悬停可查看已授权成员名单。`read_chat_history` 只返回已授权成员和触发者本人的发言，其余发言被隐藏，只记录条数；同时只返回触发者登录之后的消息。私聊中，用户与睦的对话视为已授权。
- **工具**。`read_chat_history`（读取授权聊天记录）、`create_todo` 和 `list_todos`（会话待办）、`list_nodes` 和 `call_node_tool`（调用请求者名下的 Agent 节点，见下文）、`post_message`（回复到当前会话）。Oh My Pi 通过 RPC 触发服务端工具。模型请求未声明的工具或工具参数无效时，服务端记录失败并返还错误。模型没有调用 `post_message` 时，由服务端代发最终文本，记录中标为「服务端代发」。
- **调用记录**。睦的每条回复下方有「工具调用记录」，可展开查看每一步的工具名、参数、结果、耗时、模型和触发人。服务端终端同步打印每次调用，并追加写入 `data/agent-tool-calls.jsonl`。
- **模型**。与助手共用输入框旁的模型选择。工具调用需要真实云端模型（DeepSeek、GLM、豆包或下文的 OpenAI 兼容服务）。选「本地演示」时，由规则决定调用哪个工具，工具本身仍然真实执行，可用于离线演示完整流程。

### Agent 节点

在群聊或私聊发送 `/巡检`，系统会并行读取本人节点的系统状态、GPU 队列和待办。任务卡仅发给发起者，逐项显示实际节点、回执耗时和结果。没有可用节点或单项失败时，其余检查照常执行。

在聊天中发起需要二次确认的节点操作后，发起者可在操作卡片中确认并查看回执。管理面板使用同一确认入口。课程验收步骤见 [`docs/demo-script.md`](docs/demo-script.md)。

Agent 节点把一台机器的能力接入聊天室。节点从服务端下载 Rustack（`/rustack.wasm`），加入覆盖网络，经 Rustack TCP 连接 `10.0.0.2:7000`，以所有者账号接入并声明工具。工具描述与 MCP（Model Context Protocol）一致：`{ name, description, inputSchema }`。

```text
节点能力 = 接入时声明的工具清单（inputSchema 为 JSON Schema）
调用条件 = 调用者 = 节点所有者
调用路径 = 若叶睦 call_node_tool → 服务端 node:call → Rustack TCP → 节点执行 → node:result
```

默认工具均为只读：`system_status`（主机名、系统、负载、内存、GPU）、`list_directory` 和 `read_text_file`（限制在共享目录内，符号链接越界同样拒绝，单次最多 8 KB）。节点不进入在线列表；所有者的左栏「我的节点」显示节点名和覆盖网络地址，点击后在若叶睦私聊中填入询问。节点断开后自动重连。

```bash
AGENT_PASSWORD=<所有者密码> node agent/node.js \
  --server http://<服务端地址>:8080 --user <所有者账号> --name <节点名> --share <共享目录>
```

节点所在机器只需要 Node.js 22 以上和本仓库的 `agent/`、`shared/` 目录，不需要 Rust 工具链和管理员权限。

Bash 任务节点由 `agent/bash/node.js` 启动。Linux 节点需要 Bubblewrap，`AGENT_BASH_TASKS` 指向由部署者维护的脚本目录。`tasks.json` 的键对应同目录下的 `<键>.sh`，值是任务说明。连接参数与其他节点相同。可在若叶睦私聊中要求列出 Bash 任务，选择任务后在操作卡片内确认执行。

协作轮次仅对发起人可见，跟随登录会话。私聊助手的上下文和回复限定在同一对在线会话内。没有模型密钥时仍可选「本地演示」，使用规则生成结果来展示完整流程。

### 配置模型

从项目根目录复制配置模板，然后在新建的 `.env` 中填写所需的服务端密钥。也可以直接使用系统环境变量。修改配置后重启服务端，客户端重新登录后会刷新模型列表。

群聊和私聊 Agent 支持 Oh My Pi 18.16.0。安装该版本后，将 `AGENT_OMP_BIN` 指向可执行文件。可用 `PI_NATIVES_DIR` 指定原生组件缓存目录，由服务账号读写。所选模型使用下表中的配置，宿主工具由 `server/agents/tools.js` 声明。

```bash
cp .env.example .env
```

| 模型 | 服务端变量 | 默认模型 |
| --- | --- | --- |
| DeepSeek | `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` | `deepseek-flash` |
| 智谱 GLM | `GLM_API_KEY`（或 `ZHIPU_API_KEY`）、`GLM_MODEL` | `glm-4.7` |
| 豆包 | `ARK_API_KEY`（或 `DOUBAO_API_KEY`）、`DOUBAO_MODEL` | `doubao-seed-2-0-lite-260428` |
| OpenAI 兼容 | `OPENAI_COMPAT_BASE_URL`、`OPENAI_COMPAT_API_KEY`、`OPENAI_COMPAT_MODEL`、`OPENAI_COMPAT_NAME`（显示名） | `gpt-4o-mini` |

豆包可在 `DOUBAO_MODEL` 中填写已开通的模型 ID 或火山方舟推理接入点 ID。 [DeepSeek 接口](https://api-docs.deepseek.com/api/create-chat-completion/) · [智谱 GLM 接口](https://docs.bigmodel.cn/cn/guide/models/text/glm-4.7) · [火山方舟接口](https://docs.volcengine.com/docs/ark/chat-api?lang=zh)

## 运行

准备 Node.js 22 以上和 Rust 工具链（含 `wasm32-unknown-unknown` 目标）。所有组件都不需要管理员或 root 权限。

```bash
rustup target add wasm32-unknown-unknown
npm ci
npm run build        # 编译 Rustack 的 wasm 版本，再构建网页
npm run server       # 中继 + 服务端节点 10.0.0.2:7000 + 网页入口 0.0.0.0:8080
```

在浏览器打开 `http://<服务端地址>:8080`。登录页显示本机节点的覆盖网络地址，例如「本机节点 10.0.0.3 → 服务端 10.0.0.2:7000 · Rustack TCP」。手机宽度下左栏收为抽屉，由左上角按钮打开。

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `HTTP_PORT`、`HTTP_HOST` | 网页与中继的监听地址 | `8080`、`0.0.0.0` |
| `CHAT_PORT` | 服务端节点上聊天服务的 Rustack TCP 端口 | `7000` |
| `CHAT_DB` | 账号数据库 | `data/accounts.sqlite` |
| `AGENT_LOG` | 若叶睦工具调用记录 | 数据库同目录的 `agent-tool-calls.jsonl` |

### 课程演示

构建后运行 `npm run demo:course`，打开终端显示的本地地址。分别使用 `Alice`、`Bob`、`Carol` 和终端生成的临时演示口令登录三个浏览器会话。选择「本地演示」，按 [课堂展示分镜](docs/demo-script.md) 操作。该入口仅监听 `127.0.0.1`，账号和节点状态都保存在本次运行的内存中。可用 `COURSE_PORT` 指定端口。

### 部署

当前部署在 `https://lain.candlest.cc`。服务端以 systemd 服务运行，监听 `127.0.0.1:8090`，nginx 负责 HTTPS 和 `/relay` 的 WebSocket 升级，配置见 `deploy/`：

```bash
npm run build                                   # 在有 Rust 工具链的机器上构建
# 复制 package.json、package-lock.json、server/、shared/、agent/、dist/ 和 rustack.wasm 到 /opt/lain/app
npm ci --omit=dev
cp deploy/lain.service /etc/systemd/system/ && systemctl enable --now lain
cp deploy/nginx.conf /etc/nginx/conf.d/lain.candlest.cc.conf && nginx -t && systemctl reload nginx
```

页面通过 HTTPS 打开时，浏览器使用 `wss://` 连接中继。Agent 节点连接部署地址：`node agent/node.js --server https://lain.candlest.cc ...`。

跨机器访问时，各设备需要能访问服务端的 8080 端口，例如处于同一局域网或同一 Tailscale 网络。WSL2 使用 `networkingMode=mirrored` 时与 Windows 主机共用地址。开发界面时可用 `npm run dev`，Vite 把 `/relay` 和 `/api` 转发到 8080。

覆盖网络状态：`GET /api/overlay` 返回在线节点（地址、链路类型、设备标签、转发包数）和中继的转发、丢弃统计。

## 三客户端验收

1. 在三个浏览器窗口（或手机、平板、电脑各一台）打开网页，分别注册并登录 `Alice`、`Bob`、`Carol`。账号支持 3–20 位字母、数字或下划线，密码为 8–128 个字符。三个窗口左下角显示各自的覆盖网络地址。
2. Alice 在公共聊天室发送消息，三个窗口各显示一条。Alice 点击在线用户 Bob 并发送私聊，Bob 左栏出现 Alice 的私聊，Carol 收不到这条消息。
3. **异常断线**。结束 Bob 的浏览器进程，Alice 和 Carol 的在线列表在 1 秒内移除 Bob（ICMP）；改为断开 Bob 所在设备的网络时，约 20 秒内移除（keepalive / R2）。两种情况下 Alice 和 Carol 仍能在公共聊天室收发消息。Alice 此时可以向 Bob 发送私聊，Bob 重新登录后会收到消息。正常退出登录时在线列表立即更新。
4. 重启服务端，已有账号可以直接登录。
5. **@Agent 任务**。Alice 和 Bob 点击公共聊天室头部的授权按钮，Carol 不授权。三人各发几条带任务的消息，例如「周五前交报告，文档我来写」「我负责录屏，明天完成」。Alice 发送 `@若叶睦 总结一下刚才的待办`。输入框上方显示睦正在回复以及已调用的工具。三个窗口都收到睦的回复，内容包括摘要、待办和「有人没授权」。展开回复下方的「工具调用记录」，可以看到 `read_chat_history → list_todos → create_todo → post_message`，其中 `read_chat_history` 结果里的 `hidden` 为 1。服务端终端和 `data/agent-tool-calls.jsonl` 中有同样的记录。
6. **Agent 节点**。在另一台机器以 Alice 的账号启动 Agent 节点。Alice 左栏出现「我的节点」，点击后发送「看看 <节点名> 的状态」，工具调用记录中出现 `list_nodes → call_node_tool → post_message`，结果来自该机器。Bob 询问同一节点时，`list_nodes` 返回空列表。

## 测试

```bash
npm test             # 聊天链路、AI、覆盖网络和 Agent 节点，约 20 秒
npm run test:rust    # Rustack：TCP 核心状态机、两节点经模拟中继的完整传输、转发规则
npm run bench        # 覆盖网络基准：包数、字节、重复段、时延和断线检测时间，约 3 分钟
```

聊天链路测试中，每个客户端是一个独立的覆盖网络节点，连接是真实的 Rustack TCP，经 WebSocket 链路与中继转发，在普通权限下运行。Rust 测试覆盖 MSS 选项协商、延迟确认与捎带、RTO 估计与 Karn 算法、指数退避与 R2、单段承载 60 KB 帧、ICMP 中止连接以及拒绝非网关来源的 ICMP。Node 测试覆盖：TCP 拆包与粘包、跨字节块的 UTF-8 字符、坏帧隔离、账号和真人聊天流程、链路关闭（ICMP，2 秒内）、静默断网（keepalive / R2，20 秒内）与正常断线（FIN）、超过 MSS 的消息分段重组、同一节点重连 10 次；中继的源地址校验、TTL、校验和与不可达统计；AI 并行分支、部分失败、继续追问、取消请求、@ 触发与私聊隔离；若叶睦的授权过滤、登录前消息不可见、非法工具调用、服务端代发和离线取消；Agent 节点的接入、所有者隔离、下线清理和共享目录越界拒绝。AI 测试使用可控的模拟模型。

## 代码入口

| 位置 | 职责 |
|---|---|
| `rustack/src/transport/` | TCP 报文、连接状态机、可靠传输（`TcpCore`）和原生平台的 `TcpStack` |
| `rustack/src/network/forward.rs` | 中继转发规则：首部校验、源地址校验、TTL 与校验和增量更新 |
| `rustack/src/network/icmp.rs` | ICMP 主机不可达的生成与解析 |
| `bench/overlay-bench.js`、`deploy/` | 覆盖网络基准测试；systemd 与 nginx 部署配置 |
| `rustack/src/node.rs`、`rustack/src/wasm.rs` | 覆盖网络节点（`TcpCore` + 待发队列）及其 wasm32 导出接口 |
| `rustack/src/device/`、`rustack/src/bin/` | 原生 TUN/Wintun 链路与 `rustack-chat-gateway` |
| `shared/overlay/` | wasm 封装、节点运行时、中继、WebSocket 链路、Node 端 `net` 适配 |
| `shared/frames.js`、`shared/chat-client.js` | 帧编解码；浏览器、测试和 Agent 节点共用的聊天客户端 |
| `server/index.js`、`server/web.js` | 服务端启动、静态页面、`/relay` WebSocket 入口、`/api/overlay`、`/rustack.wasm` |
| `server/chat.js` | 账号会话、消息投递、在线状态和请求分发 |
| `server/ai-team.js` | 多 AI 协作：分工、并行执行、汇总和取消 |
| `server/ai-assistants.js` | 小火人与群聊助手：@ 触发、上下文隔离及短时回复 |
| `server/ai-models.js` | DeepSeek、GLM、豆包、OpenAI 兼容和本地演示适配，含工具调用 |
| `server/ai-characters.js` | 若叶睦的角色卡、授权、工具、agent 循环和调用记录 |
| `server/agent-nodes.js`、`agent/` | Agent 节点注册表；节点程序与默认工具 |
| `client/` | 网页界面（`App.vue`、`AiRoom.vue`）和浏览器端聊天接口 `web-chat.js` |

每帧由 4 字节大端长度和最多 64 KiB 的 UTF-8 JSON 正文组成。请求使用 `{ type, requestId, payload }`，支持 `register`、`login` 和 `send`。注册和登录的 payload 为 `{ name, password }`，发送为 `{ to, text }`，其中 `to: null` 发送至公共聊天室，私聊则使用对方的账号 ID。响应使用相同的 `requestId`，在线列表和新消息由服务端主动推送。

## AI 应用层消息

下表为当前聊天程序的应用层消息。使用 `requestId` 匹配请求和响应，使用 `runId` 匹配 AI 轮次。`ai:start` 的回执和 `ai:round` 推送分别处理，首个轮次事件可能先于回执到达。`ai:round` 只发给发起连接，`ai:assistant` 只发给原会话成员。

| 请求或事件 | 作用 |
| --- | --- |
| `ai:catalog` 请求 | 获取模型的名称、ID 和配置状态 |
| `ai:start` 请求 | 提交 `{ question, host, experts, previousRunId? }`，立即确认并返回轮次 ID |
| `ai:stop` 请求 | 取消本连接的指定轮次 |
| `ai:round` 服务端事件 | 发起人接收节点、异步状态、回复内容和整轮状态 |
| `send` 请求 | 人聊可用可选字段 `assistantProvider` 选择本次 @ 的模型 |
| `ai:assistant` 服务端事件 | 原会话成员接收助手气泡的生成状态与短时回复 |
| `send` 请求，`to: "ai:mutsumi"` | 私聊若叶睦，消息和回复只发给本人 |
| `ai:consent` 请求 | 提交 `{ granted }` 设置本人是否授权若叶睦读取发言，返回当前授权名单 |
| `ai:consent` 服务端事件 | 授权名单变化时推送给所有在线成员 |
| `ai:agent` 服务端事件 | 若叶睦一轮任务的状态与工具调用步骤，按 `runId` 匹配；回复消息带 `agentRunId` |
| `node:attach` 请求 | Agent 节点以 `{ name, password, node: { name, tools } }` 接入，`tools` 为 MCP 格式的工具描述 |
| `node:call` 服务端事件 | 服务端请求节点执行 `{ callId, tool, arguments }` |
| `node:result` 请求 | 节点回传 `{ callId, ok, result \| error }` |
| `nodes` 服务端事件 | 所有者的节点清单变化时推送，`ai:catalog` 的回执中也带当前清单 |

协作节点携带 `parentId` 和 `dependsOn`。主持分工结束后，服务端通过 `Promise.all` 发起各专家请求。收到所有分支结果后，用成功的发言汇总；单个专家失败会保留其状态和其他专家的结果。模型工作异步推送，TCP 仍可在等待期间处理真人消息。

界面的会话列表与消息布局参考 [The Lounge](https://thelounge.chat/)。
