#!/usr/bin/env bash
# bt 服务器运维 Agent 节点安装脚本（请在 bt 上以 root 身份审查并手动运行）。
#
# 前置条件：
#   1. /opt/lain/app 已部署本项目最新代码（包含 agent/ops/node.js 与 agent/ops/tools.js）。
#   2. 已在 lain.candlest.cc 上创建专用管理员账号（不要使用测试账号）。
#   3. 请先根据 bt 上实际运行的服务修改 deploy/ops-allowlist.json 与 deploy/ops-sudoers。
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请使用 root 运行本脚本。" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[1/6] 创建专用系统用户 lain-ops（无登录 shell）..."
if ! id -u lain-ops >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin lain-ops
fi

echo "[2/6] 准备 /opt/lain-ops 目录与白名单配置..."
install -d -m 0750 -o root -g lain-ops /opt/lain-ops
if [[ ! -f /opt/lain-ops/allowlist.json ]]; then
  install -m 0640 -o root -g lain-ops "$SCRIPT_DIR/ops-allowlist.json" /opt/lain-ops/allowlist.json
else
  echo "  -> /opt/lain-ops/allowlist.json 已存在，保留原文件。"
fi

if [[ ! -f /opt/lain-ops/.env ]]; then
  cat > /opt/lain-ops/.env <<'ENV'
# 填入专用管理员账号与密码（切勿提交到仓库，权限固定 0600 root:root）
OPS_SERVER=http://127.0.0.1:8090
OPS_USER=
OPS_PASSWORD=
OPS_NODE_NAME=bt-ops
ENV
  chmod 0600 /opt/lain-ops/.env
  chown root:root /opt/lain-ops/.env
  echo "  -> 已生成 /opt/lain-ops/.env 模板，请填写 OPS_USER 与 OPS_PASSWORD。"
fi

echo "[3/6] 安装受限 timer 创建脚本 /usr/local/sbin/lain-ops-create-timer..."
install -m 0755 -o root -g root "$SCRIPT_DIR/ops-create-timer.sh" /usr/local/sbin/lain-ops-create-timer

echo "[4/6] 校验并安装 /etc/sudoers.d/lain-ops..."
TMP_SUDOERS="$(mktemp)"
cp "$SCRIPT_DIR/ops-sudoers" "$TMP_SUDOERS"
chmod 0440 "$TMP_SUDOERS"
visudo -cf "$TMP_SUDOERS"
install -m 0440 -o root -g root "$TMP_SUDOERS" /etc/sudoers.d/lain-ops
rm -f "$TMP_SUDOERS"

echo "[5/6] 如需管理 Docker 容器且使用 docker 命令，请按需评估是否将 lain-ops 加入 docker 组（注意权限边界）。"

echo "[6/6] 安装 systemd 服务单元 lain-ops.service..."
install -m 0644 -o root -g root "$SCRIPT_DIR/ops-lain.service" /etc/systemd/system/lain-ops.service
systemctl daemon-reload
echo "安装完成。请先编辑 /opt/lain-ops/.env 和 /opt/lain-ops/allowlist.json，确认无误后执行："
echo "  systemctl enable --now lain-ops.service"
echo "  journalctl -u lain-ops.service -n 50 --no-pager"
