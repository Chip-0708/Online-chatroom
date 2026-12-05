#!/usr/bin/env bash
# /usr/local/sbin/lain-ops-create-timer
#
# 受限的 systemd timer 创建脚本（由 sudoers 授权给 lain-ops 用户调用）。
# 安全约束：
#   - 只接受 --name / --calendar / --template / --description 四个参数。
#   - 严禁接受任意命令；执行命令必须从 root 拥有的 /opt/lain-ops/allowlist.json 的 jobTemplates 中查找。
#   - 生成的单元名强制带 lain-ops- 前缀，且禁止与 lain / sshd 冲突。
#   - 使用 systemd-analyze calendar 校验 OnCalendar 表达式。
set -euo pipefail

ALLOWLIST="${OPS_ALLOWLIST:-/opt/lain-ops/allowlist.json}"
PREFIX="lain-ops-"
SYSTEMD_DIR="/etc/systemd/system"
NODE_BIN="${NODE_BIN:-/opt/node22/bin/node}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi

NAME=""
CALENDAR=""
TEMPLATE=""
DESC=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="${2:-}"; shift 2 ;;
    --calendar) CALENDAR="${2:-}"; shift 2 ;;
    --template) TEMPLATE="${2:-}"; shift 2 ;;
    --description) DESC="${2:-}"; shift 2 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

if [[ ! "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,47}$ ]]; then
  echo "非法的任务名：$NAME" >&2
  exit 2
fi

if [[ "$NAME" == "lain" || "$NAME" == "sshd" || "$NAME" == "ssh" ]]; then
  echo "禁止使用受保护的名称：$NAME" >&2
  exit 2
fi

if [[ -z "$CALENDAR" || ! "$CALENDAR" =~ ^[A-Za-z0-9*:.,/_\ -]{1,80}$ ]]; then
  echo "非法的 OnCalendar 表达式：$CALENDAR" >&2
  exit 2
fi

if [[ ! "$TEMPLATE" =~ ^[a-z0-9][a-z0-9-]{0,47}$ ]]; then
  echo "非法的模板 ID：$TEMPLATE" >&2
  exit 2
fi

if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze calendar "$CALENDAR" >/dev/null
fi

# 从 root 拥有的 allowlist.json 读取并拼装安全的 ExecStart 行
EXEC_START="$("$NODE_BIN" -e '
const fs = require("node:fs");
const allow = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const tpl = allow.jobTemplates && allow.jobTemplates[process.argv[2]];
if (!tpl || typeof tpl.command !== "string" || !tpl.command.startsWith("/")) {
  console.error("模板未授权或不存在");
  process.exit(3);
}
const safe = /^[A-Za-z0-9_./:@%+=,-]{1,256}$/;
if (!safe.test(tpl.command)) process.exit(3);
const args = Array.isArray(tpl.args) ? tpl.args : [];
for (const a of args) {
  if (typeof a !== "string" || !safe.test(a)) process.exit(3);
}
console.log([tpl.command, ...args].join(" "));
' "$ALLOWLIST" "$TEMPLATE")"

SAFE_DESC="${DESC//[$'\r\n']/ }"
SAFE_DESC="${SAFE_DESC:-lain-ops scheduled job $NAME ($TEMPLATE)}"

UNIT_BASE="${PREFIX}${NAME}"
SERVICE_FILE="${SYSTEMD_DIR}/${UNIT_BASE}.service"
TIMER_FILE="${SYSTEMD_DIR}/${UNIT_BASE}.timer"

cat > "$SERVICE_FILE" <<UNIT
[Unit]
Description=${SAFE_DESC}

[Service]
Type=oneshot
User=lain-ops
Group=lain-ops
ExecStart=${EXEC_START}
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
UNIT

cat > "$TIMER_FILE" <<UNIT
[Unit]
Description=Timer for ${SAFE_DESC}

[Timer]
OnCalendar=${CALENDAR}
Persistent=true

[Install]
WantedBy=timers.target
UNIT

chmod 0644 "$SERVICE_FILE" "$TIMER_FILE"
systemctl daemon-reload
systemctl enable --now "${UNIT_BASE}.timer"
echo "created ${UNIT_BASE}.timer (${CALENDAR}) -> ${EXEC_START}"
