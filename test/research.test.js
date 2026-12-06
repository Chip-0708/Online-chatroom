import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openAccounts } from '../server/accounts.js'
import { createChat } from '../server/chat.js'
import { createModels } from '../server/ai-models.js'
import { createResearchFeature } from '../server/features/research.js'
import { parseArxivXml } from '../server/public-search.js'

const PASSWORD = 'password123'

function createSession(address = '10.0.0.10') {
  const events = []
  return {
    user: null,
    address,
    events,
    isOpen: () => true,
    send: (event) => events.push(event),
  }
}

async function loginUser(chat, name) {
  const session = createSession()
  await chat.handle(session, { type: 'register', payload: { name, password: PASSWORD } })
  await chat.handle(session, { type: 'login', payload: { name, password: PASSWORD } })
  return session
}

async function waitForRunTerminal(session, runId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const updates = session.events.filter((e) => e.type === 'research:update' && e.run?.runId === runId)
    const last = updates.at(-1)
    if (last && ['done', 'cancelled', 'error'].includes(last.run.status)) {
      return { last: last.run, updates: updates.map((e) => e.run) }
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for research run ${runId}`)
}

const SAMPLE_ARXIV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2503.12345v2</id>
    <published>2025-03-18T12:00:00Z</published>
    <title>  PhyAgentOS: Closed-Loop Cognitive Planning &amp; Verification  </title>
    <summary>We present a closed-loop planner-verifier architecture for embodied multi-agent systems.</summary>
    <author><name>Alice Zhang</name></author>
    <author><name>Bob Li</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2601.09876v1</id>
    <published>2026-01-10T09:30:00Z</published>
    <title>World Models for Generalist VLA Agents</title>
    <summary>Predictive world models combined with vision-language-action policies.</summary>
    <author><name>Carol Wang</name></author>
  </entry>
</feed>`

function createMockFetcher({
  arxivXml = SAMPLE_ARXIV_XML,
  githubItems = [
    {
      id: 101,
      full_name: 'open-agent/claw-orchestrator',
      description: 'Multi-engine agent orchestrator for deep research.',
      stargazers_count: 4200,
      forks_count: 310,
      language: 'TypeScript',
      updated_at: '2026-02-01T00:00:00Z',
      html_url: 'https://github.com/open-agent/claw-orchestrator',
    },
  ],
  hfItems = [
    {
      id: 'meta-llama/Llama-World-VLA-8B',
      downloads: 88000,
      likes: 640,
      pipeline_tag: 'text-generation',
      tags: ['vla', 'world-model'],
    },
  ],
  delayMs = 5,
  onFetch = null,
} = {}) {
  return async (url, init = {}) => {
    onFetch?.(url, init)
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs)
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          const err = new Error('Aborted')
          err.name = 'AbortError'
          reject(err)
        }, { once: true })
      })
    }
    init.signal?.throwIfAborted()

    if (url.startsWith('https://export.arxiv.org/api/query')) {
      const body = typeof arxivXml === 'function' ? arxivXml(url) : arxivXml
      return { ok: true, status: 200, text: async () => body }
    }
    if (url.startsWith('https://api.github.com/search/repositories')) {
      const items = typeof githubItems === 'function' ? githubItems(url) : githubItems
      return { ok: true, status: 200, json: async () => ({ items }) }
    }
    if (url.startsWith('https://huggingface.co/api/models')) {
      const items = typeof hfItems === 'function' ? hfItems(url) : hfItems
      return { ok: true, status: 200, json: async () => items }
    }
    return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) }
  }
}

test('parseArxivXml: 正确解析论文标题、作者、年份并生成 alphaXiv 链接', () => {
  const papers = parseArxivXml(SAMPLE_ARXIV_XML, 5)
  assert.equal(papers.length, 2)
  assert.equal(papers[0].arxivId, '2503.12345')
  assert.equal(papers[0].title, 'PhyAgentOS: Closed-Loop Cognitive Planning & Verification')
  assert.deepEqual(papers[0].authors, ['Alice Zhang', 'Bob Li'])
  assert.equal(papers[0].year, '2025')
  assert.equal(papers[0].url, 'https://www.alphaxiv.org/abs/2503.12345')
  assert.equal(papers[0].alphaxivUrl, 'https://www.alphaxiv.org/abs/2503.12345')
  assert.equal(papers[0].arxivUrl, 'https://arxiv.org/abs/2503.12345')
})

test('完整 4 阶段流转（mock models + mock fetcher）、证据聚合、节点协同与发布到聊天室', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())

  const modelCalls = []
  const mockModels = {
    catalog: [{ id: 'mock-llm', name: 'Mock LLM', model: 'mock-1', available: true, demo: false }],
    defaultAssistant: 'mock-llm',
    async complete(id, opts) {
      modelCalls.push({ id, input: opts.input })
      if (opts.system.includes('Planner Agent')) {
        return JSON.stringify({
          summary: '拆解为学术前沿、开源框架与模型',
          tasks: [
            { question: 'World Model 2026 代表论文有哪些？', source: 'arxiv', query: 'world model VLA' },
            { question: '有哪些开源 Agent 框架？', source: 'github', query: 'claw orchestrator' },
            { question: '有哪些可用模型？', source: 'huggingface', query: 'world-model' },
          ],
        })
      }
      if (opts.system.includes('Researcher Agent')) {
        return JSON.stringify({ finding: `独立研究 ${opts.input.question}`, evidenceIds: [...opts.input.evidence.map(({ id }) => id), 'fake'] })
      }
      if (opts.system.includes('Verifier Agent')) {
        return JSON.stringify({
          score: 92,
          needsReplan: false,
          replanQuery: '',
          summary: '多源证据齐全，引用全部核验通过。',
          gaps: [],
          contradictions: [],
          suggestions: ['可直接生成报告'],
        })
      }
      return '# 深度研究报告\n\n## 执行摘要\n基于已核验的 arXiv:2503.12345 与 open-agent/claw-orchestrator 完成综合分析。'
    },
  }

  const fetchedUrls = []
  let authHeader = null
  const fetcher = createMockFetcher({
    onFetch: (url, init) => {
      fetchedUrls.push(url)
      if (url.includes('api.github.com')) authHeader = init.headers?.Authorization ?? null
    },
  })

  const chat = createChat(accounts, mockModels, {
    features: [createResearchFeature({ fetcher, env: { GITHUB_TOKEN: 'ghp_test_token' } })],
  })

  const alice = await loginUser(chat, 'Alice')
  const bob = await loginUser(chat, 'Bob')

  // 给 Alice 挂一个在线 Agent 节点，验证节点能力被纳入调研上下文
  const nodeSession = createSession('10.0.0.21')
  await chat.handle(nodeSession, {
    type: 'node:attach',
    payload: {
      name: 'Alice',
      password: PASSWORD,
      node: {
        name: 'gpu-lab-1',
        tools: [{ name: 'run_eval', description: 'Run local benchmark' }],
      },
    },
  })

  const started = await chat.handle(alice, {
    type: 'research:start',
    payload: { topic: 'World Model & VLA 2026 前沿调研', providerId: 'mock-llm' },
  })
  assert.ok(started.runId)
  assert.equal(started.providerId, 'mock-llm')
  assert.equal(started.nodeContext.length, 1)
  assert.equal(started.nodeContext[0].name, 'gpu-lab-1')

  const { last, updates } = await waitForRunTerminal(alice, started.runId)
  const statuses = updates.map((u) => u.status)
  assert.ok(statuses.includes('planning'))
  assert.ok(statuses.includes('researching'))
  assert.ok(statuses.includes('verifying'))
  assert.ok(statuses.includes('synthesizing'))
  assert.equal(last.status, 'done')
  assert.equal(last.replanned, false)
  assert.equal(last.verification.score, 92)
  assert.equal(last.evidence.length, 4)
  assert.equal(last.researchers.length, 3)
  assert.ok(last.researchers.every((branch) => branch.status === 'done' && branch.mode === 'model'))
  assert.ok(last.researchers.every((branch) => branch.finding.startsWith('独立研究') && !branch.evidenceIds.includes('fake')))
  assert.equal(modelCalls.filter((call) => call.input.question).length, 3)
  assert.ok(updates.some((run) => run.researchers.filter((branch) => branch.status === 'running').length >= 2))
  assert.ok(last.verification.citationChecks.every((check) => check.status === 'retrieved'))
  assert.equal(authHeader, 'Bearer ghp_test_token')
  assert.ok(fetchedUrls.some((u) => u.includes('export.arxiv.org')))
  assert.ok(fetchedUrls.some((u) => u.includes('api.github.com')))
  assert.ok(fetchedUrls.some((u) => u.includes('huggingface.co')))
  assert.ok(last.stages.every((s) => s.status === 'done' && typeof s.durationMs === 'number'))
  assert.match(last.report, /arXiv:2503\.12345/)

  // 验证 research:get 与 research:list
  const listed = await chat.handle(alice, { type: 'research:list' })
  assert.equal(listed.runs.length, 1)
  assert.equal(listed.runs[0].runId, started.runId)
  const detail = await chat.handle(alice, { type: 'research:get', payload: { runId: started.runId } })
  assert.equal(detail.run.status, 'done')

  // 验证用户隔离：Bob 看不到 Alice 的任务
  const bobList = await chat.handle(bob, { type: 'research:list' })
  assert.equal(bobList.runs.length, 0)
  await assert.rejects(
    chat.handle(bob, { type: 'research:get', payload: { runId: started.runId } }),
    { code: 'RESEARCH_NOT_FOUND' },
  )

  // 验证一键发布到公共聊天室
  const pub = await chat.handle(alice, { type: 'research:publish', payload: { runId: started.runId } })
  assert.equal(pub.published, true)
  assert.equal(pub.conversationId, 'room:general')
  assert.ok(bob.events.some((e) => e.type === 'message' && e.message.text.includes('【深度研究报告】')))
})

test('Verifier 发现信息缺口时触发 1 轮 Bounded Replanning 补充检索', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())

  let arxivCalls = 0
  const fetcher = createMockFetcher({
    arxivXml: () => {
      arxivCalls += 1
      // 首轮无结果，触发 Verifier 补充检索；第二轮返回真实论文
      return arxivCalls === 1 ? '<feed></feed>' : SAMPLE_ARXIV_XML
    },
    githubItems: () => (arxivCalls <= 1 ? [] : [
      {
        id: 202,
        full_name: 'phyagent/os-core',
        description: 'Closed-loop Agent OS runtime',
        stargazers_count: 1500,
        language: 'Rust',
        html_url: 'https://github.com/phyagent/os-core',
      },
    ]),
    hfItems: () => [],
  })

  const chat = createChat(accounts, createModels({ env: {} }), {
    features: [createResearchFeature({ fetcher, env: {} })],
  })
  const alice = await loginUser(chat, 'Alice')

  const started = await chat.handle(alice, {
    type: 'research:start',
    payload: { topic: 'PhyAgentOS 认知验证闭环', providerId: 'demo' },
  })
  const { last } = await waitForRunTerminal(alice, started.runId)
  assert.equal(last.status, 'done')
  assert.equal(last.replanned, true)
  assert.equal(arxivCalls, 2)
  assert.equal(last.evidence.length, 3) // 第二轮补齐 2 arxiv + 1 github
  assert.match(last.report, /Bounded Replanning/)
})

test('demo 模式在外部网络完全不可达时优雅降级并产出结构化报告', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())

  const failingFetcher = async () => {
    throw new Error('ENETUNREACH')
  }

  const chat = createChat(accounts, createModels({ env: {} }), {
    features: [createResearchFeature({ fetcher: failingFetcher, env: {} })],
  })
  const alice = await loginUser(chat, 'Alice')

  const started = await chat.handle(alice, {
    type: 'research:start',
    payload: { topic: '用户态 TCP 与覆盖网络传输优化', providerId: 'demo', allowReplan: false },
  })
  const { last } = await waitForRunTerminal(alice, started.runId)
  assert.equal(last.status, 'done')
  assert.equal(last.providerId, 'demo')
  assert.equal(last.evidence.length, 0)
  assert.equal(last.sourceStats.arxiv.ok, false)
  assert.equal(last.sourceStats.github.ok, false)
  assert.equal(last.sourceStats.huggingface.ok, false)
  assert.match(last.report, /执行摘要/)
  assert.match(last.report, /本次检索未获取外部引用/)
})

test('research:cancel 正确中止运行中的研究任务', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())

  const slowFetcher = createMockFetcher({ delayMs: 2000 })
  const fastModels = {
    catalog: [{ id: 'demo', name: '本地演示', model: '规则演示', available: true, demo: true }],
    defaultAssistant: 'demo',
    async complete(_id, { fallback }) {
      return fallback
    },
  }

  const chat = createChat(accounts, fastModels, {
    features: [createResearchFeature({ fetcher: slowFetcher, env: {} })],
  })
  const alice = await loginUser(chat, 'Alice')

  const started = await chat.handle(alice, {
    type: 'research:start',
    payload: { topic: 'Cancelable Deep Research Task' },
  })

  // 等待进入 researching 阶段后取消
  for (let i = 0; i < 40; i += 1) {
    if (alice.events.some((e) => e.type === 'research:update' && e.run?.status === 'researching')) break
    await new Promise((r) => setTimeout(r, 10))
  }

  const cancelRes = await chat.handle(alice, { type: 'research:cancel', payload: { runId: started.runId } })
  assert.equal(cancelRes.cancelled, true)

  const { last } = await waitForRunTerminal(alice, started.runId)
  assert.equal(last.status, 'cancelled')
  assert.ok(last.stages.some((s) => s.status === 'cancelled'))
})

test('未登录拒绝、参数校验与并发上限隔离', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())

  const slowFetcher = createMockFetcher({ delayMs: 400 })
  const fastModels = {
    catalog: [{ id: 'demo', name: '本地演示', model: '规则演示', available: true, demo: true }],
    defaultAssistant: 'demo',
    async complete(_id, { fallback }) {
      return fallback
    },
  }

  const chat = createChat(accounts, fastModels, {
    features: [createResearchFeature({ fetcher: slowFetcher, env: {} })],
  })

  const guest = createSession()
  await assert.rejects(
    chat.handle(guest, { type: 'research:start', payload: { topic: 'test' } }),
    { code: 'LOGIN_REQUIRED' },
  )
  await assert.rejects(
    chat.handle(guest, { type: 'research:list' }),
    { code: 'LOGIN_REQUIRED' },
  )

  const alice = await loginUser(chat, 'Alice')
  await assert.rejects(
    chat.handle(alice, { type: 'research:start', payload: { topic: '   ' } }),
    { code: 'RESEARCH_INVALID_TOPIC' },
  )

  const run1 = await chat.handle(alice, { type: 'research:start', payload: { topic: 'Task 1' } })
  const run2 = await chat.handle(alice, { type: 'research:start', payload: { topic: 'Task 2' } })
  await assert.rejects(
    chat.handle(alice, { type: 'research:start', payload: { topic: 'Task 3' } }),
    { code: 'RESEARCH_TOO_MANY_RUNS' },
  )

  // 另一个用户的并发额度不受 Alice 影响
  const bob = await loginUser(chat, 'Bob')
  const bobRun = await chat.handle(bob, { type: 'research:start', payload: { topic: 'Bob Task' } })
  assert.ok(bobRun.runId)

  await chat.handle(alice, { type: 'research:cancel', payload: { runId: run1.runId } })
  await chat.handle(alice, { type: 'research:cancel', payload: { runId: run2.runId } })
  await chat.handle(bob, { type: 'research:cancel', payload: { runId: bobRun.runId } })
  await Promise.all([
    waitForRunTerminal(alice, run1.runId),
    waitForRunTerminal(alice, run2.runId),
    waitForRunTerminal(bob, bobRun.runId),
  ])
})

test('群聊研究命令向成员发布启动确认与公开摘要，详细状态仅发送给所有者', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const models = {
    catalog: [{ id: 'demo', demo: true, available: true }],
    defaultAssistant: 'demo',
    async complete(_id, { fallback }) {
      const plan = fallback.startsWith('{') ? JSON.parse(fallback) : null
      if (plan?.tasks) return JSON.stringify({ ...plan, summary: '所有者节点调研计划 private-node-plan' })
      return fallback
    },
  }
  const chat = createChat(accounts, models, {
    features: [createResearchFeature({ fetcher: createMockFetcher(), env: {} })],
  })
  const alice = await loginUser(chat, 'Alice')
  const bob = await loginUser(chat, 'Bob')

  await chat.handle(alice, { type: 'send', payload: { to: bob.user.id, text: '/研究 私聊文本' } })
  assert.deepEqual((await chat.handle(alice, { type: 'research:list' })).runs, [])

  await chat.handle(alice, { type: 'send', payload: { to: null, text: '/研究 Rustack TCP' } })
  const { runs } = await chat.handle(alice, { type: 'research:list' })
  assert.equal(runs.length, 1)
  assert.equal(runs[0].topic, 'Rustack TCP')
  const { last, updates } = await waitForRunTerminal(alice, runs[0].runId)
  assert.equal(last.status, 'done')
  assert.match(last.plan.summary, /private-node-plan/)
  assert.ok(updates.some((run) => run.status === 'researching'))

  for (const session of [alice, bob]) {
    const researchMessages = session.events
      .map((event) => event.message)
      .filter((message) => message?.sender.id === 'ai:research')
    assert.ok(researchMessages.length > 2)
    assert.ok(researchMessages.every(({ messageId, conversationId }) => conversationId === 'room:general' && messageId === researchMessages[0].messageId))
    assert.equal(researchMessages[0].research.status, 'planning')
    assert.ok(researchMessages.some(({ research }) => research.status === 'researching' && research.total > 0))
    assert.equal(researchMessages.at(-1).research.status, 'done')
    if (session === alice) assert.equal(researchMessages.at(-1).research.runId, runs[0].runId)
    else assert.ok(researchMessages.every(({ research }) => !research.runId && !research.branches))
    assert.doesNotMatch(JSON.stringify(researchMessages.at(-1)), /private-node-plan/)
  }
  assert.ok(!bob.events.some((event) => event.type === 'research:update'))
  assert.deepEqual((await chat.handle(bob, { type: 'research:list' })).runs, [])
})

test('群聊研究命令与管理面板共享参数校验和每人并行上限', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const fetcher = async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.throwIfAborted()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const chat = createChat(accounts, createModels({ env: {} }), {
    features: [createResearchFeature({ fetcher, env: {} })],
  })
  const alice = await loginUser(chat, 'Alice')
  const bob = await loginUser(chat, 'Bob')
  t.after(() => {
    chat.disconnect(alice)
    chat.disconnect(bob)
  })
  const send = (session, text) => chat.handle(session, { type: 'send', payload: { to: null, text } })

  await send(alice, '/研究')
  await send(alice, `/研究 ${'a'.repeat(321)}`)
  assert.deepEqual((await chat.handle(alice, { type: 'research:list' })).runs, [])

  const panelRun = await chat.handle(alice, { type: 'research:start', payload: { topic: 'Panel task' } })
  await send(alice, '/research Chat task')
  await send(alice, '/研究 Extra task')
  await assert.rejects(
    chat.handle(alice, { type: 'research:start', payload: { topic: 'Extra panel task' } }),
    { code: 'RESEARCH_TOO_MANY_RUNS' },
  )
  const { runs } = await chat.handle(alice, { type: 'research:list' })
  assert.deepEqual(runs.map((run) => run.topic), ['Chat task', 'Panel task'])
  await send(bob, '/研究 Bob task')
  const bobRuns = (await chat.handle(bob, { type: 'research:list' })).runs
  assert.deepEqual(bobRuns.map((run) => run.topic), ['Bob task'])

  const messages = (session) => session.events
    .map((event) => event.message)
    .filter((message) => message?.sender.id === 'ai:research')
    .map((message) => message.text)
  assert.equal(messages(alice).filter((text) => /研究课题须为 1–320 个字符/.test(text)).length, 2)
  assert.ok(messages(alice).some((text) => /最多同时运行 2 个/.test(text)))
  assert.ok(!messages(bob).some((text) => /研究课题须为|最多同时运行/.test(text)))

  for (const [session, runId] of [[alice, panelRun.runId], [alice, runs[0].runId], [bob, bobRuns[0].runId]]) {
    await chat.handle(session, { type: 'research:cancel', payload: { runId } })
    const { last } = await waitForRunTerminal(session, runId)
    assert.equal(last.status, 'cancelled')
  }
  assert.ok(!messages(bob).some((text) => text.startsWith('【深度研究报告】')))
})


test('空证据研究保留外部失败信息并跳过报告模型调用', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  let reports = 0
  const models = {
    catalog: [{ id: 'fixture', available: true }], defaultAssistant: 'fixture',
    async complete(_id, { system, fallback }) {
      if (system.includes('Synthesizer Agent')) {
        reports += 1
        return '基于不存在证据生成的内容'
      }
      return fallback
    },
  }
  const chat = createChat(accounts, models, {
    features: [createResearchFeature({ fetcher: async () => new Response(null, { status: 403 }), env: {} })],
  })
  const alice = await loginUser(chat, 'Alice')
  const started = await chat.handle(alice, { type: 'research:start', payload: { topic: 'IM research', allowReplan: false } })
  const { last } = await waitForRunTerminal(alice, started.runId)
  assert.equal(last.status, 'done')
  assert.equal(last.evidence.length, 0)
  assert.equal(reports, 0)
  assert.match(last.report, /本次检索未获取外部引用/)
  assert.ok(last.researchers.every((branch) => branch.status === 'error' && branch.error.includes('403')))
})
