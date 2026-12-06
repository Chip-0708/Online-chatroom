import { randomUUID } from 'node:crypto'
import { startAgentNode } from '../agent/node.js'
import { createConfirmationStore } from '../agent/ops/tools.js'
import { createModels } from '../server/ai-models.js'
import { startServer } from '../server/index.js'
import { createChatClient } from '../shared/chat-client.js'
import { loadRustack } from '../shared/overlay/load-node.js'
import { joinOverlay, RELAY_PATH } from '../shared/overlay/websocket.js'

const host = '127.0.0.1'
const httpPort = Number(process.env.COURSE_PORT ?? 8080)
const password = process.env.COURSE_PASSWORD ?? randomUUID()
const toolName = 'update_demo_service'
const nodeName = 'demo-lab'
const target = '课程演示服务'
const models = createModels({ env: {} })
const defaultChat = models.chat
models.chat = (id, options) => {
  const message = options.messages.at(-1)
  const offered = options.tools?.some((tool) => tool.function.name === 'call_node_tool')
  if (id === 'demo' && offered && message?.role === 'user' && /更新演示服务\s*$/.test(message.content)) {
    return {
      content: '',
      toolCalls: [{
        id: randomUUID(),
        name: 'call_node_tool',
        arguments: JSON.stringify({ node: nodeName, tool: toolName, arguments: { target } }),
      }],
    }
  }
  return defaultChat(id, options)
}

const server = await startServer({ host, httpPort, models })
let agent
let registrationNode
try {
  const module = await loadRustack()
  const url = new URL(RELAY_PATH, server.url)
  url.protocol = 'ws:'
  const registration = await joinOverlay(module, url.href, { label: 'course-setup' })
  registrationNode = registration.node
  const client = createChatClient({ connect: () => registration.node.connect(registration.lease.server, registration.lease.chatPort) })
  for (const name of ['Alice', 'Bob', 'Carol']) {
    const result = await client.request('register', { name, password })
    if (!result.ok) throw new Error(`无法注册演示账号 ${name}。`)
  }
  await client.disconnect()
  registrationNode.close()
  registrationNode = null

  const confirmations = createConfirmationStore()
  let revision = 0
  agent = await startAgentNode({
    server: server.url,
    module,
    user: 'Alice',
    password,
    name: nodeName,
    tools: [{
      name: toolName,
      description: '更新隔离演示节点内存中的服务版本。',
      inputSchema: { type: 'object', properties: { target: { const: target }, token: { type: 'string' } }, required: ['target'] },
      async run({ target: requestedTarget, token }) {
        if (requestedTarget !== target) throw new Error('演示服务名称无效。')
        const args = { target }
        if (!token) return confirmations.issue(toolName, args, `确认更新 ${target}`)
        confirmations.verifyAndConsume(token, toolName, args)
        return { target, revision: ++revision, state: '已更新' }
      },
    }],
  })
} catch (error) {
  registrationNode?.close()
  await server.close()
  throw error
}

console.log(`课程演示 ${server.url}`)
console.log('演示账号 Alice / Bob / Carol')
if (!process.env.COURSE_PASSWORD) console.log(`本次临时演示口令 ${password}`)

let closing
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    closing ??= agent.close().finally(() => server.close())
  })
}
