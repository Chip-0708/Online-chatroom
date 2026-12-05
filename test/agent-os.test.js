import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgentNodes } from '../server/agent-nodes.js'
import { openAccounts } from '../server/accounts.js'
import { createChat } from '../server/chat.js'
import { createModels } from '../server/ai-models.js'
import { agentOsFeature } from '../server/features/agent-os.js'
import { createToolRegistry } from '../server/agents/tools.js'
import { getPersona } from '../server/agents/personas.js'
import { MUTSUMI } from '../shared/ai.js'
import {
  autoDiscoverTools,
  createAlphaXivTools,
  createGitHubTools,
  createHuggingFaceTools,
  createSlurmTools,
  createTailscaleTools,
} from '../agent/ecosystem/tools.js'

const password = 'secret-password-123'

function mockSession(address = '10.0.0.10') {
  const events = []
  return {
    user: null,
    address,
    events,
    isOpen: () => true,
    send(event) {
      events.push(event)
    },
  }
}

function attachResponder(chat, nodeSession, handlers) {
  const originalSend = nodeSession.send.bind(nodeSession)
  nodeSession.send = (event) => {
    originalSend(event)
    if (event.type === 'node:call') {
      queueMicrotask(async () => {
        try {
          const fn = handlers[event.tool]
          if (!fn) throw new Error(`missing handler ${event.tool}`)
          const result = await fn(event.arguments ?? {})
          await chat.handle(nodeSession, { type: 'node:result', payload: { callId: event.callId, ok: true, result } })
        } catch (error) {
          await chat.handle(nodeSession, { type: 'node:result', payload: { callId: event.callId, ok: false, error: error.message } })
        }
      })
    }
  }
}

test('agent-nodes: 能力标签、元数据、心跳指标、健康路由与所有者隔离', async () => {
  let clock = 1_700_000_000_000
  const changes = []
  const registry = createAgentNodes({
    now: () => clock,
    onChange: (ownerId) => changes.push(ownerId),
  })

  const s1 = mockSession('10.0.0.11')
  const s2 = mockSession('10.0.0.12')
  const sBob = mockSession('10.0.0.13')

  const n1 = registry.attach(s1, { id: 'alice', name: 'Alice' }, {
    name: 'h100-a',
    capabilities: ['GPU', 'slurm', 'dit', 'gpu'],
    meta: { host: 'guian-01', region: 'guian', gpus: ['H100 80GB'] },
    heartbeatIntervalMs: 10_000,
    tools: [{ name: 'slurm_cluster_status', description: 'cluster status' }],
  })
  assert.deepEqual(n1.capabilities, ['gpu', 'slurm', 'dit'])
  assert.equal(n1.status, 'online')
  assert.equal(n1.meta.host, 'guian-01')

  registry.attach(s2, { id: 'alice', name: 'Alice' }, {
    name: 'h100-b',
    capabilities: ['gpu', 'slurm', 'vla'],
    meta: { host: 'guian-02', region: 'guian' },
    heartbeatIntervalMs: 10_000,
    tools: [{ name: 'slurm_cluster_status', description: 'cluster status' }],
  })
  registry.attach(sBob, { id: 'bob', name: 'Bob' }, {
    name: 'bob-gpu',
    capabilities: ['gpu', 'slurm'],
    tools: [{ name: 'slurm_cluster_status', description: 'cluster status' }],
  })

  // 心跳更新负载：h100-a 高负载，h100-b 低负载
  clock += 5_000
  const hbA = registry.heartbeat(s1, { metrics: { load: [12.5, 10.0, 8.0], gpuUtil: 92, activeJobs: 4 } })
  const hbB = registry.heartbeat(s2, { metrics: { load: [0.4, 0.3, 0.2], gpuUtil: 10, activeJobs: 0 } })
  assert.equal(hbA.metrics.gpuUtil, 92)
  assert.equal(hbB.metrics.activeJobs, 0)
  assert.ok(changes.filter((id) => id === 'alice').length >= 4)

  // findByCapability 优先返回更健康的 h100-b，且严格隔离 Bob 的节点
  const ranked = registry.findByCapability('alice', 'slurm', { tool: 'slurm_cluster_status' })
  assert.deepEqual(ranked.map((n) => n.name), ['h100-b', 'h100-a'])

  const caps = registry.listCapabilities('alice')
  assert.deepEqual(caps.map((c) => c.capability), ['dit', 'gpu', 'slurm', 'vla'])
  assert.equal(caps.find((c) => c.capability === 'gpu').onlineCount, 2)

  // 超过阈值未心跳变为 stale
  clock += 40_000
  registry.heartbeat(s2, { metrics: { load: [0.2], gpuUtil: 5 } })
  const listAfter = registry.list('alice')
  assert.equal(listAfter.find((n) => n.name === 'h100-a').status, 'stale')
  assert.equal(listAfter.find((n) => n.name === 'h100-b').status, 'online')
})

test('server/agents/tools.js: discover_nodes 与 call_node_tool 按 capability 自动路由', async () => {
  const registry = createAgentNodes()
  const s1 = mockSession('10.0.0.21')
  const s2 = mockSession('10.0.0.22')

  // 自动应答 node:call
  for (const [sess, label] of [[s1, 'heavy'], [s2, 'light']]) {
    sess.send = (event) => {
      if (event.type === 'node:call') {
        queueMicrotask(() => {
          registry.result(sess, { callId: event.callId, ok: true, result: { from: label, echo: event.arguments } })
        })
      }
    }
  }

  registry.attach(s1, { id: 'u1', name: 'Alice' }, {
    name: 'gpu-heavy',
    capabilities: ['gpu', 'dit'],
    metrics: { load: 8.5, gpuUtil: 95 },
    tools: [{ name: 'check_gpu', description: '检查 GPU' }],
  })
  registry.attach(s2, { id: 'u1', name: 'Alice' }, {
    name: 'gpu-light',
    capabilities: ['gpu', 'dit'],
    metrics: { load: 0.2, gpuUtil: 5 },
    tools: [{ name: 'check_gpu', description: '检查 GPU' }],
  })

  const mutsumi = getPersona(MUTSUMI.id)
  assert.ok(mutsumi.tools.includes('discover_nodes'))

  const controller = new AbortController()
  const tools = createToolRegistry(
    {
      persona: mutsumi,
      session: { user: { id: 'u1', name: 'Alice' } },
      conversationId: 'direct:u1',
      scope: 'direct',
      trigger: { messageId: 'm0' },
      controller,
      postAs: () => ({ messageId: 'm1' }),
    },
    {
      everyone: () => [],
      consent: new Set(),
      joinedAt: new Map(),
      publicLog: [],
      directLog: () => [],
      privateLog: () => [],
      todos: new Map(),
      counters: { todo: 0 },
      agentNodes: registry,
      isBotSender: () => false,
    },
  )

  const discovered = await tools.invoke('discover_nodes', { capability: 'dit' })
  assert.equal(discovered.owner, 'Alice')
  assert.deepEqual(discovered.nodes.map((n) => n.name), ['gpu-light', 'gpu-heavy'])

  const byQuery = await tools.invoke('discover_nodes', { query: 'heavy' })
  assert.deepEqual(byQuery.nodes.map((n) => n.name), ['gpu-heavy'])

  const routed = await tools.invoke('call_node_tool', { capability: 'gpu', tool: 'check_gpu', arguments: { id: 1 } })
  assert.equal(routed.node, 'gpu-light')
  assert.equal(routed.capability, 'gpu')
  assert.deepEqual(routed.result, { from: 'light', echo: { id: 1 } })

  const direct = await tools.invoke('call_node_tool', { node: 'gpu-heavy', tool: 'check_gpu', arguments: { id: 2 } })
  assert.equal(direct.node, 'gpu-heavy')
  assert.deepEqual(direct.result, { from: 'heavy', echo: { id: 2 } })
})

test('ecosystem/tools: Tailscale / GitHub / HuggingFace / alphaXiv / Slurm 与二次确认防注入', async () => {
  // 1. Tailscale
  const tsCalls = []
  const tsTools = Object.fromEntries(createTailscaleTools({
    exec: async (cmd, args) => {
      tsCalls.push([cmd, args])
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { HostName: 'bt-ops', DNSName: 'bt-ops.tail.ts.net.', TailscaleIPs: ['100.64.0.1'], OS: 'linux', Online: true },
            Peer: {
              k1: { HostName: 'h100-node', DNSName: 'h100.tail.ts.net.', TailscaleIPs: ['100.64.0.2'], OS: 'linux', Online: true, Active: true, CurAddr: '1.2.3.4:41641' },
              k2: { HostName: 'mac-air', DNSName: 'mac.tail.ts.net.', TailscaleIPs: ['100.64.0.3'], OS: 'macOS', Online: false },
            },
          }),
          stderr: '',
        }
      }
      if (args[0] === 'ping') {
        return {
          stdout: 'pong from h100-node (100.64.0.2) via 1.2.3.4:41641 in 12.4ms\npong from h100-node (100.64.0.2) via 1.2.3.4:41641 in 10.6ms\n',
          stderr: '',
        }
      }
      throw new Error('unexpected')
    },
  }).map((t) => [t.name, t]))

  const tsStatus = await tsTools.tailscale_status.run({ onlineOnly: true })
  assert.equal(tsStatus.onlinePeers, 1)
  assert.equal(tsStatus.peers[0].hostname, 'h100-node')

  const tsPing = await tsTools.tailscale_ping.run({ target: '100.64.0.2' })
  assert.equal(tsPing.reachable, true)
  assert.equal(tsPing.avgLatencyMs, 11.5)
  assert.deepEqual(tsCalls.at(-1), ['tailscale', ['ping', '-c', '3', '--', '100.64.0.2']])
  await assert.rejects(tsTools.tailscale_ping.run({ target: '100.64.0.2; rm -rf /' }), /非法/)
  await assert.rejects(tsTools.tailscale_ping.run({ target: '--help' }), /非法/)

  // 2. GitHub
  const ghTools = Object.fromEntries(createGitHubTools({
    preferGh: true,
    exec: async (cmd, args) => {
      assert.equal(cmd, 'gh')
      if (args[1].startsWith('user/repos')) {
        return { stdout: JSON.stringify([{ full_name: 'PhyAgentOS/PhyAgentOS-core', stargazers_count: 42, language: 'Python', open_issues_count: 3 }]), stderr: '' }
      }
      if (args[1].startsWith('repos/PhyAgentOS/PhyAgentOS-core/issues')) {
        return {
          stdout: JSON.stringify([
            { number: 12, title: 'Fix VLA latency', state: 'open', user: { login: 'alice' }, labels: [{ name: 'bug' }] },
            { number: 15, title: 'Add DiT backbone', state: 'open', user: { login: 'bob' }, pull_request: { url: 'https://api.github.com/...' } },
          ]),
          stderr: '',
        }
      }
      if (args[1].startsWith('search/code')) {
        return { stdout: JSON.stringify({ total_count: 1, items: [{ repository: { full_name: 'Enderfga/claw-orchestrator' }, path: 'src/router.ts', name: 'router.ts' }] }), stderr: '' }
      }
      throw new Error(`unexpected gh api ${args[1]}`)
    },
  }).map((t) => [t.name, t]))

  const repos = await ghTools.github_profile_repos.run({ limit: 5 })
  assert.equal(repos.repos[0].fullName, 'PhyAgentOS/PhyAgentOS-core')
  const ipr = await ghTools.github_repo_issues_prs.run({ repo: 'PhyAgentOS/PhyAgentOS-core' })
  assert.equal(ipr.issues.length, 1)
  assert.equal(ipr.pullRequests.length, 1)
  const searchCode = await ghTools.github_search_code.run({ query: 'orchestrator', repo: 'Enderfga/claw-orchestrator' })
  assert.equal(searchCode.items[0].path, 'src/router.ts')
  await assert.rejects(ghTools.github_repo_issues_prs.run({ repo: 'bad repo name' }), /非法/)

  // 3. HuggingFace
  const seenAuth = []
  const hfTools = Object.fromEntries(createHuggingFaceTools({
    env: { HF_TOKEN: 'hf_test_secret' },
    fetchFn: async (url, init) => {
      seenAuth.push(init?.headers?.Authorization)
      if (url.includes('/api/models?search=')) {
        return new Response(JSON.stringify([{ id: 'org/dit-world-model', downloads: 1200, likes: 88, pipeline_tag: 'text-to-video', tags: ['dit', 'world-model'] }]), { status: 200 })
      }
      if (url.includes('/api/models/org/dit-world-model')) {
        return new Response(JSON.stringify({ id: 'org/dit-world-model', author: 'org', downloads: 1200, likes: 88, tags: ['dit'] }), { status: 200 })
      }
      if (url.includes('/raw/main/README.md')) {
        return new Response('---\ntags: [dit]\n---\n# DiT World Model\nDemo readme.', { status: 200 })
      }
      if (url.includes('/api/whoami-v2')) {
        return new Response(JSON.stringify({ name: 'candlest', orgs: [{ name: 'PhyAgentOS' }] }), { status: 200 })
      }
      if (url.includes('/api/models?author=candlest')) {
        return new Response(JSON.stringify([{ id: 'candlest/vla-demo', downloads: 50, likes: 5 }]), { status: 200 })
      }
      if (url.includes('/api/datasets?author=candlest')) {
        return new Response(JSON.stringify([{ id: 'candlest/robot-trajs', downloads: 30, likes: 2 }]), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    },
  }).map((t) => [t.name, t]))

  const hfSearch = await hfTools.hf_search_models.run({ query: 'world model' })
  assert.equal(hfSearch.models[0].id, 'org/dit-world-model')
  const hfInfo = await hfTools.hf_model_info.run({ modelId: 'org/dit-world-model' })
  assert.match(hfInfo.readmePreview, /DiT World Model/)
  const hfMe = await hfTools.hf_whoami.run({})
  assert.equal(hfMe.username, 'candlest')
  assert.equal(hfMe.models[0].id, 'candlest/vla-demo')
  assert.ok(seenAuth.every((h) => h === 'Bearer hf_test_secret'))

  // 4. alphaXiv / arXiv
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <id>http://arxiv.org/abs/2502.12345v2</id>
      <title>World Action Models with DiT</title>
      <summary>A unified DiT world action model for VLA control.</summary>
      <published>2025-02-18T00:00:00Z</published>
      <author><name>Alice Zhang</name></author>
      <author><name>Bob Li</name></author>
      <category term="cs.RO" />
    </entry>
  </feed>`
  const axTools = Object.fromEntries(createAlphaXivTools({
    fetchFn: async () => new Response(atomXml, { status: 200 }),
  }).map((t) => [t.name, t]))

  const axSearch = await axTools.alphaxiv_search.run({ query: 'world action model' })
  assert.equal(axSearch.count, 1)
  assert.equal(axSearch.papers[0].alphaxivUrl, 'https://www.alphaxiv.org/abs/2502.12345')
  assert.equal(axSearch.papers[0].pdfUrl, 'https://arxiv.org/pdf/2502.12345v2.pdf')
  const axPaper = await axTools.alphaxiv_paper.run({ arxivId: '2502.12345v2' })
  assert.equal(axPaper.title, 'World Action Models with DiT')
  await assert.rejects(axTools.alphaxiv_paper.run({ arxivId: '../etc/passwd' }), /非法/)

  // 5. Slurm & 二次确认防注入
  let sbatchSubmitted = 0
  let lastSbatchScript = ''
  const slurmTools = Object.fromEntries(createSlurmTools({
    env: { USER: 'candlest' },
    exec: async (cmd, args, opts) => {
      if (cmd === 'sinfo') return { stdout: 'h100-01|gpu|idle|128|1024000|gpu:h100:8\n', stderr: '' }
      if (cmd === 'squeue' && args[0] === '-u') return { stdout: '9001|dit-guian-wam-vla-demo|R|gpu|00:02:11|00:10:00|1|h100-01\n', stderr: '' }
      if (cmd === 'squeue') return { stdout: '9001|dit-guian-wam-vla-demo|candlest|R|gpu|00:02:11|h100-01\n', stderr: '' }
      if (cmd === 'sbatch') {
        sbatchSubmitted += 1
        lastSbatchScript = opts?.input ?? ''
        return { stdout: '9002\n', stderr: '' }
      }
      throw new Error(`unexpected ${cmd}`)
    },
  }).map((t) => [t.name, t]))

  const cluster = await slurmTools.slurm_cluster_status.run({})
  assert.equal(cluster.nodeCount, 1)
  assert.equal(cluster.runningJobs, 1)
  const myJobs = await slurmTools.slurm_my_jobs.run({})
  assert.equal(myJobs.jobs[0].jobId, '9001')

  // 首次调用不提交，返回 token
  const step1 = await slurmTools.slurm_submit_dit_demo.run({ gpus: 2, partition: 'gpu' })
  assert.equal(step1.needs_confirmation, true)
  assert.equal(typeof step1.token, 'string')
  assert.equal(sbatchSubmitted, 0)

  // 篡改参数校验失败
  await assert.rejects(
    slurmTools.slurm_submit_dit_demo.run({ gpus: 4, partition: 'gpu', token: step1.token }),
    /不匹配|确认/,
  )
  assert.equal(sbatchSubmitted, 0)

  // 注入作业名被拒绝
  await assert.rejects(
    slurmTools.slurm_submit_dit_demo.run({ jobName: 'demo;rm -rf /' }),
    /非法/,
  )

  // 正确 token 执行提交，且 token 一次性消耗
  const step2 = await slurmTools.slurm_submit_dit_demo.run({ gpus: 2, partition: 'gpu', token: step1.token })
  assert.equal(step2.submitted, true)
  assert.equal(step2.jobId, '9002')
  assert.equal(sbatchSubmitted, 1)
  assert.match(lastSbatchScript, /#SBATCH --job-name=dit-guian-wam-vla-demo/)
  await assert.rejects(
    slurmTools.slurm_submit_dit_demo.run({ gpus: 2, partition: 'gpu', token: step1.token }),
    /无效|过期|确认/,
  )

  // 6. autoDiscoverTools 按宿主探测自动注册
  const discovered = await autoDiscoverTools({
    exec: async (cmd) => {
      if (cmd === 'tailscale' || cmd === 'sinfo') return { stdout: 'ok', stderr: '' }
      throw new Error('not installed')
    },
    env: {},
  })
  assert.equal(discovered.detected.tailscale, true)
  assert.equal(discovered.detected.slurm, true)
  assert.equal(discovered.detected.github, false)
  assert.equal(discovered.detected.hf, true)
  assert.equal(discovered.detected.alphaxiv, true)
  assert.ok(discovered.capabilities.includes('tailscale'))
  assert.ok(discovered.capabilities.includes('slurm'))
  assert.ok(discovered.capabilities.includes('dit'))
  assert.ok(discovered.capabilities.includes('research'))
})

test('server/features/agent-os.js: node:heartbeat、agentos:nodes 与 agentos:invoke 鉴权和跨用户隔离', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const chat = createChat(accounts, createModels({ env: {} }), { features: [agentOsFeature] })

  const alice = mockSession('10.0.0.3')
  const bob = mockSession('10.0.0.4')
  const aliceNode = mockSession('10.0.0.5')

  await chat.handle(alice, { type: 'register', payload: { name: 'Alice', password } })
  await chat.handle(bob, { type: 'register', payload: { name: 'Bob', password } })
  await chat.handle(alice, { type: 'login', payload: { name: 'Alice', password } })
  await chat.handle(bob, { type: 'login', payload: { name: 'Bob', password } })

  // 未登录用户不能访问 agentos:nodes / agentos:invoke；普通用户不能发 node:heartbeat
  const anon = mockSession('10.0.0.9')
  await assert.rejects(chat.handle(anon, { type: 'agentos:nodes' }), { code: 'LOGIN_REQUIRED' })
  await assert.rejects(chat.handle(anon, { type: 'agentos:invoke', payload: { node: 'x', tool: 'y' } }), { code: 'LOGIN_REQUIRED' })
  await assert.rejects(chat.handle(alice, { type: 'node:heartbeat', payload: {} }), { code: 'NOT_A_NODE' })

  for (const type of ['agentos:acp_manifest', 'agentos:acp_task', 'agentos:register_dormant']) {
    await assert.rejects(chat.handle(anon, { type }), { code: 'LOGIN_REQUIRED' })
  }

  // Alice 附着节点
  attachResponder(chat, aliceNode, {
    pnp_add: async () => ({ needs_confirmation: true, token: 'local-token' }),
    slurm_cluster_status: async (args) => ({ ok: true, partition: args.partition ?? 'all', gpus: 8 }),
  })
  await chat.handle(aliceNode, {
    type: 'node:attach',
    payload: {
      name: 'Alice',
      password,
      node: {
        name: 'h100-guian',
        capabilities: ['slurm', 'gpu', 'dit'],
        meta: { host: 'guian-h100', gpus: ['H100x8'] },
        tools: [{ name: 'slurm_cluster_status', description: 'Slurm 状态' }, { name: 'pnp_add' }],
      },
    },
  })

  // 节点心跳无需用户登录（publicRequests），但必须已附着
  const hb = await chat.handle(aliceNode, {
    type: 'node:heartbeat',
    payload: { metrics: { load: [1.2, 0.9, 0.7], gpuUtil: 35, activeJobs: 2 } },
  })
  assert.equal(hb.name, 'h100-guian')
  assert.equal(hb.metrics.gpuUtil, 35)
  assert.equal(hb.status, 'online')

  // Alice 查询 agentos:nodes
  const aliceNodes = await chat.handle(alice, { type: 'agentos:nodes', payload: { capability: 'slurm' } })
  assert.equal(aliceNodes.owner, 'Alice')
  assert.equal(aliceNodes.nodes.length, 1)
  assert.equal(aliceNodes.nodes[0].metrics.activeJobs, 2)
  assert.ok(aliceNodes.capabilities.some((c) => c.capability === 'dit'))

  // Alice 调用 agentos:invoke（精确节点名 & 按 capability 路由）
  const inv1 = await chat.handle(alice, {
    type: 'agentos:invoke',
    payload: { node: 'h100-guian', tool: 'slurm_cluster_status', arguments: { partition: 'gpu' } },
  })
  assert.equal(inv1.node, 'h100-guian')
  assert.equal(inv1.result.partition, 'gpu')
  assert.equal(typeof inv1.durationMs, 'number')

  const inv2 = await chat.handle(alice, {
    type: 'agentos:invoke',
    payload: { capability: 'dit', tool: 'slurm_cluster_status', arguments: {} },
  })
  assert.equal(inv2.node, 'h100-guian')
  assert.equal(inv2.capability, 'dit')
  assert.equal(inv2.result.gpus, 8)

  const manifest = await chat.handle(alice, { type: 'agentos:acp_manifest' })
  assert.equal(manifest.protocolVersion, 'acp/0.1')
  assert.equal(manifest.routingPolicy, 'ewma-latency+circuit-breaker+singleflight')
  assert.ok(manifest.tools.some(t => t.name === 'slurm_cluster_status'))
  assert.deepEqual((await chat.handle(bob, { type: 'agentos:acp_manifest' })).tools, [])
  const task = { task: '检查队列', capability: 'gpu', tool: 'slurm_cluster_status' }
  const acp = (session, payload) => chat.handle(session, { type: 'agentos:acp_task', payload })
  const cached = await acp(alice, task)
  assert.equal(cached.status, 'completed')
  assert.equal(cached.cached, true)
  assert.equal(cached.output.gpus, 8)
  assert.equal(cached.node, 'h100-guian')
  assert.equal(typeof cached.latencyMs, 'number')
  assert.ok(cached.taskId)
  assert.equal((await acp(alice, { task: 'pnp_add', node: 'h100-guian' })).status, 'needs_confirmation')
  assert.equal((await acp(bob, task)).status, 'failed')
  assert.equal((await acp(bob, { ...task, node: 'h100-guian' })).output.code, 'NODE_NOT_FOUND')
  const dormant = await chat.handle(alice, { type: 'agentos:register_dormant', payload: { name: 'sleeping' } })
  assert.equal(dormant.status, 'dormant')

  // Bob 跨用户隔离：看不到也调不到 Alice 的节点
  const bobNodes = await chat.handle(bob, { type: 'agentos:nodes' })
  assert.deepEqual(bobNodes.nodes, [])
  await assert.rejects(
    chat.handle(bob, { type: 'agentos:invoke', payload: { node: 'h100-guian', tool: 'slurm_cluster_status' } }),
    { code: 'NODE_NOT_FOUND' },
  )
  await assert.rejects(
    chat.handle(bob, { type: 'agentos:invoke', payload: { capability: 'slurm', tool: 'slurm_cluster_status' } }),
    { code: 'NODE_NOT_FOUND' },
  )
})

test('自适应心跳以成功上报为基准，重连延时使用全抖动', async () => {
  const { heartbeatPolicy, reconnectDelay } = await import('../agent/node.js')
  let time = 0
  const initial = { load: [1], memUsedPct: 30, activeJobs: 0, gpuUtil: 0 }
  const policy = heartbeatPolicy({ initial, heartbeatMs: 100, maxHeartbeatMs: 400, now: () => time, random: () => 0 })
  let sample = { ...initial, load: [1.2] }
  assert.equal(policy.shouldSend(sample), false)
  sample = { ...sample, load: [1.25] }
  assert.equal(policy.shouldSend(sample), true)
  policy.sent(sample, true)
  time += 79
  assert.equal(policy.shouldSend(sample), false)
  time++
  assert.equal(policy.shouldSend(sample), true)
  policy.sent(sample, false)
  time += 159
  assert.equal(policy.shouldSend(sample), false)
  assert.equal(policy.shouldSend({ ...sample, memUsedPct: 33 }), true)
  assert.equal(policy.shouldSend({ ...sample, gpuUtil: 5 }), true)
  assert.equal(policy.shouldSend({ ...sample, activeJobs: 1 }), true)
  assert.equal(reconnectDelay(0, () => 0.5), 1000)
  assert.equal(reconnectDelay(12, () => 0.5), 30000)
})

test('读取合并、独立取消、TTL、EWMA 与重新附着', async () => {
  let clock = 0
  const registry = createAgentNodes({ now: () => clock, cacheTtlMs: 100 })
  const session = mockSession()
  const spec = { name: 'cluster', capabilities: ['gpu'], mode: 'on-demand', tools: [{ name: 'slurm_cluster_status' }] }
  const owner = { id: 'a' }
  const node = registry.registerDormant(owner.id, spec)
  assert.equal(node.status, 'dormant')
  const attached = registry.attach(session, owner, spec)
  assert.equal(attached.id, node.id)
  const call = (args, options) => registry.callByCapability(owner.id, 'gpu', spec.tools[0].name, args, options)
  const controller = new AbortController()
  const first = call({ x: 1, y: 2 }, { signal: controller.signal })
  const second = call({ y: 2, x: 1 })
  assert.equal(session.events.length, 1)
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(registry.list(owner.id)[0].inflightCalls, 1)
  clock = 40
  registry.result(session, { callId: session.events[0].callId, ok: true, result: 'one' })
  assert.equal((await second).result, 'one')
  assert.equal((await call({ x: 1, y: 2 })).cached, true)
  clock += 101
  const third = call({ x: 1, y: 2 })
  clock += 120
  registry.result(session, { callId: session.events[1].callId, ok: true, result: 'two' })
  assert.equal((await third).result, 'two')
  assert.equal(registry.list(owner.id)[0].callDurationEwmaMs, 50)
  registry.detach(session, { keepDormant: true })
  assert.equal(registry.list(owner.id)[0].status, 'dormant')
  registry.attach(session, owner, spec)
  const fresh = call({ x: 1, y: 2 })
  assert.equal(session.events.length, 3)
  registry.result(session, { callId: session.events[2].callId, ok: true, result: 'fresh' })
  assert.equal((await fresh).result, 'fresh')
})

test('熔断持续 30 秒，半开只允许一次探测', async () => {
  let clock = 0
  const registry = createAgentNodes({ now: () => clock })
  const [broken, other] = [mockSession(), mockSession()]
  for (const [session, name] of [[broken, 'a'], [other, 'b']]) {
    registry.attach(session, { id: 'u' }, { name, capabilities: ['gpu'], tools: [{ name: 'check_gpu' }] })
  }
  const call = () => registry.call('u', 'a', 'check_gpu')
  for (let i = 0; i < 3; i++) {
    const pending = call()
    registry.result(broken, { callId: broken.events.at(-1).callId, ok: false })
    await assert.rejects(pending, { code: 'NODE_TOOL_ERROR' })
  }
  assert.equal(registry.list('u')[0].circuitState, 'open')
  assert.equal(registry.findByCapability('u', 'gpu')[0].name, 'b')
  const routed = registry.callByCapability('u', 'gpu', 'check_gpu')
  registry.result(other, { callId: other.events[0].callId, ok: true })
  assert.equal((await routed).node, 'b')
  clock += 30000
  const probe = call()
  assert.equal(registry.list('u')[0].circuitState, 'half-open')
  await assert.rejects(async () => call(), { code: 'CIRCUIT_OPEN' })
  registry.result(broken, { callId: broken.events.at(-1).callId, ok: true })
  await probe
  assert.equal(registry.list('u')[0].circuitState, 'closed')
})

test('生态工具发现、参数确认与 H100 单次 SSH 查询', async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'agent-os-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const script = join(home, '.agents/skills/pnp-todo/scripts/pnp.py')
  await mkdir(join(home, '.agents/skills/pnp-todo/scripts'), { recursive: true })
  await writeFile(script, '')
  await mkdir(join(home, '.gemini/config/skills/test'), { recursive: true })
  await writeFile(join(home, '.gemini/config/skills/test/SKILL.md'), '---\nname: test\ndescription: >\n  Local\n  inventory\n---\n')
  await mkdir(join(home, '.ssh'))
  await writeFile(join(home, '.ssh/config'), 'Host other h100\n  HostName compute.example\n')
  const calls = []
  const { tools } = await autoDiscoverTools({ home, env: {}, exec: async (cmd, args, options) => {
    calls.push({ cmd, args, options })
    if (cmd === 'codex') return { stdout: 'ok' }
    if (cmd === 'python3') return { stdout: args[1] === 'list' ? '[{"title":"todo"}]' : 'ok' }
    if (cmd === 'ssh') return { stdout: args.at(-1).includes('sbatch') ? '123;cluster\n' : 'n1|gpu|idle|8|1024|gpu:1\n---\n77|demo|me|R|gpu|0:01|n1\n' }
    throw new Error('missing')
  } })
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool.run]))
  const inventory = await byName.list_local_skills()
  assert.ok(inventory.clis.includes('codex'))
  assert.ok(inventory.skills.some(s => s.name === 'test' && s.description === 'Local inventory'))
  assert.deepEqual(await byName.pnp_list(), [{ title: 'todo' }])
  assert.deepEqual(calls.at(-1).args, [script, 'list', '--json'])
  const args = { title: '周报', due: '2026-12-07', category: '研究' }
  const pending = await byName.pnp_add(args)
  assert.equal(pending.needs_confirmation, true)
  assert.equal(calls.filter(c => c.args[1] === 'add').length, 0)
  await assert.rejects(byName.pnp_add({ ...args, due: '2026-02-31' }))
  await assert.rejects(byName.pnp_add({ ...args, category: '改', token: pending.token }))
  await byName.pnp_add({ ...args, token: pending.token })
  assert.equal(calls.at(-1).cmd, 'python3')
  await assert.rejects(byName.pnp_add({ ...args, token: pending.token }))
  const run = { cli: 'codex', prompt: '--help' }
  const permit = await byName.run_acp_agent_cli(run)
  await assert.rejects(byName.run_acp_agent_cli({ ...run, cli: 'bash' }))
  await byName.run_acp_agent_cli({ ...run, token: permit.token })
  assert.ok(calls.at(-1).args.includes('read-only'))
  const status = await byName.h100_ondemand_status()
  assert.equal(status.nodeCount, 1)
  assert.equal(status.queuePreview[0].jobId, '77')
  assert.equal(calls.filter(c => c.cmd === 'ssh').length, 1)
  const submit = await byName.h100_ondemand_submit_dit({ gpus: 2 })
  assert.equal(calls.filter(c => c.cmd === 'ssh').length, 1)
  assert.equal((await byName.h100_ondemand_submit_dit({ gpus: 2, token: submit.token })).jobId, '123')
  assert.match(calls.at(-1).options.input, /#SBATCH --gpus=2/)
})
