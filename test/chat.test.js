import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MAX_FRAME_BYTES } from '../shared/frames.js'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'
import { login, password, startOverlay } from './overlay-fixture.js'

// 聊天链路测试：每个客户端是一个独立的覆盖网络节点，连接是真实的 Rustack TCP。

function containsMessage(text) {
  return (event) => event.type === 'message' && event.message.text === text
}

function hasOnlineCount(count) {
  return (event) => event.type === 'presence' && event.users.length === count
}

test('三个覆盖网络节点完成注册登录、私聊、群聊及异常断线清理', { timeout: 60_000 }, async (t) => {
  const overlay = await startOverlay(t)
  const [alice, bob, carol, duplicate] = await Promise.all([1, 2, 3, 4].map(() => overlay.openClient()))
  assert.equal(new Set([alice, bob, carol, duplicate].map(({ lease }) => lease.ip)).size, 4)

  // 直接使用裸 Rustack 连接验证服务端封帧拒绝逻辑：服务端发 FIN 关闭连接。
  const { node: guestNode, lease } = await overlay.join()
  const guest = guestNode.connect(lease.server, lease.chatPort)
  const guestClosed = new Promise((resolve) => guest.once('close', resolve))
  const invalidHeader = new Uint8Array(4)
  new DataView(invalidHeader.buffer).setUint32(0, MAX_FRAME_BYTES + 1)
  guest.write(invalidHeader)
  assert.equal(await guestClosed, null)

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

  // 异常断线：Bob 的链路直接关闭，不发 FIN。中继撤销租约，对发往 Bob 的流回送
  // ICMP 主机不可达，服务端立即关闭连接，不需要等待 keepalive。
  const nextEvents = [alice.events.length, carol.events.length]
  const killedAt = Date.now()
  bob.kill()
  const [presence] = await Promise.all(
    [alice, carol].map((client, index) => client.waitFor(hasOnlineCount(2), nextEvents[index], 5_000)),
  )
  assert.ok(Date.now() - killedAt < 2_000, `${Date.now() - killedAt} ms`)
  assert.ok(overlay.server.relay.snapshot().stats.icmp > 0)
  assert.deepEqual(presence.users.map(({ name }) => name), ['Alice', 'Carol'])
  assert.equal((await alice.request('send', { to: bobUser.id, text: '离线消息' })).ok, true)
  const offlineEcho = await alice.waitFor(containsMessage('离线消息'))
  assert.equal(offlineEcho.message.recipient.id, bobUser.id)
  assert.equal(carol.events.some(containsMessage('离线消息')), false)
  assert.equal((await alice.request('send', { to: 'not-a-user', text: '无效消息' })).code, 'INVALID_RECIPIENT')
  assert.equal((await carol.request('send', { to: null, text: '连接正常' })).ok, true)
  await alice.waitFor(containsMessage('连接正常'))
  assert.deepEqual(await login(duplicate, 'Bob'), bobUser)
  const recovered = duplicate.events.filter((event) => event.type === 'history').flatMap((event) => event.messages)
  assert.ok(recovered.some((message) => message.messageId === offlineEcho.message.messageId))
})

test('重启服务端后账号与授权范围内的消息仍可读取，正常退出立即清理在线状态', { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'socket-chat-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'accounts.sqlite')
  let user
  let watcher
  const publicTexts = Array.from({ length: 12 }, (_, index) => `${index} ${'中文'.repeat(990)}`)
  const privateText = '这条重启后仍只有 Alice 和 Watcher 可见。'
  for (const registering of [true, false]) {
    await t.test(registering ? '首次启动' : '重启后', async (round) => {
      const overlay = await startOverlay(round, { databasePath })
      const client = await overlay.openClient()
      const observer = await overlay.openClient()
      if (registering) {
        assert.equal((await client.request('register', { name: 'Alice', password })).ok, true)
        assert.equal((await observer.request('register', { name: 'Watcher', password })).ok, true)
        user = await login(client, 'Alice')
      } else {
        assert.deepEqual(await login(client, 'alice'), user)
      }
      watcher = await login(observer, 'Watcher')
      await observer.waitFor(hasOnlineCount(2))
      if (registering) {
        for (const text of publicTexts) assert.equal((await client.request('send', { to: null, text })).ok, true)
        assert.equal((await client.request('send', { to: watcher.id, text: privateText })).ok, true)
      } else {
        const restored = observer.events.filter((event) => event.type === 'history')
        assert.ok(restored.length >= 2)
        assert.deepEqual(restored.flatMap((event) => event.messages.map((message) => message.text)), [...publicTexts, privateText])
        const outsider = await overlay.openClient()
        assert.equal((await outsider.request('register', { name: 'Carol', password })).ok, true)
        await login(outsider, 'Carol')
        assert.deepEqual(outsider.events.filter((event) => event.type === 'history').flatMap((event) => event.messages.map((message) => message.text)), publicTexts)
        await outsider.disconnect()
      }
      // 正常退出发送 FIN，服务端不等 keepalive 即可移除在线状态。
      const startedAt = Date.now()
      await client.disconnect()
      await observer.waitFor(hasOnlineCount(1), 0, 3000)
      assert.ok(Date.now() - startedAt < 3000)
    })
  }
})

test('AI 分工完成后并行发言，允许部分失败并带上下文继续追问', { timeout: 60_000 }, async (t) => {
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
  const overlay = await startOverlay(t, { models })
  const [owner, peer] = await Promise.all([overlay.openClient(), overlay.openClient()])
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
  assert.deepEqual(initial.nodes.map(({ stage }) => stage), ['plan', 'expert', 'expert', 'summary'])
  const [plan, first, second, summary] = initial.nodes
  assert.deepEqual(first.dependsOn, [plan.id])
  assert.deepEqual(summary.dependsOn, [first.id, second.id])
  await owner.waitFor((event) => matches(event) && event.nodeId === second.id && event.status === 'running')
  assert.deepEqual(expertStarted.map(({ assignment }) => assignment), ['接口契约', '验收计划'])
  assert.equal(summaries.length, 0)
  assert.equal((await owner.request('ai:start', payload)).code, 'AI_BUSY')
  assert.equal((await peer.request('ai:stop', { runId })).ok, true)
  pendingExperts.resolve()
  await owner.waitFor((event) => matches(event) && event.nodeId === second.id && event.status === 'error')
  await owner.waitFor((event) => matches(event) && !event.nodeId && event.status === 'done')
  assert.equal(summaries[0].opinions[1].unavailable, true)
  assert.equal(peer.events.some(matches), false)
  assert.equal((await peer.request('ai:start', { ...payload, previousRunId: runId })).code, 'INVALID_ROUND')
  const follow = await owner.request('ai:start', { ...payload, question: '如果只剩三天？', previousRunId: runId })
  assert.equal(follow.ok, true)
  await owner.waitFor((event) => event.runId === follow.result.runId && !event.nodeId && event.status === 'done')
  assert.deepEqual(summaries[1].context, { question: payload.question, answer: '汇总：先确认接口契约，再实现。' })
})

test('助手只响应当前会话的 @，私聊上下文隔离，离线取消待处理私聊', { timeout: 60_000 }, async (t) => {
  const calls = []
  const models = {
    catalog: [{ id: 'demo', name: '本地演示', model: '测试', available: true }],
    defaultAssistant: 'demo',
    chat(_provider, { messages, signal }) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')
      calls.push({ messages, signal, prompt: lastUser?.content || '' })
      if ((lastUser?.content || '').includes('稍等')) {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return Promise.resolve({ content: '助手回复', toolCalls: [] })
    },
  }
  const overlay = await startOverlay(t, { models })
  const [alice, bob, carol] = await Promise.all([1, 2, 3].map(() => overlay.openClient()))
  const people = []
  for (const [client, name] of [[alice, 'Alice'], [bob, 'Bob'], [carol, 'Carol']]) {
    const registration = await client.request('register', { name, password })
    assert.equal(registration.ok, true, registration.message)
    people.push(await login(client, name))
  }
  const [aliceUser, bobUser] = people
  const privateId = privateConversationId(aliceUser.id, bobUser.id)
  const agentRun = (characterId, status) => (event) =>
    event.type === 'ai:agent' && event.characterId === characterId && event.status === status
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
  const [a, b] = await Promise.all([alice, bob].map((client) => client.waitFor(agentRun('ai:spark', 'done'))))
  assert.equal(a.runId, b.runId)
  assert.equal(b.conversationId, privateId)
  assert.equal(carol.events.some(agentRun('ai:spark', 'running')), false)

  await send(carol, null, '@群聊助手 总结')
  const groupReplies = await Promise.all([alice, bob, carol].map((client) => client.waitFor(agentRun('ai:group-helper', 'done'))))
  assert.ok(groupReplies.every((reply) => reply.runId === groupReplies[0].runId && reply.conversationId === PUBLIC_CONVERSATION))

  await send(bob, aliceUser.id, '@小火人 稍等')
  await alice.waitFor((event) => agentRun('ai:spark', 'running')(event) && event.runId !== a.runId)
  bob.disconnect()
  await alice.waitFor(agentRun('ai:spark', 'cancelled'))
  assert.equal(calls[calls.length - 1].signal.aborted, true)
})

test('停止 AI 协作会取消模型请求并保留连接', { timeout: 60_000 }, async (t) => {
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
  const overlay = await startOverlay(t, { models })
  const client = await overlay.openClient()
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

test('同一节点断开重连 10 次，两个节点同时在线互相收发', { timeout: 120_000 }, async (t) => {
  const overlay = await startOverlay(t)
  const client = await overlay.openClient()
  for (let round = 1; round <= 10; round += 1) {
    if (round === 1) {
      const registration = await client.request('register', { name: 'ReconnUser', password })
      assert.equal(registration.ok, true, registration.message)
    }
    await login(client, 'ReconnUser')
    const text = `reconnect-${round}`
    const from = client.events.length
    assert.equal((await client.request('send', { to: null, text })).ok, true)
    const event = await client.waitFor(containsMessage(text), from)
    assert.equal(event.message.sender.name, 'ReconnUser')
    await client.disconnect()
  }

  const [alice, bob] = await Promise.all([overlay.openClient(), overlay.openClient()])
  assert.equal((await alice.request('register', { name: 'TwinA', password })).ok, true)
  await login(alice, 'TwinA')
  assert.equal((await bob.request('register', { name: 'TwinB', password })).ok, true)
  await login(bob, 'TwinB')

  // 超过 MSS（1024 字节）的消息被 Rustack 分段，经中继按序重组。
  const fromAlice = `hello-from-alice ${'长'.repeat(1500)}`
  assert.equal((await alice.request('send', { to: null, text: fromAlice })).ok, true)
  assert.equal((await bob.waitFor(containsMessage(fromAlice))).message.sender.name, 'TwinA')

  const fromBob = 'hello-from-bob'
  assert.equal((await bob.request('send', { to: null, text: fromBob })).ok, true)
  assert.equal((await alice.waitFor(containsMessage(fromBob))).message.sender.name, 'TwinB')
})

test('私聊会话跨重连保留未读，历史和已读游标只可由会话成员访问', { timeout: 60_000 }, async (t) => {
  const overlay = await startOverlay(t)
  const [alice, bob, carol] = await Promise.all([0, 1, 2].map(() => overlay.openClient()))
  const names = [[alice, 'Alice'], [bob, 'Bob'], [carol, 'Carol']]
  for (const [client, name] of names) assert.ok((await client.request('register', { name, password })).ok)
  const aliceUser = await login(alice, 'Alice')
  const bobUser = await login(bob, 'Bob')
  await login(carol, 'Carol')
  await bob.disconnect()
  await alice.waitFor(hasOnlineCount(2))
  for (const text of ['较早的离线消息', '较新的离线消息']) {
    assert.equal((await alice.request('send', { to: bobUser.id, text })).ok, true)
  }
  const conversationId = privateConversationId(aliceUser.id, bobUser.id)
  const reconnected = await overlay.openClient()
  await login(reconnected, 'Bob')
  const initial = await reconnected.request('conversations:list')
  assert.equal(initial.ok, true)
  assert.deepEqual(initial.result.conversations.map(({ id, peer, unread, preview }) => [id, peer.id, unread, preview]), [[conversationId, aliceUser.id, 2, '较新的离线消息']])
  const page = await reconnected.request('conversations:history', { conversationId, limit: 1 })
  assert.equal(page.result.messages[0].text, '较新的离线消息')
  assert.ok(Number.isSafeInteger(page.result.before))
  const previous = await reconnected.request('conversations:history', { conversationId, before: page.result.before, limit: 1 })
  assert.equal(previous.result.messages[0].text, '较早的离线消息')
  const newest = page.result.messages[0].messageId
  const older = previous.result.messages[0].messageId
  assert.equal((await carol.request('conversations:history', { conversationId })).code, 'CONVERSATION_NOT_FOUND')
  assert.equal((await carol.request('conversations:read', { conversationId, messageId: newest })).code, 'CONVERSATION_NOT_FOUND')
  assert.equal((await reconnected.request('conversations:read', { conversationId, messageId: newest })).result.unread, 0)
  assert.equal((await reconnected.request('conversations:read', { conversationId, messageId: older })).result.unread, 0)
  await reconnected.disconnect()
  const final = await overlay.openClient()
  await login(final, 'Bob')
  assert.equal((await final.request('conversations:list')).result.conversations[0].unread, 0)
  assert.equal((await carol.request('conversations:list')).result.conversations.length, 0)
})
