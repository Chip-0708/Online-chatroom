import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createBashTools } from './tools.js'
import { maintainConnection, startAgentNode } from '../node.js'

const { values } = parseArgs({ options: {
  name: { type: 'string', default: process.env.AGENT_NAME ?? 'bash-workbench' },
  directory: { type: 'string', default: process.env.AGENT_BASH_TASKS },
  sandbox: { type: 'string', default: process.env.AGENT_BASH_SANDBOX ?? '/usr/bin/bwrap' },
} })
const { AGENT_SERVER: server, AGENT_USER: user, AGENT_PASSWORD: password } = process.env
if (!server || !user || !password || !values.directory) {
  throw new Error('请配置节点连接参数与 AGENT_BASH_TASKS。')
}
const log = (line) => console.log(`[${values.name}] ${line}`)
const tools = await createBashTools({ directory: resolve(values.directory), sandbox: resolve(values.sandbox) })
let module
await maintainConnection(async () => {
  module ??= await WebAssembly.compileStreaming(fetch(new URL('/rustack.wasm', server)))
  const node = await startAgentNode({ server, module, user, password, name: values.name, tools, capabilities: ['bash'], log })
  log(`已接入 Rustack · ${node.lease.ip}`)
  return node
}, log)
