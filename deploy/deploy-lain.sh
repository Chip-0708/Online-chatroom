#!/usr/bin/env bash
# 把 ylubu 上构建好的版本部署到 bt（https://lain.candlest.cc）。在能同时 ssh 到两台机器的电脑上运行：
#   deploy/deploy-lain.sh [ylubu 上的仓库路径，默认 ~/dev/Online-chatroom]
# 只复制运行所需的文件；bt 上的 /opt/lain/.env、/opt/lain/data 不受影响。
set -euo pipefail
REPO="${1:-~/dev/Online-chatroom}"
FILES="package.json package-lock.json server shared agent dist rustack/target/wasm32-unknown-unknown/release/rustack.wasm"

ssh ylubu "source ~/.cargo/env && cd $REPO && npm run build >/dev/null && tar -czf - $FILES" \
  | ssh bt 'set -e
      rm -rf /opt/lain/next && mkdir -p /opt/lain/next && tar -xzf - -C /opt/lain/next
      cd /opt/lain/next && PATH=/opt/node22/bin:$PATH npm ci --omit=dev --registry=https://registry.npmmirror.com --no-audit --no-fund >/dev/null
      rm -rf /opt/lain/prev && mv /opt/lain/app /opt/lain/prev && mv /opt/lain/next /opt/lain/app
      systemctl restart lain && sleep 2 && systemctl is-active lain
      curl -fsS -o /dev/null -w "index %{http_code}\n" http://127.0.0.1:8090/'
echo "已部署：https://lain.candlest.cc（上一版本保留在 bt:/opt/lain/prev）"
