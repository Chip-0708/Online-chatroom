// 分布式自发现 Agent OS 节点入口。
//
// 启动时自动探测本机生态能力（Tailscale、GitHub、HuggingFace、alphaXiv/arXiv、Slurm/GPU，
// 以及可选附加的 ops 运维工具），把探测到的 capabilities、meta 与实时指标上报给服务端，
// 接入覆盖网络成为 Agent OS 分布式节点。
//
// 用法：
//   AGENT_PASSWORD=<密码> node agent/ecosystem/node.js \
//     --server https://lain.candlest.cc \
//     --user <账号> \
//     --name h100-cluster \
//     [--role gpu-cluster] [--region guian] [--with-ops]

import { execFile } from 'node:child_process'
import { arch, hostname, platform, release } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { collectDefaultMetrics, startAgentNode } from '../node.js'
import { createOpsTools, DEFAULT_ALLOWLIST_PATH } from '../ops/tools.js'
import { autoDiscoverTools } from './tools.js'

const execFileAsync = promisify(execFile)

async function probeHostMeta({ role = 'ecosystem', region = null } = {}) {
  const meta = {
    host: hostname(),
    os: `${platform()} ${release()}`,
    arch: arch(),
    role,
  }
  if (region) meta.region = region

  try {
    const { stdout } = await execFileAsync('tailscale', ['ip', '-4'], { timeout: 2500 })
    const ip = stdout.trim().split(/\r?\n/)[0]?.trim()
    if (ip) meta.tailscaleIp = ip
  } catch {
    // 非 Tailscale 环境忽略
  }

  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader'],
      { timeout: 2500 },
    )
    const gpus = stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (gpus.length) meta.gpus = gpus.slice(0, 16)
  } catch {
    // 无 GPU 环境忽略
  }

  return meta
}

async function probeLiveMetrics() {
  const base = collectDefaultMetrics()
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'],
      { timeout: 2000 },
    )
    const utils = stdout.trim().split(/\r?\n/).map((v) => Number(v.trim())).filter((n) => Number.isFinite(n))
    if (utils.length) {
      base.gpuUtil = Number((utils.reduce((a, b) => a + b, 0) / utils.length).toFixed(1))
    }
  } catch {
    // 无 GPU 时不填充 gpuUtil
  }
  return base
}

export async function startEcosystemAgentNode({
  server,
  module,
  user,
  password,
  name,
  role = 'ecosystem',
  region = null,
  withOps = false,
  opsOptions = {},
  extraCapabilities = [],
  meta,
  heartbeatMs = 15_000,
  discoverOptions = {},
  log = () => {},
}) {
  const discovered = await autoDiscoverTools(discoverOptions)
  const tools = [...discovered.tools]
  const capabilities = new Set([...discovered.capabilities, ...extraCapabilities])

  if (withOps) {
    const opsTools = await createOpsTools(opsOptions)
    const existing = new Set(tools.map((t) => t.name))
    for (const tool of opsTools) {
      if (!existing.has(tool.name)) tools.push(tool)
    }
    capabilities.add('ops')
  }

  const hostMeta = await probeHostMeta({ role, region })
  const mergedMeta = { ...hostMeta, ...(meta ?? {}) }

  return startAgentNode({
    server,
    module,
    user,
    password,
    name,
    tools,
    capabilities: [...capabilities],
    meta: mergedMeta,
    heartbeatMs,
    getMetrics: probeLiveMetrics,
    log,
  })
}

async function main() {
  const { values } = parseArgs({
    options: {
      server: { type: 'string', default: process.env.AGENT_SERVER ?? 'http://127.0.0.1:8080' },
      user: { type: 'string', default: process.env.AGENT_USER },
      name: { type: 'string', default: process.env.AGENT_NAME ?? hostname() },
      role: { type: 'string', default: process.env.AGENT_ROLE ?? 'ecosystem' },
      region: { type: 'string', default: process.env.AGENT_REGION ?? '' },
      'with-ops': { type: 'boolean', default: process.env.AGENT_WITH_OPS === '1' },
      allowlist: { type: 'string', default: process.env.OPS_ALLOWLIST ?? DEFAULT_ALLOWLIST_PATH },
      'enable-slurm': { type: 'boolean', default: process.env.AGENT_ENABLE_SLURM === '1' },
    },
  })

  const password = process.env.AGENT_PASSWORD
  if (!values.user || !values.name || !password) {
    console.error(
      '用法：AGENT_PASSWORD=<密码> node agent/ecosystem/node.js --server <http://主机:端口> --user <账号> [--name <节点名>] [--role <角色>] [--region <区域>] [--with-ops] [--enable-slurm]',
    )
    process.exitCode = 1
    return
  }

  const log = (line) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] [ecosystem] ${line}`)
  let module
  for (;;) {
    try {
      module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', values.server)))
      const agent = await startEcosystemAgentNode({
        server: values.server,
        module,
        user: values.user,
        password,
        name: values.name,
        role: values.role,
        region: values.region || null,
        withOps: values['with-ops'],
        opsOptions: { allowlistPath: values.allowlist },
        discoverOptions: values['enable-slurm'] ? { enableSlurm: true } : {},
        log,
      })
      log(
        `自发现节点 ${values.name} 已接入：覆盖网络地址 ${agent.lease.ip}，能力 [${agent.info.capabilities.join(', ')}]，工具 ${agent.info.tools.length} 个`,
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
