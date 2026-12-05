# 并行开发计划

截止时间：2026-12-07 02:00（UTC+8）。目标：功能完整、视觉完成度高，录屏和 PPT 可直接使用。

## 1. 分工原则

1. **按文件划分归属**。每条工作线只修改自己名下的文件（第 3 节表格）。需要修改他人名下的文件时，在自己分支的 `docs/requests/<工作线>.md` 写明需求，由集成者处理。
2. **新功能走扩展点，不改核心文件**。
   - 服务端：`server/features/` 下新建模块，在 `server/features/index.js` 的 `FEATURES` 中加一行。接口说明见该文件头部注释。
   - 客户端：`client/features/<名称>/` 下新建组件，在 `client/features/index.js` 的 `FEATURES` 中加一行。支持左栏工具入口、主区域视图、输入区按钮、消息下方按钮四个位置。
   - 中继：`relay.on('packet', summary)` 给出每个包的摘要，`relay.on('change', snapshot)` 给出节点变化。
3. **协议向后兼容**。已有的请求和事件（`send`、`message`、`ai:agent`、`presence` 等）只能增加字段，不能删除或改名。
4. **测试保持通过**。合并条件：`npm test` 与 `npm run test:rust` 全部通过，`npm run build` 成功，新功能自带测试。

## 2. 分支与目录

| 项目 | 约定 |
| --- | --- |
| 基线 | 标签 `ws-base`（分支 `feature/ai-mutsumi` 上的提交） |
| 工作线分支 | `ws/<代号>`，从基线创建 |
| 工作目录 | ylubu 上的 git worktree：`~/dev/oc-ws-<代号>`，各自运行 `npm ci` |
| 端口 | 每条工作线使用自己的端口，避免冲突：`HTTP_PORT=81<编号>0`，Vite 开发端口 `51<编号>3` |
| Rust 构建 | `source ~/.cargo/env && npm run build`；`rustack/` 只有集成者修改 |
| 合并 | 集成者按第 5 节的时间点把各分支合入 `feature/ai-mutsumi`，部署到 https://lain.candlest.cc |
| 模型密钥 | 复制 `~/dev/Online-chatroom/.env` 到自己的工作目录；不得提交、打印或写入文档 |

## 3. 工作线

| 代号 | 编号 | 内容 | 名下文件 | 依赖 |
| --- | --- | --- | --- | --- |
| A 视觉 | 1 | 全局视觉主题、登录页、动效、移动端 | `client/style.css`、`client/App.vue`（扩展点除外）、`client/Ai*.vue`、`index.html`、`public/` | 无 |
| B 拓扑 | 2 | 覆盖网络实时拓扑视图 | `server/overlay-stream.js`、`server/web.js`、`client/features/overlay/` | 无 |
| C 人设 | 3 | 统一 AI 运行时与人设，授权规则一致 | `server/ai-*.js`、`server/agents/`、`shared/ai.js`、`test/ai-*.test.js` | 无 |
| D 运维 | 4 | bt 服务器运维 Agent 节点 | `agent/ops/`、`deploy/ops-*`、`test/ops-*.test.js` | 无 |
| E 语音 | 5 | 按住说话、语音朗读 | `client/features/voice/`、`server/features/voice.js`、`test/voice-*.test.js` | ASR 密钥（见 E 节） |
| F 材料 | 6 | 录屏脚本、PPT、README 收尾 | `docs/`（`network-optimization.md`、`parallel-plan.md` 除外）、`slides/` | 各线的截图 |
| 集成 | — | 扩展点、合并、部署、端到端验证、`rustack/` | 其余文件 | — |

共享文件的规则：
- `server/features/index.js`、`client/features/index.js`：各线只追加自己的一行。
- `shared/ai.js`：C 名下；其他线只读。
- `client/App.vue`：A 名下；扩展点（`FEATURES`、`provide('app')` 及模板中的三个 `<component :is>`）由集成者维护，A 不改动其接口。

### A 视觉

**目标**：整体视觉风格以 Serial Experiments Lain 的气质为参照（深色、终端字体、扫描线、轻微故障效果、“Wired”的网络感），在评审观看录屏时能直接看出完成度。

**要求**：
- 只做原创设计，不使用原作的图像、角色形象、截图、音乐和标志。文字可以使用“WIRED”“lain”这类通用词。
- 登录页：加入覆盖网络的启动序列动画（例如逐行显示“加入覆盖网络 → 获得租约 10.0.0.x → 三次握手完成”），使用 `overlay` 状态的真实数据，不做假进度。
- 聊天区：消息进入动画、若叶睦消息的专属样式、工具调用记录的展开样式、在线状态变化的过渡。
- 机器人头像：读取 `message.sender.icon`，缺省时显示名称首字（C 会为每个人设提供 `icon`）。
- 手机（≤ 639 px）、平板（≤ 1023 px）、电脑三种宽度都要检查；尊重 `prefers-reduced-motion`。
- 保持全部 `aria-*` 属性和现有的键盘操作。

**验收**：三种宽度的截图各 3 张（登录、群聊含若叶睦回复与工具记录、多 AI 协作室），放在 `docs/shots/a-*.png`；`npm test` 通过。

### B 拓扑

**目标**：在左栏“工具”中加入“网络拓扑”视图，实时显示覆盖网络：中继居中，各节点环绕（浏览器、Agent 节点、服务端用不同形状），包沿连线移动。这是 Rustack 的直观演示。

**接口**：
- 服务端新增 `GET /api/overlay/stream`（Server-Sent Events，走普通 HTTP，不经过覆盖网络，避免可视化流量本身产生新的包）。事件：`snapshot`（`relay.snapshot()`，连接时与 `change` 时发送）、`packets`（每 100 ms 一批 `relay.on('packet')` 的摘要，每批至多 200 个，超出部分只计数）。
- 摘要字段见 `shared/overlay/relay.js` 的 `describe`：`kind`（forward / drop / icmp）、`src`、`dst`、`flags`（S、A、F、R、P 的组合）、`payload`（TCP 数据长度）、`reason`。
- 客户端在 `client/features/overlay/` 实现视图并注册 `{ id: 'overlay', label: '网络拓扑', icon: '◎', view }`。

**显示内容**：
- 包的颜色：SYN 绿色、带数据的段蓝色、纯 ACK 灰色、FIN 橙色、RST 与 ICMP 红色、被丢弃的包在中继处闪烁并标注原因。
- 本机节点高亮（地址来自 `inject('app').overlay`）。
- 侧栏计数：转发、ICMP、各类丢弃（`malformed`、`checksum`、`spoofed`、`ttl`、`unreachable`）、每秒包数。
- 节点断开时，以动画显示中继发出的 ICMP。
- 使用 Canvas 2D 或 SVG，不引入新依赖；窗口不可见时暂停绘制。

**验收**：`test/overlay-stream.test.js` 验证 SSE 事件内容；录一段 20 秒的屏幕录像（登录、发消息、关闭一个客户端），截图放在 `docs/shots/b-*.png`。

### C 人设

**目标**：消除若叶睦、群聊助手、小火人三套代码的重复，修复授权不一致（群聊助手目前会把未授权成员的发言交给模型）。

**设计**：
```text
人设 Persona = { id, name, icon, tagline, prompt, tools: 工具名白名单, triggers: { mention, direct }, memory }
运行时       = 工具调用循环(模型, 人设, 工具)，产生 ai:agent 事件与调用记录（沿用 ai-characters.js 的实现）
工具注册表    = 内置工具（read_chat_history、create_todo、list_todos、post_message、list_nodes、call_node_tool）
```
- 若叶睦、群聊助手、小火人都改为人设；读取聊天内容只能通过 `read_chat_history`，授权规则统一。
- 小火人和群聊助手的回复改为正式消息（与若叶睦相同），`ai:assistant` 气泡事件停止发送；客户端相应的气泡代码由 A 在合并后删除（在 `docs/requests/c.md` 中写明）。
- `shared/ai.js` 的 `AI_CHARACTERS` 列出全部人设；每个人设的机器人用户对象带 `icon`。
- 多 AI 协作室保持现有协议，内部改为调用同一运行时（可选，时间不足时保留）。
- 人设定义放在 `server/agents/personas.js`，新增人设只需追加一项。

**验收**：已有 AI 测试全部改写后通过；新增测试：未授权成员的发言对所有人设都不可见、群聊中 @群聊助手 与 @若叶睦 走同一运行时、工具白名单生效（群聊助手不能调用 `call_node_tool`）。

### D 运维

**目标**：在 bt（阿里云服务器，`ssh bt`）上运行一个 Agent 节点，用对话管理服务器上的服务，取代面板。

**工具**（MCP 格式，`agent/ops/tools.js`）：

| 工具 | 内容 | 类别 |
| --- | --- | --- |
| `list_services` | systemd 服务、docker 容器、nginx 站点（`/etc/nginx/conf.d/*.conf` 的 `server_name`）及状态 | 只读 |
| `service_logs` | `journalctl -u` 或 `docker logs` 的最近 N 行（N ≤ 200） | 只读 |
| `system_status` | 负载、内存、磁盘、证书到期时间 | 只读 |
| `restart_service` | 重启白名单中的服务或容器 | 需确认 |
| `list_jobs`、`run_job`、`create_job` | 定时任务：用 systemd timer 实现 | `create_job`、`run_job` 需确认 |

**确认机制**（节点内实现，不修改服务端）：需确认的工具第一次调用时不执行，返回 `{ needs_confirmation: true, token, summary }`。模型把摘要转述给用户；用户回复确认后，模型携带 `token` 再次调用才执行。`token` 一次有效、2 分钟过期，与参数绑定。

**安全**：
- 节点以专用系统用户运行，通过 sudoers 只允许具体的 `systemctl restart <单元>` 和 `journalctl` 命令；不提供执行任意命令的工具。
- 白名单在 `/opt/lain-ops/allowlist.json`，不包含 `lain.service` 自身和 `sshd`。
- 节点的所有者是专用管理员账号（不使用测试账号），只有所有者能调用（现有机制保证）。

**验收**：`test/ops-tools.test.js` 用模拟的命令执行器验证白名单与确认机制；在 lain 上以管理员账号与若叶睦对话，完成“看看服务器上都跑着什么 → 看 pi 的日志 → 重启 pnp（确认后执行）”，截图放在 `docs/shots/d-*.png`。

### E 语音

**目标**：输入区加“按住说话”按钮；若叶睦的回复可以朗读。

**接口**：
- 朗读：浏览器 `speechSynthesis`，在机器人消息下方加 `messageAction` 按钮；私聊若叶睦时提供“自动朗读”开关。
- 识别：优先使用服务端识别（`server/features/voice.js`）。录音用 `MediaRecorder`（Opus），分块上传：`voice:chunk { id, seq, data(base64，每块 ≤ 32 KiB) }`，结束时 `voice:end { id }`，回执为识别文本。识别文本放入输入框，由用户确认发送。
- 服务端未配置识别服务时，浏览器支持 `SpeechRecognition` 则改用它，否则按钮显示不可用并说明原因。
- 音频经 Rustack TCP 传输，单帧上限 64 KiB，因此需要分块。

**待定**：识别服务的选择和密钥由项目负责人提供（阿里云百炼 Paraformer 或火山引擎），在此之前先完成朗读和浏览器识别。

**验收**：`test/voice-*.test.js` 验证分块重组、超限拒绝、未登录拒绝；手机上录一段演示。

### F 材料

**目标**：录屏脚本与 PPT。

- `docs/demo-script.md`：15 分钟录屏分镜，覆盖课程验收的全部要求（三个客户端在线、私聊与群聊、异常断线、@Agent 任务与工具调用记录），以及拓扑视图、运维节点、语音、传输优化的数据。每一镜写明操作、画面和讲解词。
- PPT（`slides/`）：问题与目标、架构（覆盖网络、Rustack）、传输优化（公式与消融表，取自 `docs/network-optimization.md`）、AI（若叶睦、人设、工具调用）、Agent 节点与运维、演示截图、分工。数字只引用文档中已有的测量结果。
- README 收尾：在各线合并后更新功能列表与截图。

**验收**：PPT 可直接放映；分镜中每一步都能在 https://lain.candlest.cc 上复现。测试账号见 bt 的 `/opt/lain/test-accounts.txt`（由项目负责人提供，不写入仓库）。

## 4. 给各 Agent 的启动指令

把下面的文字复制给对应的 Agent，替换 `<代号>`：

```text
你负责本项目的工作线 <代号>。代码在 ylubu 的 ~/dev/oc-ws-<代号>（git worktree，分支 ws/<代号>）。
先阅读 docs/parallel-plan.md 的第 1、2 节和 <代号> 节，再阅读 README.md 的“架构”和“代码入口”。
只修改你名下的文件；需要改动其他文件时，写在 docs/requests/<代号>.md。
构建与测试：source ~/.cargo/env && npm ci && npm run build && npm test。
提交到 ws/<代号> 分支（不推送远程）；每完成一个可演示的版本提交一次，提交信息写明完成了什么。
.env 中的密钥不得打印、提交或写入任何文件。
```

## 5. 时间点

| 时间（UTC+8） | 事项 |
| --- | --- |
| 12-06 03:00 | 各线启动 |
| 12-06 08:00 | 第一次合并与部署：B、D、E 的第一版（只新增文件，冲突最少） |
| 12-06 14:00 | 第二次合并：A、C；集成者处理 C 对客户端的请求 |
| 12-06 18:00 | 功能冻结；只修缺陷 |
| 12-06 18:00–22:00 | 录屏、截图、PPT 定稿 |
| 12-06 22:00–12-07 02:00 | 预留 |
