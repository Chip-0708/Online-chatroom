import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createFrameDecoder, encodeFrame } from '../shared/frames.js'

const project = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)

function probe(host, port) {
  return new Promise((done) => {
    const socket = createConnection({ host, port })
    let connected = false
    const decoder = createFrameDecoder()
    function finish(status) {
      socket.destroy()
      done(status)
    }
    socket.setTimeout(800, () => finish(connected ? 'occupied' : 'offline'))
    socket.once('error', () => finish(connected ? 'occupied' : 'offline'))
    socket.once('close', () => finish(connected ? 'occupied' : 'offline'))
    socket.once('connect', () => {
      connected = true
      socket.write(encodeFrame({ type: 'agent:authorize', requestId: 'local-launch' }))
    })
    socket.on('data', (chunk) => {
      try {
        for (const event of decoder.push(chunk)) {
          if (event.type === 'response' && event.requestId === 'local-launch') {
            finish(event.code === 'LOGIN_REQUIRED' ? 'ready' : 'occupied')
          }
        }
      } catch {
        finish('occupied')
      }
    })
  })
}

async function detach(command, args, options) {
  const child = spawn(command, args, { cwd: project, detached: true, ...options })
  await new Promise((done, fail) => {
    child.once('spawn', done)
    child.once('error', fail)
  })
  child.unref()
}

async function startServer() {
  mkdirSync(resolve(project, 'data'), { recursive: true })
  const out = openSync(resolve(project, 'data/server.stdout.log'), 'a')
  try {
    const err = openSync(resolve(project, 'data/server.stderr.log'), 'a')
    try {
      await detach(process.execPath, ['server/index.js'], { windowsHide: true, stdio: ['ignore', out, err] })
    } finally {
      closeSync(err)
    }
  } finally {
    closeSync(out)
  }
}

async function main() {
  const config = resolve(project, '.env')
  if (existsSync(config)) process.loadEnvFile(config)
  const probeHost = '127.0.0.1'
  process.env.CHAT_TRANSPORT = 'loopback'
  process.env.CHAT_DB ??= resolve(project, 'data/agent-local.sqlite')
  const port = Number(process.env.CHAT_PORT ?? 7000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CHAT_PORT 须为 1–65535 的整数。')
  if (!existsSync(resolve(project, 'dist/index.html'))) throw new Error('请先运行 npm.cmd ci 和 npm.cmd run build。')
  const electron = require('electron')
  let status = await probe(probeHost, port)
  if (status === 'offline') {
    await startServer()
    for (let attempt = 0; attempt < 25 && status === 'offline'; attempt += 1) {
      await delay(200)
      status = await probe(probeHost, port)
    }
  }
  if (status === 'occupied') throw new Error(`端口 ${port} 上运行的服务未响应 AI 聊天协议。请更换 CHAT_PORT 或先关闭原服务。`)
  if (status === 'offline') throw new Error('服务端未成功启动，请查看 data/server.stderr.log。')
  const clientEnv = { ...process.env, CHAT_PORT: String(port) }
  const credentialNames = new Set(['DS-KEY', 'DEEPSEEK_API_KEY', 'GLM_API_KEY', 'ZHIPU_API_KEY', 'ARK_API_KEY', 'DOUBAO_API_KEY'])
  for (const name of Object.keys(clientEnv)) {
    if (credentialNames.has(name.toUpperCase())) delete clientEnv[name]
  }
  await detach(electron, [project], { env: clientEnv, stdio: 'ignore' })
  console.log(`本机 Agent 测试版已启动，服务端 ${probeHost}:${port}`)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
