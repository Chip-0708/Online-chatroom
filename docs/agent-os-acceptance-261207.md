# Agent OS 验收

验收日期为 2026 年 12 月 7 日。使用方式见 [README](../README.md)，课程演示步骤见 [演示脚本](demo-script.md)。

| 范围 | 条件 | 结果 |
| --- | --- | --- |
| 群聊 Agent | 线上三个独立 Rustack 客户端，真实 Oh My Pi 18.16.0 与 DeepSeek | 发起、引用续问、授权过滤和私聊隔离通过 |
| 公开检索 | 线上 Oh My Pi 调用 `search_public_sources` 查询 GitHub 仓库 | 返回实际来源 URL，工具记录与回复对应 |
| 个人研究 | 线上两个浏览器，真实模型与外部检索 | 分支执行、聊天卡完成与所有者隔离通过。复测遇到 GitHub 403 与外部超时，空证据报告保留失败信息 |
| Bash | 线上 Oh My Pi 调用 `ylubu-bash` 的预配置计数任务 | 所有者确认后返回 `2`，确认重放被拒绝 |
| 节点重连 | 发布使中继关闭，观察 Bash 节点 | 相同 PID 重新接入，systemd 重启计数为 0 |
| 节点指标 | 隔离浏览器使用真实节点执行三次相同只读请求 | 节点执行 1 次，缓存命中 2 次，EWMA 显示实际耗时 |
| 响应式 | 节点面板宽度 1440、820、390 像素 | 页面无横向溢出 |
| 自动化 | 完整构建、Node 测试、Rust 测试 | Node 84/84，Rust 16/16 |

明确的 `repo:owner/name` 查询直接读取仓库元数据。公开数据源受外部网络和限流影响，每条研究分支显示本轮结果。

节点指标截图见 [agent-health.png](shots/agent-health.png)。该截图来自隔离验收实例，`system_status` 返回验收节点数据。研究流程使用 LangGraph JavaScript，分支入口见 [research.js](../server/features/research.js)。

Bash 节点执行部署者预配置的脚本。当前配置提供行数、词数、去重排序和 SHA-256 计算，支持标准输入，确认绑定具体任务与输入。脚本清单由节点部署目录维护。H100 作业、任意新增脚本和主机运维操作未纳入本次执行验收。
