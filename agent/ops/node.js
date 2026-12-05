// bt 服务器运维 Agent 节点入口。
//
// 复用 agent/node.js 的 startAgentNode，接入 Rustack 覆盖网络并暴露 agent/ops/tools.js
// 中的运维工具（MCP 格式）。
//
// 用法：
//   AGENT_PASSWORD=<管理员密码> node agent/ops/node.js \
//     --server https://lain.candlest.cc \
//     --user <管理员账号> \
//     --name bt-ops \
//     --allowlist /opt/lain-ops/allowlist.json

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { startAgentNode } from '../node.js'
import {
  createOpsTools,
  DEFAULT_ALLOWLIST_PATH,
  DEFAULT_CERT_DIR,
  DEFAULT_JOB_PREFIX,
  DEFAULT_NGINX_CONF_DIR,
} from './tools.js'

export async function startOpsAgentNode({
  server,
  module,
  user,
  password,
  name = 'bt-ops',
  allowlistPath = DEFAULT_ALLOWLIST_PATH,
  allowlist,
  nginxConfDir = DEFAULT_NGINX_CONF_DIR,
  certDir = DEFAULT_CERT_DIR,
  jobPrefix = DEFAULT_JOB_PREFIX,
  useSudo = true,
  exec,
  fs,
  now,
  confirmTtlMs,
  log = () => {},
}) {
  const tools = await createOpsTools({
    allowlistPath,
    allowlist,
    nginxConfDir,
    certDir,
    jobPrefix,
    useSudo,
    exec,
    fs,
    now,
    confirmTtlMs,
  })
  return startAgentNode({ server, module, user, password, name, tools, log })
}

async function main() {
  const { values } = parseArgs({
    options: {
      server: { type: 'string', default: process.env.OPS_SERVER ?? process.env.AGENT_SERVER ?? 'http://127.0.0.1:8090' },
      user: { type: 'string', default: process.env.OPS_USER ?? process.env.AGENT_USER },
      name: { type: 'string', default: process.env.OPS_NODE_NAME ?? process.env.AGENT_NAME ?? 'bt-ops' },
      allowlist: { type: 'string', default: process.env.OPS_ALLOWLIST ?? DEFAULT_ALLOWLIST_PATH },
      'nginx-dir': { type: 'string', default: process.env.OPS_NGINX_DIR ?? DEFAULT_NGINX_CONF_DIR },
      'cert-dir': { type: 'string', default: process.env.OPS_CERT_DIR ?? DEFAULT_CERT_DIR },
      'no-sudo': { type: 'boolean', default: process.env.OPS_NO_SUDO === '1' },
    },
  })

  const password = process.env.OPS_PASSWORD ?? process.env.AGENT_PASSWORD
  if (!values.user || !values.name || !password) {
    console.error(
      '用法：AGENT_PASSWORD=<密码> node agent/ops/node.js --server <http://主机:端口> --user <管理员账号> [--name bt-ops] [--allowlist /opt/lain-ops/allowlist.json]',
    )
    process.exitCode = 1
    return
  }

  const log = (line) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] [ops] ${line}`)
  let module
  for (;;) {
    try {
      module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', values.server)))
      const agent = await startOpsAgentNode({
        server: values.server,
        module,
        user: values.user,
        password,
        name: values.name,
        allowlistPath: values.allowlist,
        nginxConfDir: values['nginx-dir'],
        certDir: values['cert-dir'],
        useSudo: !values['no-sudo'],
        log,
      })
      log(
        `运维节点 ${values.name} 已接入：覆盖网络地址 ${agent.lease.ip}，所有者 ${values.user}，白名单 ${values.allowlist}`,
      )
      const shutdown = () => void agent.close().then(() => process.exit(0))
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
      log(`连接已断开（${await agent.closed}），3 秒后重新接入。`)
      agent.node.close()
    } catch (error) {
      log(`接入失败：${error.message}，3 秒后重试。`)
    }
    await new Promise((r) => setTimeout(r, 3000))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
}
