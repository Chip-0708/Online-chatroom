import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { test } from 'node:test'
import { AI_CHARACTERS, GROUP_HELPER, MUTSUMI, SPARK } from '../shared/ai.js'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'
import { openAccounts } from '../server/accounts.js'
import { PERSONAS } from '../server/agents/personas.js'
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

async function setup(t, models = createModels({ env: {} }), options = {}) {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const chat = createChat(accounts, models, options)
  const people = {}
  async function join(name) {
    const session = fakeSession()
    await chat.handle(session, { type: 'register', payload: { name, password } })
    const user = await chat.handle(session, { type: 'login', payload: { name, password } })
    people[name] = { session, user }
    return people[name]
  }
  const send = (person, to, text, assistantProvider = 'demo', replyToId) => chat.handle(person.session, { type: 'send', payload: { to, text, assistantProvider, replyToId } })
  return { chat, people, join, send }
}

const agentDone = (event) => event.type === 'ai:agent' && ['done', 'error', 'cancelled'].includes(event.status)

test('AI_CHARACTERS 与 PERSONAS 包含全部人设且均带 icon', () => {
  assert.deepEqual(AI_CHARACTERS.map((item) => item.id), [MUTSUMI.id, GROUP_HELPER.id, SPARK.id])
  assert.deepEqual(PERSONAS.map((item) => item.id), AI_CHARACTERS.map((item) => item.id))
  for (const item of AI_CHARACTERS) {
    assert.equal(item.bot, true)
    assert.ok(typeof item.icon === 'string' && item.icon.length > 0)
  }
})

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
  assert.equal(run.characterId, MUTSUMI.id)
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
    assert.equal(reply.message.sender.icon, MUTSUMI.icon)
    assert.match(reply.message.text, /待办/)
    assert.match(reply.message.text, /1 条没授权/)
  }
})

test('群聊中 @群聊助手 与 @若叶睦 走同一运行时，回复均为正式消息且不发送 ai:assistant 气泡', async (t) => {
  const { chat, join, send } = await setup(t)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const carol = await join('Carol')
  await chat.handle(alice.session, { type: 'ai:consent', payload: { granted: true } })

  await send(alice, null, '我们需要在周六前完成联调')
  await send(carol, null, 'Carol 未授权发言')

  // 1) @群聊助手
  await send(bob, null, '@群聊助手 总结刚才的讨论并整理待办')
  const helperRuns = await Promise.all([alice, bob, carol].map((person) => person.session.waitFor((event) => agentDone(event) && event.characterId === GROUP_HELPER.id)))
  for (const run of helperRuns) assert.equal(run.status, 'done', run.error)
  const [helperRun] = helperRuns
  assert.equal(helperRun.steps[0].name, 'read_chat_history')
  assert.equal(helperRun.steps[0].result.hidden, 1)
  assert.equal(JSON.stringify(helperRun.steps).includes('Carol 未授权发言'), false)
  assert.ok(helperRun.steps.some((step) => step.name === 'post_message' && step.status === 'ok'))

  for (const person of [alice, bob, carol]) {
    const msg = await person.session.waitFor((event) => event.type === 'message' && event.message.sender.id === GROUP_HELPER.id)
    assert.equal(msg.message.conversationId, PUBLIC_CONVERSATION)
    assert.equal(msg.message.agentRunId, helperRun.runId)
    assert.equal(msg.message.sender.bot, true)
    assert.equal(msg.message.sender.icon, GROUP_HELPER.icon)
    assert.equal(person.session.events.some((event) => event.type === 'ai:assistant'), false)
  }

  // 2) @若叶睦
  await send(alice, null, '@若叶睦 总结一下群聊')
  const mutsumiRun = await alice.session.waitFor((event) => agentDone(event) && event.characterId === MUTSUMI.id)
  assert.equal(mutsumiRun.status, 'done', mutsumiRun.error)
  assert.equal(mutsumiRun.steps[0].name, 'read_chat_history')
  assert.equal(mutsumiRun.steps[0].result.hidden, 2)
  const mutsumiMsg = await alice.session.waitFor((event) => event.type === 'message' && event.message.sender.id === MUTSUMI.id)
  assert.equal(mutsumiMsg.message.agentRunId, mutsumiRun.runId)
  assert.equal(mutsumiMsg.message.sender.icon, MUTSUMI.icon)
})

test('未授权成员的发言对所有人设都不可见（若叶睦、群聊助手、小火人）', async (t) => {
  const { chat, join, send } = await setup(t)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const carol = await join('Carol')
  // 只有 Alice 授权，Bob 和 Carol 均未授权
  await chat.handle(alice.session, { type: 'ai:consent', payload: { granted: true } })

  // 公共群聊中 Carol 未授权发言
  await send(alice, null, 'Alice 的公开消息')
  await send(carol, null, 'SECRET_PUBLIC_CAROL')

  // 若叶睦读取公共群聊：看不到 Carol 的未授权发言
  await send(alice, null, '@若叶睦 总结群聊')
  const mutsumiRun = await alice.session.waitFor((event) => agentDone(event) && event.characterId === MUTSUMI.id)
  assert.equal(mutsumiRun.steps[0].result.hidden, 1)
  assert.equal(JSON.stringify(mutsumiRun.steps).includes('SECRET_PUBLIC_CAROL'), false)

  // 群聊助手读取公共群聊：同样看不到 Carol 的未授权发言
  await send(bob, null, '@群聊助手 总结群聊')
  const helperRun = await bob.session.waitFor((event) => agentDone(event) && event.characterId === GROUP_HELPER.id)
  assert.equal(helperRun.steps[0].result.hidden, 1)
  assert.equal(JSON.stringify(helperRun.steps).includes('SECRET_PUBLIC_CAROL'), false)

  // 真人私聊中 Carol（未授权）与 Alice（已授权）：Alice @小火人，小火人看不到 Carol 的未授权发言
  await send(carol, alice.user.id, 'SECRET_PRIVATE_CAROL')
  await send(alice, carol.user.id, 'Alice 的私聊消息')
  await send(alice, carol.user.id, '@小火人 接个梗')
  const sparkRun = await alice.session.waitFor((event) => agentDone(event) && event.characterId === SPARK.id)
  assert.equal(sparkRun.status, 'done', sparkRun.error)
  assert.equal(sparkRun.steps[0].name, 'read_chat_history')
  assert.equal(sparkRun.steps[0].result.hidden, 1)
  assert.deepEqual(sparkRun.steps[0].result.messages.map((item) => item.from), ['Alice'])
  assert.equal(JSON.stringify(sparkRun.steps).includes('SECRET_PRIVATE_CAROL'), false)

  // 小火人回复也是正式消息，且只发给私聊双方，不发给 Bob，也不发送 ai:assistant
  const sparkMsg = await alice.session.waitFor((event) => event.type === 'message' && event.message.sender.id === SPARK.id)
  assert.equal(sparkMsg.message.conversationId, privateConversationId(alice.user.id, carol.user.id))
  assert.equal(sparkMsg.message.agentRunId, sparkRun.runId)
  assert.equal(sparkMsg.message.sender.icon, SPARK.icon)
  assert.equal(bob.session.events.some((event) => event.type === 'message' && event.message.sender.id === SPARK.id), false)
  assert.equal(alice.session.events.some((event) => event.type === 'ai:assistant'), false)
})

test('工具白名单生效：群聊助手与小火人不能调用 call_node_tool 或未授权工具', async (t) => {
  const requests = []
  const script = [
    { content: '', toolCalls: [{ id: 'bad_node', name: 'call_node_tool', arguments: '{"node":"srv","tool":"system_status"}' }] },
    { content: '', toolCalls: [{ id: 'ok_post', name: 'post_message', arguments: '{"text":"无法访问节点。"}' }] },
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

  await send(alice, null, '@群聊助手 看看我的服务器状态', 'mock')
  const run = await alice.session.waitFor((event) => agentDone(event) && event.characterId === GROUP_HELPER.id)
  assert.equal(run.status, 'done')
  // 传给模型的工具定义中不含 list_nodes 和 call_node_tool
  const offeredTools = requests[0].tools.map((tool) => tool.function.name)
  assert.deepEqual(offeredTools, ['read_chat_history', 'create_todo', 'list_todos', 'search_public_sources', 'post_message'])
  assert.equal(offeredTools.includes('call_node_tool'), false)
  assert.equal(offeredTools.includes('list_nodes'), false)
  // 即使模型强行发出 call_node_tool，运行时也会按白名单拦截并记录为 error
  assert.deepEqual(run.steps.map((step) => [step.name, step.status]), [
    ['call_node_tool', 'error'],
    ['post_message', 'ok'],
  ])
  assert.match(run.steps[0].error, /无权调用工具/)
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
  assert.equal(reply.message.sender.icon, MUTSUMI.icon)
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
  await send(alice, null, '@若叶睦 有一条必须经工具读取的历史', 'unavailable')
  await send(alice, null, '@若叶睦 看看大家说了什么', 'mock')
  const run = await alice.session.waitFor((event) => agentDone(event) && event.status === 'done')
  assert.equal(run.status, 'done')
  assert.deepEqual(run.steps.map((step) => [step.name, step.status, step.origin]), [
    ['read_chat_history', 'ok', 'model'],
    ['delete_everything', 'error', 'model'],
    ['create_todo', 'error', 'model'],
    ['post_message', 'ok', 'server'],
  ])
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['read_chat_history', 'create_todo', 'list_todos', 'search_public_sources', 'list_nodes', 'discover_nodes', 'call_node_tool', 'post_message'])
  assert.match(requests[0].messages[0].content, /若叶睦/)
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /必须经工具读取的历史/)
  assert.match(requests[2].messages.find((message) => message.tool_call_id === 'a').content, /必须经工具读取的历史/)
  const toolMessages = requests[2].messages.filter((message) => message.role === 'tool')
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ['a', 'b', 'c'])
  const reply = await alice.session.waitFor((event) => event.type === 'message' && event.message.sender.id === MUTSUMI.id)
  assert.equal(reply.message.text, '……整理好了。')
})

test('私聊进行中发起人离线会取消模型请求；未配置模型时只提示本人（通过 ai:agent error 而非 ai:assistant）', async (t) => {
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
  const errEvent = await bob.session.waitFor((event) => event.type === 'ai:agent' && event.status === 'error')
  assert.match(errEvent.error, /尚未配置/)
  assert.equal(bob.session.events.some((event) => event.type === 'ai:assistant'), false)
  assert.equal(alice.session.events.some((event) => event.type === 'ai:agent' || event.type === 'ai:assistant'), false)

  await send(alice, MUTSUMI.id, '在吗', 'mock')
  await alice.session.waitFor((event) => event.type === 'ai:agent' && event.status === 'running')
  alice.session.open = false
  chat.disconnect(alice.session)
  assert.equal(seenSignal.aborted, true)
})

test('触发范围隔离与私聊 @小火人 离线取消：公开不触发 @小火人，私聊不触发 @群聊助手', async (t) => {
  let seenSignal
  const models = {
    catalog: [{ id: 'mock', name: '模拟云端', model: 'mock-1', available: true }],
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

  // 不匹配会话的 @ 不触发任何运行
  await send(alice, null, '@小火人 不匹配公共会话', 'mock')
  await send(alice, bob.user.id, '@群聊助手 不匹配私聊会话', 'mock')
  assert.equal(seenSignal, undefined)
  assert.equal(alice.session.events.some((event) => event.type === 'ai:agent'), false)

  // 私聊 @小火人 进行中，一方离线会取消模型请求并广播 cancelled
  await send(bob, alice.user.id, '@小火人 稍等', 'mock')
  await alice.session.waitFor((event) => event.type === 'ai:agent' && event.characterId === SPARK.id && event.status === 'running')
  bob.session.open = false
  chat.disconnect(bob.session)
  assert.equal(seenSignal.aborted, true)
  const cancelled = await alice.session.waitFor((event) => event.type === 'ai:agent' && event.characterId === SPARK.id && event.status === 'cancelled')
  assert.equal(cancelled.status, 'cancelled')
})


test('不同群成员可以回复同一个 Agent 并延续它的答复', async (t) => {
  const prompts = []
  const models = {
    defaultAssistant: 'openai',
    catalog: [{ id: 'openai', name: 'OpenAI', model: 'test', available: true }],
    async chat(id, { messages }) {
      prompts.push(structuredClone(messages))
      const history = messages.find((entry) => entry.role === 'tool')
      if (history) return { content: '群聊回复', toolCalls: [] }
      return { content: '', toolCalls: [{ id: 'read', name: 'read_chat_history', arguments: '{"limit":1}' }] }
    },
  }
  const { join, send } = await setup(t, models)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const carol = await join('Carol')
  await send(alice, null, '@群聊助手 帮我检查计划', 'openai')
  const first = await alice.session.waitFor((event) => agentDone(event) && event.requestedBy === 'Alice')
  assert.equal(first.status, 'done')
  const answer = await bob.session.waitFor((event) => event.type === 'message' && event.message.messageId === first.messageId)
  const initialQuestion = alice.session.events.find((event) => event.type === 'message' && event.message.sender.id === alice.user.id)
  assert.equal(answer.message.replyToId, initialQuestion.message.messageId)

  await send(alice, null, '成员的另一个未授权话题', 'openai')
  await send(carol, null, '另一个未授权话题', 'openai')
  await send(bob, null, '再解释一步', 'openai', first.messageId)
  const followup = await carol.session.waitFor((event) => agentDone(event) && event.requestedBy === 'Bob')
  const question = await alice.session.waitFor((event) => event.type === 'message' && event.message.text === '再解释一步')
  const secondAnswer = await carol.session.waitFor((event) => event.type === 'message' && event.message.messageId === followup.messageId)
  assert.equal(followup.characterId, GROUP_HELPER.id)
  assert.equal(question.message.replyToId, first.messageId)
  assert.equal(secondAnswer.message.replyToId, question.message.messageId)
  assert.equal(followup.steps[0].result.repliedTo.text, answer.message.text)
  const modelHistory = JSON.parse(prompts.at(-1).find((entry) => entry.role === 'tool').content)
  assert.equal(modelHistory.repliedTo.text, answer.message.text)
  assert.doesNotMatch(JSON.stringify(prompts), /未授权话题/)
})

test('服务端只接受当前会话内的消息引用', async (t) => {
  const { join, send } = await setup(t)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const carol = await join('Carol')
  await send(alice, bob.user.id, '私聊内容')
  const original = await bob.session.waitFor((event) => event.type === 'message' && event.message.text === '私聊内容')
  const replyTo = original.message.messageId
  for (const [sender, recipient] of [[alice, null], [bob, carol.user.id], [carol, alice.user.id]]) {
    await assert.rejects(send(sender, recipient, '跨会话引用', 'demo', replyTo), { code: 'INVALID_REPLY' })
  }
  await assert.rejects(send(bob, alice.user.id, '不存在的引用', 'demo', 'missing'), { code: 'INVALID_REPLY' })
  await send(bob, alice.user.id, '在私聊原地回复', 'demo', replyTo)
  const reply = await alice.session.waitFor((event) => event.type === 'message' && event.message.text === '在私聊原地回复')
  assert.equal(reply.message.replyToId, replyTo)
  assert.equal(carol.session.events.some((event) => event.type === 'message'), false)
})

test('Oh My Pi 复用群聊授权、真实待办和正式消息写入口', async (t) => {
  const models = {
    defaultAssistant: 'omp-test',
    catalog: [{ id: 'omp-test', name: '测试模型', model: 'fixture', available: true }],
    async runAgent(id, { system, input, tools, invoke }) {
      assert.equal(id, 'omp-test')
      assert.match(system, /群聊助手/)
      assert.match(input, /创建待办/)
      assert.ok(tools.every((tool) => tool.function.name !== 'call_node_tool'))
      const history = await invoke({ id: 'history', name: 'read_chat_history', args: {} })
      assert.equal(history.isError, false)
      assert.equal(history.value.hidden, 1)
      assert.deepEqual(history.value.messages.map((message) => message.from), ['Alice'])
      const todo = await invoke({ id: 'todo', name: 'create_todo', args: { items: [{ task: '完成联调' }] } })
      assert.equal(todo.value.created[0].task, '完成联调')
      const posted = await invoke({ id: 'post', name: 'post_message', args: { text: '已创建待办' } })
      assert.equal(posted.terminal, true)
      return ''
    },
  }
  const { join, send } = await setup(t, models)
  const alice = await join('Alice')
  const bob = await join('Bob')
  await send(alice, null, '我负责联调')
  await send(bob, null, '未授权内容')
  await send(alice, null, '@群聊助手 创建待办', 'omp-test')
  const run = await bob.session.waitFor(agentDone)
  assert.equal(run.status, 'done', run.error)
  assert.equal(run.engine, 'omp')
  assert.deepEqual(run.steps.map((step) => step.name), ['read_chat_history', 'create_todo', 'post_message'])
  assert.equal(bob.session.events.find((event) => event.message?.messageId === run.messageId).message.text, '已创建待办')
})

test('多名群成员请求同一个 Agent 时按提交顺序执行，离线成员的待处理请求取消', async (t) => {
  const first = Promise.withResolvers()
  const calls = []
  const models = {
    defaultAssistant: 'queued-model',
    catalog: [{ id: 'queued-model', name: '测试模型', model: 'fixture', available: true }],
    async runAgent(id, { input, invoke }) {
      calls.push(input)
      if (input.startsWith('Alice')) {
        await first.promise
        const result = await invoke({ id: 'history', name: 'read_chat_history', args: {} })
        assert.ok(result.value.messages.every((message) => !message.text.includes('稍后发送')))
        throw new Error('首次请求失败')
      }
      return '第二个请求完成。'
    },
  }
  const { chat, join, send } = await setup(t, models)
  const alice = await join('Alice')
  const bob = await join('Bob')
  const carol = await join('Carol')
  await chat.handle(bob.session, { type: 'ai:consent', payload: { granted: true } })
  const post = (person, text) => send(person, null, text, 'queued-model')
  await post(alice, '@群聊助手 第一问')
  await post(bob, '@群聊助手 第二问，稍后发送')
  await post(carol, '@群聊助手 第三问')
  try {
    const observed = alice.session.events.filter((event) => event.type === 'ai:agent').map(({ requestedBy, status }) => [requestedBy, status])
    assert.deepEqual(observed, [['Alice', 'running'], ['Bob', 'queued'], ['Carol', 'queued']])
    assert.equal(calls.length, 1)
    carol.session.open = false
    chat.disconnect(carol.session)
    assert.equal(alice.session.events.at(-2).status, 'cancelled')
  } finally {
    first.resolve()
  }
  const terminal = await alice.session.waitFor((event) => event.type === 'ai:agent' && event.requestedBy === 'Bob' && event.status === 'done')
  assert.equal(calls.length, 2)
  assert.ok(calls[1].startsWith('Bob'))
  const ordered = alice.session.events.filter((event) => event.type === 'ai:agent')
  const startIndex = ordered.findIndex((event) => event.runId === terminal.runId && event.status === 'running')
  const firstError = ordered.findIndex((event) => event.requestedBy === 'Alice' && event.status === 'error')
  assert.ok(firstError >= 0 && startIndex > firstError)
})


test('Oh My Pi 可检索公开仓库，工具回执携带真实来源和所用查询', async (t) => {
  const requests = []
  const models = {
    defaultAssistant: 'omp-test',
    catalog: [{ id: 'omp-test', name: '测试模型', model: 'fixture', available: true }],
    async runAgent(_id, { tools, invoke }) {
      assert.ok(tools.some((tool) => tool.function.name === 'search_public_sources'))
      const refused = await invoke({ id: 'wrong', name: 'search_public_sources', args: { source: 'unknown', query: 'no query' } })
      assert.equal(refused.isError, true)
      const search = await invoke({ id: 'search', name: 'search_public_sources', args: { source: 'github', query: 'topic:instant-messaging Rust' } })
      assert.equal(search.value.results[0].url, 'https://github.com/demo/im')
      assert.equal(search.value.query, 'topic:instant-messaging Rust')
      return '找到了 https://github.com/demo/im'
    },
  }
  const { join, send } = await setup(t, models, { async retrievalFetch(url, options) {
    requests.push({ url: new URL(url), headers: options.headers })
    return Response.json({ items: [{ full_name: 'demo/im', description: 'IM implementation', html_url: 'https://github.com/demo/im' }] })
  } })
  const alice = await join('Alice')
  await send(alice, null, '@群聊助手 找一些公开的 Rust IM 仓库', 'omp-test')
  const run = await alice.session.waitFor(agentDone)
  assert.equal(run.status, 'done', run.error)
  assert.equal(run.steps[1].name, 'search_public_sources')
  assert.equal(run.steps[1].result.results[0].title, 'demo/im')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url.hostname, 'api.github.com')
  assert.equal(requests[0].headers.Authorization, undefined)
})
