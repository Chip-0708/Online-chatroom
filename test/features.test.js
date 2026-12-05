import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openAccounts } from '../server/accounts.js'
import { createChat } from '../server/chat.js'
import { createModels } from '../server/ai-models.js'
import { login, password, startOverlay } from './overlay-fixture.js'

function session() {
  const events = []
  return { user: null, events, isOpen: () => true, send: (event) => events.push(event) }
}

test('功能模块：注册请求类型并接收登录、公共消息和断开事件', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const seen = []
  function echo(ctx) {
    return {
      name: 'echo',
      requests: {
        'echo:ping': (s, payload) => ({ pong: payload.value, by: s.user.name, online: ctx.online.size }),
        'echo:open': () => 'ok',
      },
      publicRequests: ['echo:open'],
      onLogin: (s) => seen.push(`login ${s.user.name}`),
      onPublicMessage: (s, message) => { seen.push(`message ${message.text}`); ctx.broadcast({ type: 'echo:seen', text: message.text }) },
      onDisconnect: (s) => seen.push(`disconnect ${s.user?.name}`),
    }
  }
  const chat = createChat(accounts, createModels({ env: {} }), { features: [echo] })
  const alice = session()
  assert.equal(await chat.handle(alice, { type: 'echo:open' }), 'ok')
  await assert.rejects(chat.handle(alice, { type: 'echo:ping', payload: { value: 1 } }), { code: 'LOGIN_REQUIRED' })
  await chat.handle(alice, { type: 'register', payload: { name: 'Alice', password } })
  await chat.handle(alice, { type: 'login', payload: { name: 'Alice', password } })
  assert.deepEqual(await chat.handle(alice, { type: 'echo:ping', payload: { value: 7 } }), { pong: 7, by: 'Alice', online: 1 })
  await chat.handle(alice, { type: 'send', payload: { to: null, text: 'hi' } })
  assert.ok(alice.events.some((event) => event.type === 'echo:seen' && event.text === 'hi'))
  await assert.rejects(chat.handle(alice, { type: 'echo:nope' }), { code: 'UNKNOWN_REQUEST' })
  chat.disconnect(alice)
  assert.deepEqual(seen, ['login Alice', 'message hi', 'disconnect Alice'])
  assert.throws(() => createChat(accounts, createModels({ env: {} }), { features: [echo, echo] }), /重复注册/)
})

test('中继的 packet 事件给出每个包的摘要', async (t) => {
  const overlay = await startOverlay(t)
  const packets = []
  overlay.server.relay.on('packet', (summary) => packets.push(summary))
  const client = await overlay.openClient()
  assert.equal((await client.request('register', { name: 'Alice', password })).ok, true)
  await login(client, 'Alice')
  const syn = packets.find((p) => p.flags === 'S')
  assert.ok(syn, '有 SYN')
  assert.equal(syn.kind, 'forward')
  assert.equal(syn.dst, '10.0.0.2')
  assert.ok(packets.some((p) => p.flags === 'SA' && p.src === '10.0.0.2'))
  assert.ok(packets.some((p) => p.payload > 0))
  const from = packets.length
  client.kill()
  for (let i = 0; i < 50 && !packets.slice(from).some((p) => p.kind === 'icmp'); i += 1) await new Promise((r) => setTimeout(r, 20))
  assert.ok(packets.slice(from).some((p) => p.kind === 'icmp' && p.protocol === 'icmp' && p.dst === '10.0.0.2'))
})
