# bt 服务器运维 Agent 节点部署说明

本目录包含 bt 服务器运维 Agent 节点（`agent/ops/node.js` + `agent/ops/tools.js`）的完整部署清单与最小权限配置。

## 文件清单

| 文件 | 目标路径（bt） | 作用 |
| --- | --- | --- |
| `deploy/ops-allowlist.json` | `/opt/lain-ops/allowlist.json` | 允许操作/查看日志的 systemd 服务、Docker 容器、定时任务与预定义任务模板白名单 |
| `deploy/ops-lain.service` | `/etc/systemd/system/lain-ops.service` | 以专用系统用户 `lain-ops` 运行运维 Agent 节点的 systemd 单元 |
| `deploy/ops-sudoers` | `/etc/sudoers.d/lain-ops` | 最小权限 sudoers 规则，仅放行具体白名单服务的 `systemctl restart`、`journalctl` 和受限 timer 命令 |
| `deploy/ops-create-timer.sh` | `/usr/local/sbin/lain-ops-create-timer` | 受限的 systemd timer 创建脚本，仅允许从 root 拥有的 `allowlist.json` 的 `jobTemplates` 生成单元 |
| `deploy/ops-install.sh` | 手动在 bt 上执行 | 一键安装脚本（含 `visudo -cf` 校验，不自动启动，需人工填完 `.env` 后启动） |

## 安全设计要点

1. **禁止任意命令执行**：所有工具均通过 `execFile`（非 shell）调用固定命令，并对服务名、容器名、任务名、行数（1–200）和 `OnCalendar` 表达式做严格正则校验。
2. **硬编码保护关键服务**：代码内硬编码禁止 `lain`、`lain.service`、`sshd`、`sshd.service`、`ssh`、`ssh.service`，即使 `/opt/lain-ops/allowlist.json` 误加也会在加载与执行两层被拒绝。
3. **节点内二次确认机制**：`restart_service`、`run_job`、`create_job` 首次调用不执行实际操作，返回 `{ needs_confirmation: true, token, summary }`。`token` 与工具名及参数绑定、一次性消费、2 分钟过期。
4. **所有者隔离**：节点使用专用管理员账号接入覆盖网络，沿用 `server/agent-nodes.js` 的所有者校验，其他用户无法看到或调用该节点。

## 部署步骤（在 bt 上由管理员执行）

1. 先按正常流程把最新代码部署到 `bt:/opt/lain/app`。
2. 审查 `deploy/ops-allowlist.json` 与 `deploy/ops-sudoers`，确认其中的服务名（如 `pnp.service`、`pi.service`、`nginx.service`）与 bt 实际单元一致，且绝不包含 `lain.service` 或 `sshd`。
3. 运行 `sudo bash deploy/ops-install.sh`。
4. 编辑 `/opt/lain-ops/.env`，填入专用管理员账号（`OPS_USER`）和密码（`OPS_PASSWORD`）。
5. 启动并观察日志：
   ```bash
   sudo systemctl enable --now lain-ops.service
   sudo journalctl -u lain-ops.service -n 50 --no-pager
   ```
