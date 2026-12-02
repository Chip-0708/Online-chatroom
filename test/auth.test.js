import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openAccounts } from '../server/accounts.js'
import { ChatError, createChat } from '../server/chat.js'

function session() {
  return { user: null, isOpen: () => true, send() {} }
}

test('登录不套用注册的密码长度规则，旧短密码仍可登录', async () => {
  const accounts = openAccounts(':memory:')
  try {
    assert.equal(await accounts.register('Legacy', 'short'), true)
    const chat = createChat(accounts)
    const socket = session()
    const user = await chat.handle(socket, {
      type: 'login',
      payload: { name: 'Legacy', password: 'short' },
    })
    assert.equal(user.name, 'Legacy')
    assert.equal(socket.user.id, user.id)
  } finally {
    accounts.close()
  }
})

test('注册仍然要求 8–128 位密码', async () => {
  const accounts = openAccounts(':memory:')
  try {
    const chat = createChat(accounts)
    await assert.rejects(
      chat.handle(session(), {
        type: 'register',
        payload: { name: 'Shorty', password: 'short' },
      }),
      (error) => error instanceof ChatError && error.code === 'INVALID_PASSWORD',
    )
    await assert.rejects(
      chat.handle(session(), {
        type: 'register',
        payload: { name: 'Longy', password: 'x'.repeat(129) },
      }),
      (error) => error instanceof ChatError && error.code === 'INVALID_PASSWORD',
    )
  } finally {
    accounts.close()
  }
})
