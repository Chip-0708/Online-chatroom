import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChatClient } from '../client/tcp.js'
import { createChatServer } from '../server/index.js'
import { MAX_FRAME_BYTES } from '../shared/frames.js'
import { PUBLIC_CONVERSATION, privateConversationId } from '../shared/messages.js'

const password = 'course-test-1'

function openClient(port) {
  const events = []
  const notifications = new EventEmitter()
  const client = createChatClient({
    host: '127.0.0.1',
    port,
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
      const signal = AbortSignal.timeout(2500)
      for (;;) {
        const [event] = await once(notifications, 'event', { signal })
        if (matches(event)) return event
      }
    },
  }
}

function containsMessage(text) {
  return (event) => event.type === 'message' && event.message.text === text
}

function hasOnlineCount(count) {
  return (event) => event.type === 'presence' && event.users.length === count
}

async function login(client, name) {
  const response = await client.request('login', { name, password })
  assert.equal(response.ok, true, response.message)
  return response.result
}

test('三个 TCP 客户端完成注册登录、私聊、群聊及异常断线清理', { timeout: 12_000 }, async (t) => {
  const server = createChatServer(':memory:')
  t.after(() => server.close())
  const { port } = await server.listen(0)
  const [alice, bob, carol, duplicate] = Array.from({ length: 4 }, () => openClient(port))
  const guests = createConnection({ host: '127.0.0.1', port })
  guests.on('error', () => {})
  const guestClosed = once(guests, 'close')
  t.after(() => {
    for (const client of [alice, bob, carol, duplicate]) client.disconnect()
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

test('重启服务端后账号仍可登录', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'socket-chat-'))
  const path = join(directory, 'accounts.sqlite')
  try {
    let user
    for (const registering of [true, false]) {
      const server = createChatServer(path)
      try {
        const { port } = await server.listen(0)
        const client = openClient(port)
        try {
          if (registering) {
            assert.equal((await client.request('register', { name: 'Alice', password })).ok, true)
            user = await login(client, 'Alice')
          } else {
            assert.deepEqual(await login(client, 'alice'), user)
          }
        } finally {
          client.disconnect()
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
