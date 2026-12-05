import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { test } from 'node:test'
import { createChat } from '../server/chat.js'

function fixture(callTool) {
  const accounts = { async authenticate(name) { return { id: name, name } } }
  const chat = createChat(accounts, {
    catalog: [{ id: 'deepseek', available: true, model: 'deepseek-flash' }],
    callTool,
    async complete() { assert.fail('普通助手不能抢先处理 Agent 指令') },
  })
  async function login(name) {
    const events = []
    const notifications = new EventEmitter()
    let online = true
    const session = {
      user: null,
      isOpen: () => online,
      send(event) {
        events.push(event)
        notifications.emit('event', event)
      },
    }
    const request = (type, payload) => chat.handle(session, { type, payload })
    await request('login', { name, password: 'password' })
    return {
      events, request,
      send: (text, to = null) => request('send', { to, text }),
      async waitFor(matches) {
        const found = events.find(matches)
        if (found) return found
        for await (const [event] of on(notifications, 'event', { signal: AbortSignal.timeout(2500) })) {
          if (matches(event)) return event
        }
      },
      disconnect() {
        online = false
        chat.disconnect(session)
      },
    }
  }
  return { login }
}

function toolResult(tool, args) {
  return {
    model: 'deepseek-flash',
    responseId: 'response-' + tool,
    message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call-' + tool, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } },
    ] },
  }
}

test('群聊 @agent 按发起人授权读取限定快照，再向原群发布并记录工具审计', async () => {
  const calls = []
  const chat = fixture(async ({ tool, messages }) => {
    calls.push({ tool, messages: structuredClone(messages) })
    return toolResult(tool, tool === 'read_room_history' ? {} : { reply: '待办：Bob 明早提交演示稿。' })
  })
  const bob = await chat.login('Bob')
  await bob.send('登录前的历史')
  const alice = await chat.login('Alice')
  await bob.send('私聊机密', 'Alice')
  await bob.send('@agent 私聊不触发', 'Alice')
  await bob.send('不在选定范围内的群聊记录')
  await bob.send('Bob 明早提交演示稿')
  await alice.send('@AGENT请列待办 @群聊助手')
  const approval = alice.events.find((event) => event.type === 'agent:approval')
  assert.equal(approval.status, 'pending')
  assert.equal(approval.available, 2)
  assert.equal(bob.events.some((event) => event.type === 'agent:approval'), false)
  assert.equal(calls.length, 0)
  const accept = { id: approval.id, approve: true, limit: 1 }
  await assert.rejects(bob.request('agent:authorize', accept), { code: 'AGENT_APPROVAL_NOT_FOUND' })
  await assert.rejects(alice.request('agent:authorize', { ...accept, limit: 3 }), { code: 'INVALID_AGENT_SCOPE' })
  assert.equal(calls.length, 0)
  await bob.send('发出 @ 后的群聊')
  await alice.request('agent:authorize', accept)
  await alice.waitFor((event) => event.type === 'agent:task' && event.status === 'done')
  await assert.rejects(alice.request('agent:authorize', accept), { code: 'AGENT_APPROVAL_NOT_FOUND' })

  assert.deepEqual(calls.map(({ tool }) => tool), ['read_room_history', 'publish_room_reply'])
  assert.equal(calls[0].messages.some(({ role }) => role === 'tool'), false)
  const toolOutput = calls[1].messages.find(({ role }) => role === 'tool')
  const history = JSON.parse(toolOutput.content).messages
  assert.deepEqual(history.map(({ author, text }) => [author, text]), [['Bob', 'Bob 明早提交演示稿']])
  const reply = bob.events.find((event) => event.type === 'message' && event.message.agentTaskId === approval.id)
  assert.equal(reply.message.text, '待办：Bob 明早提交演示稿。')
  assert.equal(alice.events.filter((event) => event.message?.agentTaskId === approval.id).length, 1)
  const traces = bob.events.filter((event) => event.type === 'agent:task' && event.status === 'tool').map(({ trace }) => trace)
  assert.deepEqual(traces.map(({ name, status }) => [name, status]), [['read_room_history', 'succeeded'], ['publish_room_reply', 'succeeded']])
  assert.equal(traces[0].messageCount, 1)
  assert.equal(traces[1].messageId, reply.message.messageId)
  assert.equal(traces[1].recipientCount, 2)
})

test('取消授权时不调用模型，断线后中止在途工具请求', async () => {
  let calls = 0
  let signal
  const chat = fixture(({ signal: requestSignal }) => {
    calls += 1
    signal = requestSignal
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const alice = await chat.login('Alice')
  const bob = await chat.login('Bob')
  await alice.send('@agent 摘要')
  let approval = alice.events.at(-1)
  await alice.request('agent:authorize', { id: approval.id, approve: false })
  assert.equal(calls, 0)
  assert.equal(alice.events.at(-1).status, 'denied')
  await alice.send('@agent 摘要')
  approval = alice.events.at(-1)
  await alice.request('agent:authorize', { id: approval.id, approve: true, limit: 0 })
  assert.equal(calls, 1)
  alice.disconnect()
  assert.equal(signal.aborted, true)
  assert.equal(bob.events.findLast((event) => event.type === 'agent:task').status, 'cancelled')
  assert.equal(bob.events.some((event) => event.message?.agentTaskId), false)
})

test('拒绝模型传入额外的历史参数，真实执行失败记入审计', async () => {
  const chat = fixture(async ({ tool }) => toolResult(tool, { conversation: 'dm:private' }))
  const alice = await chat.login('Alice')
  await alice.send('@agent 整理会议要点')
  const approval = alice.events.at(-1)
  await alice.request('agent:authorize', { id: approval.id, approve: true, limit: 0 })
  await alice.waitFor((event) => event.type === 'agent:task' && event.status === 'error')
  const trace = alice.events.find((event) => event.type === 'agent:task' && event.status === 'tool').trace
  assert.equal(trace.status, 'failed')
  assert.equal(trace.name, 'read_room_history')
  assert.equal(alice.events.some((event) => event.message?.agentTaskId), false)
})
