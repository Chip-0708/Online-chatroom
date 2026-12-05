import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { test } from 'node:test'
import { MUTSUMI } from '../shared/ai.js'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'
import { openAccounts } from '../server/accounts.js'
import { createChat } from '../server/chat.js'
import { createModels } from '../server/ai-models.js'

const password = 'course-test-1'

function fakeSession() {
  const notifications = new EventEmitter()
  const session = {
    user: null,
    open: true,
    events: [],
    isOpen: () => session.open,
    send(event) {
      if (!session.open) return
      session.events.push(event)
      notifications.emit('event', event)
    },
    async waitFor(matches, from = 0) {
      const previous = session.events.slice(from).find(matches)
      if (previous) return previous
      for await (const [event] of on(notifications, 'event', { signal: AbortSignal.timeout(4000) })) {
        if (matches(event)) return event
      }
    },
  }
  return session
}

async function setup(t, models = createModels({ env: {} })) {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const logLines = []
  const chat = createChat(accounts, models)
  const people = {}
  async function join(name) {
    const session = fakeSession()
    await chat.handle(session, { type: 'register', payload: { name, password } })
    const user = await chat.handle(session, { type: 'login', payload: { name, password } })
    people[name] = { session, user }
    return people[name]
  }
  const send = (person, to, text, assistantProvider = 'demo') => chat.handle(person.session, { type: 'send', payload: { to, text, assistantProvider } })
  return { chat, people, join, send, logLines }
}

const agentDone = (event) => event.type === 'ai:agent' && ['done', 'error', 'cancelled'].includes(event.status)

test('群聊 @若叶睦：只读取授权成员的发言，生成待办并回复聊天室', async (t) => {
  const { chat, join, send } = await setup(t)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const carol = await join('Carol')
  await chat.handle(alice.session, { type: 'ai:consent', payload: { granted: true } })
  const consent = await chat.handle(bob.session, { type: 'ai:consent', payload: { granted: true } })
  assert.deepEqual(new Set(consent.userIds), new Set([alice.user.id, bob.user.id]))
  assert.ok(carol.session.events.some((event) => event.type === 'ai:consent' && event.userIds.length === 2))

  await send(alice, null, '周五之前要提交实验报告')
  await send(bob, null, '我负责录屏，明天完成')
  await send(carol, null, 'Carol 的私人想法')
  await send(alice, null, '@若叶睦 总结一下刚才的待办')

  const runs = await Promise.all([alice, bob, carol].map((person) => person.session.waitFor(agentDone)))
  for (const run of runs) assert.equal(run.status, 'done', run.error)
  const [run] = runs
  assert.deepEqual(run.steps.map((step) => step.name), ['read_chat_history', 'create_todo', 'post_message'])
  assert.ok(run.steps.every((step) => step.status === 'ok' && step.origin === 'model'))
  const history = run.steps[0].result
  assert.equal(history.hidden, 1)
  assert.deepEqual(history.messages.map((item) => item.from), ['Alice', 'Bob'])
  assert.equal(JSON.stringify(run.steps).includes('私人想法'), false)
  assert.equal(run.steps[1].result.created.length, 2)

  for (const person of [alice, bob, carol]) {
    const reply = await person.session.waitFor((event) => event.type === 'message' && event.message.sender.id === MUTSUMI.id)
    assert.equal(reply.message.conversationId, PUBLIC_CONVERSATION)
    assert.equal(reply.message.agentRunId, run.runId)
    assert.match(reply.message.text, /待办/)
    assert.match(reply.message.text, /1 条没授权/)
  }
})

test('私聊若叶睦：消息与回复只发给本人，带记忆和工具记录', async (t) => {
  const { join, send } = await setup(t)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const conversationId = privateConversationId(alice.user.id, MUTSUMI.id)

  await send(alice, MUTSUMI.id, '你喜欢什么')
  const reply = await alice.session.waitFor((event) => event.type === 'message' && event.message.sender.id === MUTSUMI.id)
  assert.equal(reply.message.conversationId, conversationId)
  assert.equal(reply.message.recipient.id, alice.user.id)
  assert.match(reply.message.text, /黄瓜/)
  const run = await alice.session.waitFor(agentDone)
  assert.deepEqual(run.steps.map((step) => step.name), ['post_message'])

  await send(alice, MUTSUMI.id, '回顾一下我们聊了什么')
  const second = await alice.session.waitFor((event) => agentDone(event) && event.runId !== run.runId)
  assert.equal(second.steps[0].name, 'read_chat_history')
  assert.deepEqual(second.steps[0].result.messages.map((item) => item.from), ['Alice', '若叶睦'])
  assert.equal(bob.session.events.some((event) => event.type === 'message' || event.type === 'ai:agent'), false)
})

test('看不到请求者登录之前的群聊消息', async (t) => {
  const { join, send } = await setup(t)
  const alice = await join('Alice')
  await send(alice, null, '早先的消息')
  const dave = await join('Dave')
  await send(dave, null, '@若叶睦 总结一下群聊')
  const run = await dave.session.waitFor(agentDone)
  assert.equal(run.steps[0].result.messages.length, 0)
  assert.equal(run.steps[0].result.hidden, 0)
})

test('云端模型：执行多次工具调用，参数错误记录为失败，未调用 post_message 时由服务端代发', async (t) => {
  const requests = []
  const script = [
    { content: '', toolCalls: [{ id: 'a', name: 'read_chat_history', arguments: '{"limit":5}' }, { id: 'b', name: 'delete_everything', arguments: '{}' }] },
    { content: '', toolCalls: [{ id: 'c', name: 'create_todo', arguments: '{not json' }] },
    { content: '……整理好了。', toolCalls: [] },
  ]
  const models = {
    catalog: [{ id: 'mock', name: '模拟云端', model: 'mock-1', available: true }],
    defaultAssistant: 'mock',
    complete: async () => 'unused',
    async chat(provider, { messages, tools }) {
      requests.push({ provider, messages: structuredClone(messages), tools })
      return script[requests.length - 1]
    },
  }
  const { join, send } = await setup(t, models)
  const alice = await join('Alice')
  await send(alice, null, '@若叶睦 看看大家说了什么', 'mock')
  const run = await alice.session.waitFor(agentDone)
  assert.equal(run.status, 'done')
  assert.deepEqual(run.steps.map((step) => [step.name, step.status, step.origin]), [
    ['read_chat_history', 'ok', 'model'],
    ['delete_everything', 'error', 'model'],
    ['create_todo', 'error', 'model'],
    ['post_message', 'ok', 'server'],
  ])
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['read_chat_history', 'create_todo', 'list_todos', 'list_nodes', 'call_node_tool', 'post_message'])
  assert.match(requests[0].messages[0].content, /若叶睦/)
  const toolMessages = requests[2].messages.filter((message) => message.role === 'tool')
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ['a', 'b', 'c'])
  const reply = await alice.session.waitFor((event) => event.type === 'message' && event.message.sender.id === MUTSUMI.id)
  assert.equal(reply.message.text, '……整理好了。')
})

test('私聊进行中发起人离线会取消模型请求；未配置模型时只提示本人', async (t) => {
  let seenSignal
  const models = {
    catalog: [{ id: 'mock', name: '模拟云端', model: 'mock-1', available: true }, { id: 'off', name: '未配置', model: 'x', available: false }],
    defaultAssistant: 'mock',
    complete: async () => 'unused',
    chat(_provider, { signal }) {
      seenSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  }
  const { chat, join, send } = await setup(t, models)
  const alice = await join('Alice')
  const bob = await join('Bob')

  await send(bob, null, '@若叶睦 你好', 'off')
  const notice = await bob.session.waitFor((event) => event.type === 'ai:assistant' && event.privateNotice)
  assert.match(notice.text, /尚未配置/)
  assert.equal(alice.session.events.some((event) => event.type === 'ai:assistant'), false)

  await send(alice, MUTSUMI.id, '在吗', 'mock')
  await alice.session.waitFor((event) => event.type === 'ai:agent' && event.status === 'running')
  alice.session.open = false
  chat.disconnect(alice.session)
  assert.equal(seenSignal.aborted, true)
})
