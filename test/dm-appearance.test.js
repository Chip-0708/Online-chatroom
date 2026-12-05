import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { openAccounts } from '../server/accounts.js'
import { createChat } from '../server/chat.js'

const password = 'private-chat-test'
const provider = { id: 'demo', available: true, model: '测试' }

async function open(chat, name, register = true) {
  const events = []
  let online = true
  const session = { user: null, isOpen: () => online, send: (event) => events.push(event) }
  const request = (type, payload) => chat.handle(session, { type, payload })
  if (register) await request('register', { name, password })
  const user = await request('login', { name, password })
  return {
    user, events, request,
    disconnect() { online = false; chat.disconnect(session) },
  }
}

test('外观按私聊双方存储，变更和版本只发送给双方', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const chat = createChat(accounts, { catalog: [provider], defaultAssistant: 'demo' })
  const [alice, bob, carol] = await Promise.all(['Alice', 'Bob', 'Carol'].map((name) => open(chat, name)))
  const change = (actor, peer, patch) => actor.request('dm:appearance:set', { peerId: peer.user.id, patch })
  const appearance = (actor, peer) => actor.request('dm:appearance:get', { peerId: peer.user.id })
  assert.deepEqual(await change(alice, bob, { theme: 'mist', tone: 'gentle', avatarPreset: 'deepseek-navy' }), { updated: true, revision: 1 })
  const arrival = bob.events.find((event) => event.type === 'dm:appearance')
  assert.equal(arrival.peer.id, alice.user.id)
  assert.equal(arrival.settings.theme, 'mist')
  assert.equal(arrival.notice.editor.id, alice.user.id)
  assert.deepEqual(arrival.notice.changed, ['theme', 'tone', 'avatarPreset'])
  assert.equal(carol.events.some((event) => event.type === 'dm:appearance'), false)
  assert.equal((await appearance(carol, alice)).revision, 0)
  assert.deepEqual(await change(bob, alice, { tone: 'gentle' }), { updated: false })
  await assert.rejects(change(alice, bob, { avatarPreset: 'unlisted' }), { code: 'INVALID_APPEARANCE' })
  await assert.rejects(change(alice, bob, { avatar: 'data:image/svg+xml,<svg/>' }), { code: 'INVALID_APPEARANCE' })
  await assert.rejects(change(alice, bob, { background: 'data:image/webp;base64,dGVzdA==' }), { code: 'INVALID_APPEARANCE' })
  bob.disconnect()
  assert.deepEqual(await change(alice, bob, { theme: 'forest' }), { updated: true, revision: 2 })
  const reopened = createChat(accounts, { catalog: [provider], defaultAssistant: 'demo' })
  const nextBob = await open(reopened, 'Bob', false)
  const state = await appearance(nextBob, alice)
  assert.equal(state.revision, 2)
  assert.equal(state.settings.theme, 'forest')
  assert.equal(state.settings.tone, 'gentle')
  assert.equal(state.settings.avatarPreset, 'deepseek-navy')
  assert.deepEqual(state.notice.changed, ['theme'])
})

test('私聊助手采用共享语气，从当前私聊续接上次回复', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const calls = []
  const chat = createChat(accounts, {
    catalog: [provider], defaultAssistant: 'demo',
    async complete(_provider, { system, input }) {
      calls.push({ system, input })
      return calls.length === 1 ? '明天休息也算跑步计划的一部分。' : '今天先把跑鞋晾好，明天安心休息。'
    },
  })
  const [alice, bob, carol] = await Promise.all(['Alice', 'Bob', 'Carol'].map((name) => open(chat, name)))
  const send = (actor, peer, text) => actor.request('send', { to: peer.user.id, text })
  await alice.request('dm:appearance:set', { peerId: bob.user.id, patch: { tone: 'gentle' } })
  await send(carol, alice, '另一条私聊里的芋泥奶茶')
  await send(alice, bob, '跑了五公里，腿有点累。')
  assert.equal(calls.length, 0)
  await send(alice, bob, '@小火人 暖心一句')
  await setImmediate()
  assert.match(calls[0].system, /真实情绪/)
  assert.match(calls[0].system, /鼓励/)
  assert.deepEqual(calls[0].input.recent.map(({ text }) => text), ['跑了五公里，腿有点累。'])
  await send(bob, alice, '@小火人 接着刚才那句')
  await setImmediate()
  assert.equal(calls[1].input.lastReply, '明天休息也算跑步计划的一部分。')
  const companionMessages = (client) => client.events.filter((event) => event.message?.companion)
  assert.equal(companionMessages(alice).length, 2)
  assert.deepEqual(companionMessages(alice), companionMessages(bob))
  assert.deepEqual(companionMessages(carol), [])
  assert.equal(carol.events.some((event) => event.type === 'ai:assistant'), false)
})
