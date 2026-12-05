import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, on, once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createChatClient } from '../client/tcp.js'
import { createChatServer } from '../server/index.js'
import { createConnection } from '../shared/net.js'
import { MAX_FRAME_BYTES } from '../shared/frames.js'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'

const password = 'course-test-1'

process.env.RUSTACK_SERVER_IP = '10.0.0.2'

function isElevated() {
  if (process.platform === 'win32') {
    try {
      execFileSync('fltmc', { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  return typeof process.getuid === 'function' && process.getuid() === 0
}

// Rustack 网关需要创建 Wintun/TUN；没有权限时整组聊天链路测试跳过。
const skip = isElevated()
  ? false
  : '需要管理员/root：Rustack 网关要创建虚拟网卡'

function openClient(port, ip = '10.0.0.1') {
  const events = []
  const notifications = new EventEmitter()
  const client = createChatClient({
    socketOptions: { ip, target: `10.0.0.2:${port}` },
    requestTimeout: 30_000,
    onEvent(event) {
      events.push(event)
      notifications.emit('event', event)
    },
  })

  return {
    ...client,
    events,
    async waitFor(matches, from = 0) {
      const previous = events.slice(from).find(matches)
      if (previous) return previous
      const signal = AbortSignal.timeout(8000)
      for await (const [event] of on(notifications, 'event', { signal })) {
        if (matches(event)) return event
      }
    },
  }
}

function containsMessage(text) {
  return (event) => event.type === 'message' && event.message.text === text
}

// Windows 上 Wintun 网卡在网关进程退出后还需要一点时间从网络栈消失；
// 固定 IP 重连前等占位地址释放，避免新一轮配置占位地址冲突。
async function waitForPlaceholderGone(address, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const present = Object.values(networkInterfaces())
      .flat()
      .some((item) => item.family === 'IPv4' && item.address === address)
    if (!present) return
    await delay(100)
  }
}

function hasOnlineCount(count) {
  return (event) => event.type === 'presence' && event.users.length === count
}

async function login(client, name) {
  const response = await client.request('login', { name, password })
  assert.equal(response.ok, true, response.message)
  return response.result
}

test('三个 Rustack 客户端完成注册登录、私聊、群聊及异常断线清理', { skip, timeout: 60_000 }, async (t) => {
  const port = 17321
  const server = createChatServer(':memory:')
  t.after(() => server.close())
  await server.listen(port)
  const [alice, bob, carol, duplicate] = ['10.0.0.1', '10.0.0.3', '10.0.0.4', '10.0.0.5'].map(
    (ip) => openClient(port, ip),
  )
  const guests = createConnection({ ip: '10.0.0.7', target: `10.0.0.2:${port}` })
  guests.on('error', () => {})
  const guestClosed = once(guests, 'close')
  t.after(async () => {
    await Promise.all([alice, bob, carol, duplicate].map((client) => client.disconnect()))
    guests.destroy()
  })

  // 直接使用裸 socket 验证服务端封帧拒绝逻辑。
  const invalidHeader = Buffer.alloc(4)
  invalidHeader.writeUInt32BE(MAX_FRAME_BYTES + 1)
  guests.write(invalidHeader)
  await guestClosed

  for (const [client, name] of [[alice, 'Alice'], [bob, 'Bob'], [carol, 'Carol']]) {
    const result = await client.request('register', { name, password })
    assert.equal(result.ok, true, result.message)
  }
  assert.equal((await duplicate.request('register', { name: 'alice', password })).code, 'NAME_TAKEN')
  assert.equal((await duplicate.request('send', { to: null, text: '未登录' })).code, 'LOGIN_REQUIRED')
  assert.equal((await duplicate.request('login', { name: 'Alice', password: 'wrong-password' })).code, 'INVALID_CREDENTIALS')
  const aliceUser = await login(alice, 'Alice')
  const bobUser = await login(bob, 'Bob')
  await login(carol, 'Carol')
  await Promise.all([alice, bob, carol].map((client) => client.waitFor(hasOnlineCount(3))))
  assert.equal((await duplicate.request('login', { name: 'Alice', password })).code, 'DUPLICATE_LOGIN')
  assert.equal((await duplicate.request('invalid', {})).code, 'UNKNOWN_REQUEST')

  const privateText = '只有 Alice 和 Bob 看得到。'
  const privateResponse = await alice.request('send', { to: bobUser.id, text: privateText, sender: 'fake' })
  assert.equal(privateResponse.ok, true)
  const [echo, incoming] = await Promise.all([alice, bob].map((client) => client.waitFor(containsMessage(privateText))))
  assert.deepEqual(echo, incoming)
  assert.deepEqual(incoming.message.sender, aliceUser)
  assert.equal(incoming.message.conversationId, privateConversationId(aliceUser.id, bobUser.id))
  assert.equal(typeof incoming.message.messageId, 'string')

  const publicText = '大家好 👋\n这一行也会收到。'
  assert.equal((await alice.request('send', { to: null, text: publicText })).ok, true)
  const broadcasts = await Promise.all([alice, bob, carol].map((client) => client.waitFor(containsMessage(publicText))))
  assert.equal(broadcasts[0].message.conversationId, PUBLIC_CONVERSATION)
  assert.deepEqual(broadcasts[0], broadcasts[1])
  assert.deepEqual(broadcasts[0], broadcasts[2])
  assert.equal(carol.events.some(containsMessage(privateText)), false)
  assert.equal(duplicate.events.some(containsMessage(publicText)), false)
  assert.equal(alice.events.filter(containsMessage(publicText)).length, 1)

  const nextEvents = [alice.events.length, carol.events.length]
  bob.disconnect()
  const [presence] = await Promise.all(
    [alice, carol].map((client, index) => client.waitFor(hasOnlineCount(2), nextEvents[index])),
  )
  assert.deepEqual(presence.users.map(({ name }) => name), ['Alice', 'Carol'])
  assert.equal((await alice.request('send', { to: bobUser.id, text: '离线消息' })).code, 'RECIPIENT_OFFLINE')
  assert.equal((await carol.request('send', { to: null, text: '连接正常' })).ok, true)
  await alice.waitFor(containsMessage('连接正常'))
  assert.deepEqual(await login(duplicate, 'Bob'), bobUser)
})

test('重启服务端后账号仍可登录', { skip, timeout: 60_000 }, async () => {
  const port = 17322
  const directory = await mkdtemp(join(tmpdir(), 'socket-chat-'))
  const path = join(directory, 'accounts.sqlite')
  try {
    let user
    for (const registering of [true, false]) {
      const server = createChatServer(path)
      try {
        await server.listen(port)
        const client = openClient(port)
        try {
          if (registering) {
            assert.equal((await client.request('register', { name: 'Alice', password })).ok, true)
            user = await login(client, 'Alice')
          } else {
            assert.deepEqual(await login(client, 'alice'), user)
          }
        } finally {
          await client.disconnect()
        }
      } finally {
        await server.close()
      }
    }
  } finally {
    await unlink(path)
    await rmdir(directory)
  }
})

test('AI 分工完成后并行发言，允许部分失败并带上下文继续追问', { skip, timeout: 60_000 }, async (t) => {
  const port = 17323
  const expertStarted = []
  const summaries = []
  const pendingExperts = Promise.withResolvers()
  const models = {
    catalog: [{ id: 'demo', name: '本地演示', model: '测试', available: true }],
    defaultAssistant: 'demo',
    async complete(_provider, { input, signal }) {
      if (input.experts) return '{"tasks":["接口契约","验收计划"]}'
      if (input.assignment) {
        expertStarted.push(input)
        await pendingExperts.promise
        signal.throwIfAborted()
        if (input.assignment === '验收计划') throw new Error('模拟模型失败')
        return '由两组先确认接口，再开始并行实现。'
      }
      summaries.push(input)
      return '汇总：先确认接口契约，再实现。'
    },
  }
  const server = createChatServer(':memory:', { models })
  t.after(() => server.close())
  await server.listen(port)
  const owner = openClient(port, '10.0.0.1')
  const peer = openClient(port, '10.0.0.3')
  t.after(async () => { await owner.disconnect(); await peer.disconnect() })
  for (const [client, name] of [[owner, 'Alice'], [peer, 'Bob']]) {
    const registration = await client.request('register', { name, password })
    assert.equal(registration.ok, true, registration.message)
    assert.equal((await client.request('ai:catalog')).code, 'LOGIN_REQUIRED')
    await login(client, name)
  }
  assert.deepEqual((await owner.request('ai:catalog')).result.providers, models.catalog)
  const host = { name: '主持人', role: '协调', provider: 'demo' }
  const experts = [{ name: '接口专家', role: '接口', provider: 'demo' }, { name: '测试专家', role: '测试', provider: 'demo' }]
  const payload = { host, experts, question: '四个人如何分工？' }
  assert.equal((await owner.request('ai:start', { ...payload, experts: [experts[0]] })).code, 'INVALID_PROFILE')
  const result = await owner.request('ai:start', payload)
  assert.equal(result.ok, true)
  const { runId } = result.result
  const matches = (event) => event.type === 'ai:round' && event.runId === runId
  const initial = await owner.waitFor((event) => matches(event) && event.nodes)
  assert.deepEqual(initial.nodes.map(({ stage }) => stage), ['plan', 'expert', 'expert', 'review', 'review', 'summary'])
  const [plan, first, second, firstReview, secondReview, summary] = initial.nodes
  assert.deepEqual(first.dependsOn, [plan.id])
  assert.equal(firstReview.parentId, first.id)
  assert.deepEqual(firstReview.dependsOn, [first.id, second.id])
  assert.deepEqual(summary.dependsOn, [firstReview.id, secondReview.id])
  await owner.waitFor((event) => matches(event) && event.nodeId === second.id && event.status === 'running')
  assert.deepEqual(expertStarted.map(({ assignment }) => assignment), ['接口契约', '验收计划'])
  assert.equal(summaries.length, 0)
  assert.equal((await owner.request('ai:start', payload)).code, 'AI_BUSY')
  assert.equal((await peer.request('ai:stop', { runId })).ok, true)
  pendingExperts.resolve()
  await owner.waitFor((event) => matches(event) && event.nodeId === second.id && event.status === 'error')
  await owner.waitFor((event) => matches(event) && !event.nodeId && event.status === 'done')
  assert.ok(owner.events.some((event) => matches(event) && event.nodeId === firstReview.id && event.status === 'skipped'))
  assert.equal(summaries[0].opinions[1].unavailable, true)
  assert.deepEqual(summaries[0].reviews, [])
  assert.equal(peer.events.some(matches), false)
  assert.equal((await peer.request('ai:start', { ...payload, previousRunId: runId })).code, 'INVALID_ROUND')
  const follow = await owner.request('ai:start', { ...payload, question: '如果只剩三天？', previousRunId: runId })
  assert.equal(follow.ok, true)
  await owner.waitFor((event) => event.runId === follow.result.runId && !event.nodeId && event.status === 'done')
  assert.deepEqual(summaries[1].context, [{ question: payload.question, answer: '汇总：先确认接口契约，再实现。',
    opinions: [{ name: '接口专家', role: '接口', text: '由两组先确认接口，再开始并行实现。' }], reviews: [] }])
})

test('助手只响应当前会话的 @，私聊上下文隔离，离线取消待处理私聊', { skip, timeout: 60_000 }, async (t) => {
  const port = 17324
  const calls = []
  const models = {
    catalog: [{ id: 'demo', name: '本地演示', model: '测试', available: true }],
    defaultAssistant: 'demo',
    complete(_provider, { input, signal }) {
      calls.push({ input, signal })
      if (input.instruction === '稍等') {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return Promise.resolve('助手回复')
    },
  }
  const server = createChatServer(':memory:', { models })
  t.after(() => server.close())
  await server.listen(port)
  const [alice, bob, carol] = ['10.0.0.1', '10.0.0.3', '10.0.0.4'].map((ip) => openClient(port, ip))
  t.after(async () => {
    await Promise.all([alice, bob, carol].map((client) => client.disconnect()))
  })
  const people = []
  for (const [client, name] of [[alice, 'Alice'], [bob, 'Bob'], [carol, 'Carol']]) {
    const registration = await client.request('register', { name, password })
    assert.equal(registration.ok, true, registration.message)
    people.push(await login(client, name))
  }
  const [aliceUser, bobUser] = people
  const privateId = privateConversationId(aliceUser.id, bobUser.id)
  const assistant = (kind, status) => (event) => event.type === 'ai:assistant' && event.kind === kind && event.status === status
  async function send(client, to, text) {
    assert.equal((await client.request('send', { to, text })).ok, true)
  }
  await send(alice, null, '公开话题')
  await send(alice, bobUser.id, '私聊话题')
  await send(bob, aliceUser.id, '这周交实验报告')
  await send(alice, null, '@小火人 不匹配会话')
  await send(alice, bobUser.id, '小火人和 @群聊助手 不会触发')
  assert.equal(calls.length, 0)

  await send(alice, bobUser.id, '@小火人 接个梗')
  const companion = (event) => event.type === 'message' && Boolean(event.message.companion)
  const [a, b] = await Promise.all([alice, bob].map((client) => client.waitFor(companion)))
  assert.deepEqual(a, b)
  assert.equal(b.message.conversationId, privateId)
  assert.deepEqual(b.message.sender, { id: 'assistant:private', name: '小火人' })
  assert.deepEqual(b.message.participants, [aliceUser, bobUser])
  const trigger = alice.events.find(containsMessage('@小火人 接个梗'))
  assert.equal(b.message.companion.triggerId, trigger.message.messageId)
  assert.ok(alice.events.indexOf(trigger) < alice.events.indexOf(a))
  assert.equal(carol.events.some(companion), false)
  assert.equal(carol.events.some(assistant('private', 'running')), false)
  assert.equal(calls[0].input.instruction, '接个梗')
  assert.deepEqual(calls[0].input.recent.map(({ text }) => text), [
    '私聊话题', '这周交实验报告', '小火人和 @群聊助手 不会触发',
  ])

  await send(carol, null, '@群聊助手 总结')
  const groupReplies = await Promise.all([alice, bob, carol].map((client) => client.waitFor(assistant('public', 'done'))))
  assert.ok(groupReplies.every((reply) => reply.id === groupReplies[0].id && reply.conversationId === PUBLIC_CONVERSATION))
  assert.ok(calls[1].input.recent.some(({ text }) => text === '公开话题'))
  assert.equal(calls[1].input.recent.some(({ text }) => text === '私聊话题'), false)

  await send(bob, aliceUser.id, '@小火人 稍等')
  await alice.waitFor((event) => assistant('private', 'running')(event) && event.id !== a.message.messageId)
  bob.disconnect()
  await alice.waitFor(assistant('private', 'dismissed'))
  assert.equal(calls[2].signal.aborted, true)
})

test('停止 AI 协作会取消模型请求并保留连接', { skip, timeout: 60_000 }, async (t) => {
  const port = 17325
  let signal
  const models = {
    catalog: [{ id: 'demo', name: '本地演示', model: '测试', available: true }],
    defaultAssistant: 'demo',
    complete(_provider, call) {
      signal = call.signal
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  }
  const server = createChatServer(':memory:', { models })
  t.after(() => server.close())
  await server.listen(port)
  const client = openClient(port)
  t.after(async () => { await client.disconnect() })
  const registration = await client.request('register', { name: 'Alice', password })
  assert.equal(registration.ok, true, registration.message)
  await login(client, 'Alice')
  const base = { provider: 'demo', role: '分析' }
  const result = await client.request('ai:start', {
    question: '测试停止', host: { ...base, name: '甲' }, experts: [{ ...base, name: '乙' }, { ...base, name: '丙' }],
  })
  assert.ok(result.ok)
  const { runId } = result.result
  assert.ok(signal)
  assert.equal((await client.request('ai:stop', { runId })).ok, true)
  await client.waitFor((event) => event.runId === runId && event.status === 'cancelled')
  assert.equal(signal.aborted, true)
  assert.equal((await client.request('send', { to: null, text: '连接正常' })).ok, true)
  assert.equal(client.events.some((event) => event.runId === runId && event.nodeId), false)
})

test('Rustack 断线重连 10 次与双客户端同时在线', { skip, timeout: 180_000 }, async (t) => {
  const port = 17326
  const server = createChatServer(':memory:')
  t.after(() => server.close())
  await server.listen(port)

  for (let round = 1; round <= 10; round += 1) {
    const client = openClient(port, '10.0.0.1')
    try {
      if (round === 1) {
        const registration = await client.request('register', { name: 'ReconnUser', password })
        assert.equal(registration.ok, true, registration.message)
      }
      await login(client, 'ReconnUser')
      const text = `reconnect-${round}`
      assert.equal((await client.request('send', { to: null, text })).ok, true)
      const event = await client.waitFor(containsMessage(text))
      assert.equal(event.message.sender.name, 'ReconnUser')
    } finally {
      await client.disconnect()
    }
    await waitForPlaceholderGone('192.0.2.1')
    await delay(200)
  }

  const alice = openClient(port, '10.0.0.1')
  const bob = openClient(port, '10.0.0.3')
  t.after(async () => { await alice.disconnect(); await bob.disconnect() })
  assert.equal((await alice.request('register', { name: 'TwinA', password })).ok, true)
  await login(alice, 'TwinA')
  assert.equal((await bob.request('register', { name: 'TwinB', password })).ok, true)
  await login(bob, 'TwinB')

  const fromAlice = 'hello-from-alice'
  assert.equal((await alice.request('send', { to: null, text: fromAlice })).ok, true)
  assert.equal((await bob.waitFor(containsMessage(fromAlice))).message.sender.name, 'TwinA')

  const fromBob = 'hello-from-bob'
  assert.equal((await bob.request('send', { to: null, text: fromBob })).ok, true)
  assert.equal((await alice.waitFor(containsMessage(fromBob))).message.sender.name, 'TwinB')
})
