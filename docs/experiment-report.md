# 实验说明文档：WIRED // lain — 基于用户态 TCP 覆盖网络的分布式 Agent OS 与多智能体聊天系统

> 本报告中的课程验收画面来自 `ylubu` 上的隔离实例。
> 演示稿：`slides/index.html`（零依赖浏览器直接打开放映，按 `F` 全屏、`P` 导出 PDF）  
> 15 分钟录屏分镜：`docs/demo-script.md`

---

## 一、实验设计思路

本系统在满足课程全部基础与进阶验收要求（多客户端同时在线、群聊与私聊隔离、异常断线检测、群聊 `@Agent` 授权记录读取 → 待办生成 → 回复并展示真实工具调用记录）的基础上，构建了一套 **浏览器与服务器统一运行在自研用户态 IPv4/TCP 覆盖网络（Rustack.wasm）之上的分布式 Agent OS 与 Multi-Agent Deep Research 平台**：

1. **传输层与覆盖网络（Rustack）**：
   - 将 Rust 编写的用户态 IPv4/TCP 协议栈编译为 `rustack.wasm`（97.83 kB），同时运行在浏览器前端、Node.js 服务端与分布式 Agent 节点中。
   - 通过单一 WebSocket 中继承载虚拟 `10.0.0.0/24` 覆盖网络：支持租约分配、源地址防伪造校验、TTL 递减、IPv4/TCP 校验和验证、主机不可达 ICMP 生成以及逐包 SSE 摘要流（`GET /api/overlay/stream`）。
   - 针对 WebSocket 覆盖网络链路特征实施四项 RFC 传输优化（覆盖网络 MTU/MSS、RFC 6298 自适应 RTO、RFC 5681 延迟 ACK 与捎带确认、Keepalive + R2 静默断网检测），在保持 20 秒内检测静默断网的同时大幅降低首条消息耗时与 RTT 抖动下的包数开销（详见 `docs/network-optimization.md`）。

2. **统一多 AI 人设与最小授权边界（`server/agents/`）**：
   - 将「若叶睦」「群聊助手」「小火人」统一为声明式 `Persona` 配置与单一工具调用运行时（`server/agents/runtime.js`），消除历史代码重复与授权不一致问题。
   - 所有 AI 人设读取聊天记录必须经由统一工具 `read_chat_history`，严格按成员授权开关（`ai:consent`）过滤，未授权成员的发言对所有人设不可见；同时按人设施加工具白名单（如群聊助手不可调用分布式节点工具）。

3. **自发现分布式 Agent OS（借鉴 Claw Orchestrator & PhyAgentOS）**：
   - 任意主机（阿里云 `bt` 运维服务器、实验室 `ylubu`、H100 Slurm 计算集群 `utopai-m1`、本地 Mac/Tailscale 节点）均可作为无公网 IP 依赖的 Agent 节点接入覆盖网络，自动探测本机能力标签（`capabilities`）与硬件/网络元数据（`meta`），定时通过 `node:heartbeat` 上报负载、内存与 GPU 指标。
   - 支持按节点名精确调用或按能力标签（`discover_nodes` / `call_node_tool`）自动路由到最健康节点；所有高风险操作（重启 `bt` 服务、提交 H100 DiT/WAM/VLA Slurm 作业、创建定时任务）均在节点内部执行 **一次性、2 分钟过期、与参数强绑定的二次确认 Token 机制**，并硬编码禁止重启 `lain.service` 与 `sshd`。聊天与管理面板使用同一确认入口。节点返回的凭据保存在服务端，发起者通过操作卡片确认并接收回执。

4. **Multi-Agent Deep Research 引擎（`server/features/research.js`）**：
   - 实现四阶段多智能体编排闭环：**Planner（课题拆解）→ Parallel Researcher Swarm（并发检索 alphaXiv/arXiv、GitHub、HuggingFace 与在线覆盖网络节点）→ Critic/Verifier（事实与引用核验，必要时触发 1 轮 Bounded Replanning）→ Synthesizer（结构化报告生成与一键摘要广播回聊天室）**。

5. **原创 Wired / Lain 视觉与多模态语音交互**：
   - 暖纸白为默认主题，支持暖炭黑切换。登录页显示实际的 WASM 加载、覆盖网租约与 TCP 状态。节点、拓扑与研究历史集中在管理面板，消息输入和朗读功能位于聊天室。

---

## 二、开发环境与技术栈

| 层次 | 技术与版本 |
| --- | --- |
| 协议栈 | Rust（`wasm32-unknown-unknown` target）→ `rustack.wasm` |
| 服务端 | Node.js v22.22+（内置 `node:sqlite`、`node:test`）、`ws` |
| 前端 | Vue 3 + Vite 8（零外部 UI/图表/Markdown 依赖，Canvas 2D 拓扑） |
| 生产部署 | 阿里云 ECS（Alibaba Cloud Linux 3）、Nginx HTTP/2 + Let's Encrypt SSL、systemd `lain.service` |
| 分布式节点生态 | `bt` 运维节点（systemd/nginx/SSL/timer）、`ylubu` 生态节点（GitHub/HF/alphaXiv）、`h100` Slurm 节点（4×8×H100 80GB，DiT/WAM/VLA 自检） |

---

## 三、关键代码入口与架构映射

- `rustack/`：用户态 IPv4/TCP/ICMP 协议栈核心与 WASM 导出。
- `shared/overlay/relay.js` & `server/overlay-stream.js`：虚拟网段中继、租约、ICMP 生成与普通 HTTP SSE 实时包摘要流。
- `server/agents/{personas.js,tools.js,runtime.js}`：统一多 AI 人设、工具注册表、授权过滤与工具调用循环。
- `server/agent-nodes.js` & `server/features/agent-os.js`：分布式节点自发现、心跳监控、能力路由与跨用户隔离鉴权。
- `agent/ops/{tools.js,node.js}` & `agent/ecosystem/{tools.js,node.js}`：运维安全节点（白名单 + 二次确认）与生态自发现节点（Tailscale / GitHub / HuggingFace / alphaXiv / Slurm DiT-WAM-VLA）。
- `server/features/research.js` & `client/features/research/ResearchView.vue`：四阶段 Multi-Agent Deep Research 引擎与前端工作台。
- `client/features/overlay/OverlayView.vue` & `client/features/agent-os/AgentOsView.vue`：Canvas 2D 实时拓扑视图与分布式 Agent OS 控制台。
- `server/features/voice.js` & `client/features/voice/`：适配 64 KiB 帧上限的 32 KiB 分块语音识别与浏览器朗读。

---

## 四、运行结果截图

### 1. 登录页真实入网启动序列与响应式群聊
![登录页](shots/a-login-desktop.png)
![三客户端群聊与若叶睦工具调用记录](shots/course-chat-agent.png)
![多 AI 协作室](shots/a-airoom-desktop.png)

### 2. 覆盖网络实时拓扑（SSE 逐包可视化）
![实时拓扑](shots/b-topology.png)

### 3. 分布式自发现 Agent OS 与高危操作二次确认
![发起者看到待确认操作](shots/course-node-confirm.png)
![原卡片更新为已完成并展示节点回执](shots/course-node-result.png)

本次使用三个独立浏览器会话、内存账号数据库、本地演示模型及隔离节点 `demo-lab`。验收操作更新该节点内的演示状态，并返回版本号 `1`。录屏展示中继链路关闭后在线人数由 3 变为 2，重连后恢复为 3。静默断网由自动化测试单独覆盖。

### 4. Multi-Agent Deep Research 深度研究与 Critic 核验
![深度研究工作台](shots/e-research.png)

---

## 五、测试过程与验证结果

### 1. 自动化测试套件（全量通过）
执行命令：`source ~/.cargo/env && npm run build && npm test && npm run test:rust`

- **Node.js 集成与单元测试**：**68 / 68 通过**，覆盖：
  - 基础聊天、私聊隔离、重启后历史分帧恢复、异常断线与静默断网 20s Keepalive/R2 检测（`test/chat.test.js`、`test/silent-loss.test.js`）
  - 覆盖网络中继防伪造/TTL/校验和/ICMP 与 SSE 限流清理（`test/overlay.test.js`、`test/overlay-stream.test.js`）
  - 统一 AI 人设、未授权成员发言隔离与工具白名单（`test/ai-characters.test.js`、`test/ai-models.test.js`）
  - 分布式 Agent OS 能力自发现、心跳健康路由、生态工具、聊天内确认、跨账号拒绝、重复请求、过期与节点重连（`test/agent-os.test.js`、`test/agent-nodes.test.js`）
  - `bt` 服务器运维白名单、硬编码禁止 `lain.service`/`sshd` 与确认 Token 绑定（`test/ops-tools.test.js`）
  - Multi-Agent Deep Research 四阶段流转、Bounded Replanning、离线降级、取消中止及群聊研究命令的发布、参数校验和所有者隔离（`test/research.test.js`）
  - 32 KiB 语音分块重组、超限/乱序/未登录拒绝与 Rustack 端到端传输（`test/voice-feature.test.js`）
- **Rust 协议栈测试**：**16 / 16 通过（`overlay` 5 + `tcp_core` 11）**。

### 2. 跨主机实机联调验证
- **生产站点 `https://lain.candlest.cc`**：HTTPS 200、`/api/overlay` 与 `/api/overlay/stream` SSE 实机验证通过。
- **`ylubu` 生态节点**：实机自发现 `github` / `hf` / `alphaxiv` 8 个工具，实时返回 GitHub 仓库、HuggingFace World Model 与 alphaXiv 论文链接。
- **`h100` Slurm 节点（`utopai-m1`）**：实机自发现 4 台 8×H100 80GB 节点状态与在跑作业，`slurm_submit_dit_demo` 首次调用准确拦截并返回确认 Token。
- **`bt` 运维节点**：实机解析 5 个 `candlest.cc` Nginx 站点、系统负载/磁盘与 SSL 证书到期时间，并强制拦截对 `lain.service` 的重启请求。

---

## 六、可复现的构建、运行与部署说明

```bash
# 1. 安装依赖与构建 Rustack.wasm + 前端产包
source ~/.cargo/env
npm ci
npm run build

# 2. 运行全量测试
npm test
npm run test:rust

# 3. 启动本地服务（默认 http://127.0.0.1:8080）
cp .env.example .env   # 可选填入 DEEPSEEK_API_KEY 等；不填也可使用内置本地演示模式
npm start

# 4. 接入分布式自发现 Agent OS 节点（任意有网络的机器）
AGENT_PASSWORD=<账号密码> node agent/ecosystem/node.js \
  --server https://lain.candlest.cc \
  --user <账号> \
  --name <节点名>

# 5. 部署到生产服务器（lain.candlest.cc）
bash deploy/deploy-lain.sh
```

---

## 七、心得体会与团队分工

- **工程心得**：通过服务端与客户端双功能注册表（`server/features/index.js`、`client/features/index.js`）与严格的文件归属划分，实现了多工作线并行开发零核心冲突；将协议栈、安全确认边界与多智能体核验闭环全部纳入自动化测试，显著提升了跨机器联调的确定性与可演示性。
- **团队分工（5 人小组，提交前填写对应姓名）**：
  1. 成员 1：Rustack 用户态 TCP 协议栈、覆盖网络传输优化与系统集成部署
  2. 成员 2：Wired/Lain 视觉主题、登录页入网序列与移动端响应式适配
  3. 成员 3：覆盖网络实时拓扑视图（SSE + Canvas 2D）与语音分块交互
  4. 成员 4：统一 AI 人设运行时、权限隔离与 Multi-Agent Deep Research
  5. 成员 5：分布式自发现 Agent OS、bt 运维安全节点、H100 联调与演示材料
