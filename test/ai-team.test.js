import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { AI_CONTEXT_TURNS, AI_REPLY_LIMITS } from '../shared/ai.js'
import { createTeamChat } from '../server/ai-team.js'

const host = { name: '小策', role: '主持人', provider: 'deepseek' }
const experts = [
  { name: '林工', role: '方案设计', personality: '务实', bio: '偏好低成本验证', provider: 'deepseek' },
  { name: '许工', role: '风险审阅', personality: '审慎', bio: '负责数据回滚', provider: 'deepseek' },
]
const catalog = [{ id: 'deepseek', available: true }]

function listeningSession() {
  const events = []
  const finished = Promise.withResolvers()
  return {
    events,
    finished: finished.promise,
    isOpen: () => true,
    send(event) {
      events.push(event)
      if (!event.nodeId && event.status === 'done') finished.resolve()
    },
  }
}

test('同模型的两位成员独立并行发言，再分别吸收对方观点并按字符上限回帖', { timeout: 5000 }, async () => {
  const firstPhase = Promise.withResolvers()
  const secondPhase = Promise.withResolvers()
  const starts = []
  const reviews = []
  const summaries = []
  const chat = createTeamChat({
    catalog,
    async complete(provider, { system, input }) {
      assert.equal(provider, 'deepseek')
      if (input.experts) return JSON.stringify({ tasks: ['设计接口'.repeat(25), '检查风险'] })
      if (input.assignment) {
        starts.push({ input, system })
        await firstPhase.promise
        return '😀建议'.repeat(90)
      }
      if (input.peerOpinions) {
        reviews.push({ input, system })
        await secondPhase.promise
        return '# 补充意见\n' + '最好先验证'.repeat(50)
      }
      summaries.push(input)
      return '**先验证**\n\n并调整计划。\n' + '执行下一步'.repeat(100)
    },
  })
  const session = listeningSession()
  chat.start(session, { host, experts, question: '如何验证这套方案？' })
  await setImmediate()
  assert.equal(starts.length, 2)
  assert.ok(starts[0].system.includes('林工') && starts[0].system.includes('低成本验证'))
  assert.ok(starts[1].system.includes('许工') && starts[1].system.includes('数据回滚'))
  assert.notEqual(starts[0].system, starts[1].system)
  assert.ok(Array.from(starts[0].input.assignment).length <= AI_REPLY_LIMITS.assignment)
  assert.equal(reviews.length, 0)

  firstPhase.resolve()
  await setImmediate()
  assert.equal(reviews.length, 2)
  assert.equal(reviews[0].input.ownOpinion.name, '林工')
  assert.deepEqual(reviews[0].input.peerOpinions.map(({ name }) => name), ['许工'])
  assert.equal(reviews[1].input.ownOpinion.name, '许工')
  assert.deepEqual(reviews[1].input.peerOpinions.map(({ name }) => name), ['林工'])
  assert.equal(summaries.length, 0)
  secondPhase.resolve()
  await session.finished

  const { nodes } = session.events.find((event) => event.nodes)
  const limits = { expert: AI_REPLY_LIMITS.opinion, review: AI_REPLY_LIMITS.review, summary: AI_REPLY_LIMITS.summary }
  for (const node of nodes.filter(({ stage }) => stage in limits)) {
    const reply = session.events.find((event) => event.nodeId === node.id && event.status === 'done')
    assert.ok(Array.from(reply.text).length <= limits[node.stage])
    assert.doesNotMatch(reply.text, /\*\*|^#/u)
  }
  assert.equal(summaries[0].reviews.length, 2)
})

test('追问使用最近四轮原问题、成员发言与结果，另起话题清空上下文', { timeout: 5000 }, async () => {
  const starts = []
  const chat = createTeamChat({
    catalog,
    async complete(_provider, { input }) {
      if (input.experts) {
        starts.push(input)
        return '{"tasks":["方案","审阅"]}'
      }
      if (input.assignment) return input.assignment + '发言'
      if (input.peerOpinions) return '补充同伴建议'
      return '最终结论'
    },
  })
  const session = { isOpen: () => true, send() {} }

  async function ask(question, previousRunId = null) {
    const done = Promise.withResolvers()
    session.send = (event) => {
      if (!event.nodeId && event.status === 'done') done.resolve()
    }
    const { runId } = chat.start(session, { host, experts, question, previousRunId })
    await done.promise
    await setImmediate()
    return runId
  }

  let previous = null
  for (let index = 1; index <= AI_CONTEXT_TURNS + 2; index += 1) {
    previous = await ask('问题 ' + index, previous)
  }
  assert.deepEqual(starts.at(-1).context.map(({ question }) => question), ['问题 2', '问题 3', '问题 4', '问题 5'])
  const [turn] = starts.at(-1).context
  assert.deepEqual(turn.opinions.map(({ name, text }) => [name, text]), [['林工', '方案发言'], ['许工', '审阅发言']])
  assert.equal(turn.reviews[0].text, '补充同伴建议')
  assert.equal(turn.answer, '最终结论')
  assert.throws(() => chat.start(listeningSession(), { host, experts, question: '串话', previousRunId: previous }), { code: 'INVALID_ROUND' })
  const fresh = await ask('换个话题')
  assert.deepEqual(starts.at(-1).context, [])
  await ask('继续新话题', fresh)
  assert.deepEqual(starts.at(-1).context.map(({ question }) => question), ['换个话题'])
})
