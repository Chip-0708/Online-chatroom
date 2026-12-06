import { randomUUID } from 'node:crypto'
import { Annotation, END, Send, START, StateGraph } from '@langchain/langgraph'
import { PUBLIC_CONVERSATION, privateConversationId } from '../../shared/messages.js'

const MAX_TOPIC_LEN = 320
const MAX_CONCURRENT_RUNS = 2
const MAX_HISTORY_PER_USER = 12
const FETCH_TIMEOUT_MS = 10_000
const MAX_RUN_EVIDENCE = 14
const REPORT_MAX_BYTES = 12000

const SOURCES = ['arxiv', 'github', 'huggingface']
const RESEARCH_STATE = Annotation.Root({
  branches: Annotation(),
  results: Annotation({ reducer: (previous, next) => previous.concat(next), default: () => [] }),
})
const STAGE_ORDER = ['planner', 'researcher', 'verifier', 'synthesizer']

function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeArxivId(raw) {
  const value = String(raw ?? '').trim()
  const match = value.match(/(?:abs\/|pdf\/)?([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)/i)
  return match ? match[1] : value.replace(/^https?:\/\/arxiv\.org\/abs\//i, '').replace(/\.pdf$/i, '')
}

/**
 * 解析 arXiv Atom XML 响应，生成带 alphaXiv 链接的论文证据列表。
 */
export function parseArxivXml(xml, limit = 6) {
  if (typeof xml !== 'string' || !xml.includes('<entry>')) return []
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? []
  const results = []
  for (const entry of entries) {
    if (results.length >= limit) break
    const rawId = entry.match(/<id>([\s\S]*?)<\/id>/)?.[1] ?? ''
    const title = decodeXmlEntities(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '').slice(0, 160)
    const summary = decodeXmlEntities(entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? '')
    const published = (entry.match(/<published>([\s\S]*?)<\/published>/)?.[1] ?? '').trim()
    const year = published.slice(0, 4) || 'N/A'
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .map((m) => decodeXmlEntities(m[1]))
      .filter(Boolean)
      .slice(0, 5)
    const arxivId = normalizeArxivId(rawId)
    if (!title || !arxivId) continue
    const baseId = arxivId.replace(/v\d+$/i, '')
    results.push({
      id: `arxiv:${baseId}`,
      source: 'arxiv',
      arxivId: baseId,
      title,
      authors,
      year,
      published,
      summary: summary.slice(0, 420),
      url: `https://www.alphaxiv.org/abs/${baseId}`,
      arxivUrl: `https://arxiv.org/abs/${baseId}`,
      alphaxivUrl: `https://www.alphaxiv.org/abs/${baseId}`,
    })
  }
  return results
}

function extractKeywords(topic) {
  const clean = String(topic ?? '').trim()
  const englishTokens = clean.match(/[A-Za-z0-9][A-Za-z0-9._+-]{1,}/g) ?? []
  const uniqueEn = [...new Set(englishTokens.map((t) => t.trim()))]
  if (uniqueEn.length >= 2) {
    return uniqueEn.slice(0, 6).join(' ')
  }
  // 常见中文研究主题映射，确保外部英文学术/开源检索有高召回
  const dictionary = [
    [/世界模型|world\s*model/i, 'world model'],
    [/具身|vla|视觉语言动作/i, 'VLA embodied AI'],
    [/多智能体|multi[- ]?agent/i, 'multi-agent orchestrator'],
    [/智能体操作系统|agent\s*os/i, 'Agent OS'],
    [/覆盖网络|overlay/i, 'overlay network'],
    [/用户态\s*tcp|rustack|tcp/i, 'userspace TCP'],
    [/深度研究|deep\s*research/i, 'deep research agent'],
    [/强化学习|rlhf|grpo/i, 'reinforcement learning LLM'],
    [/推理|reasoning/i, 'LLM reasoning'],
    [/扩散|diffusion/i, 'diffusion model'],
    [/语音|asr|tts/i, 'speech recognition ASR'],
    [/知识图谱|rag|检索增强/i, 'retrieval augmented generation'],
  ]
  const mapped = []
  for (const [pattern, term] of dictionary) {
    if (pattern.test(clean)) mapped.push(term)
  }
  if (mapped.length > 0) return [...new Set([...uniqueEn, ...mapped])].slice(0, 5).join(' ')
  return clean.slice(0, 80)
}

function buildFallbackPlan(topic) {
  const query = extractKeywords(topic)
  return {
    summary: '分别检索学术论文、开源实现和模型。',
    tasks: [
      { source: 'arxiv', question: `${topic} 有哪些代表性学术方法？`, query },
      { source: 'github', question: `${topic} 有哪些开源实现？`, query },
      { source: 'huggingface', question: `${topic} 有哪些公开可用的模型？`, query: query.split(/\s+/).slice(0, 3).join(' ') },
    ],
  }
}

function safeParseJson(text) {
  if (typeof text !== 'string') return null
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const raw = fenced ? fenced[1].trim() : text.trim()
  try {
    return JSON.parse(raw)
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

function sanitizePlan(parsed, fallback) {
  if (!Array.isArray(parsed?.tasks)) return fallback
  const tasks = parsed.tasks.flatMap((item) => {
    const question = typeof item?.question === 'string' ? item.question.trim().slice(0, 160) : ''
    const query = typeof item?.query === 'string' ? item.query.trim().slice(0, 120) : ''
    if (!question || !query || !SOURCES.includes(item.source)) return []
    return [{ source: item.source, question, query }]
  }).slice(0, 4)
  if (tasks.length < 2) return fallback
  return {
    summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim().slice(0, 240) : fallback.summary,
    tasks,
  }
}

function buildFallbackVerification(topic, plan, evidence) {
  const counts = {
    arxiv: evidence.filter((e) => e.source === 'arxiv').length,
    github: evidence.filter((e) => e.source === 'github').length,
    huggingface: evidence.filter((e) => e.source === 'huggingface').length,
  }
  const total = evidence.length
  const gaps = []
  if (counts.arxiv === 0) gaps.push('缺少 arXiv / alphaXiv 一手学术论文证据，需补充宽泛英文关键词检索。')
  if (counts.github === 0) gaps.push('缺少 GitHub 开源代码仓库证据，无法交叉验证工程实现活跃度。')
  if (counts.huggingface === 0) gaps.push('缺少 HuggingFace 开源模型权重信息，模型生态覆盖不足。')

  const needsReplan = total < 3 || (counts.arxiv === 0 && counts.github === 0)
  const score = Math.max(25, Math.min(98, 40 + counts.arxiv * 12 + counts.github * 10 + counts.huggingface * 8 - gaps.length * 8))

  const citationChecks = evidence.slice(0, 10).map((item, idx) => ({
    ref: `[${idx + 1}]`,
    id: item.id,
    title: item.title,
    source: item.source,
    url: item.url,
    status: 'retrieved',
    note: item.source === 'arxiv'
      ? `arXiv:${item.arxivId} (${item.year}) · alphaXiv 可直达`
      : item.source === 'github'
        ? `GitHub 开源项目 · ★ ${item.stars ?? 0}`
        : `HuggingFace 模型 · ↓ ${item.downloads ?? 0}`,
  }))

  const suggestions = []
  if (needsReplan) {
    suggestions.push(`建议放宽检索词并触发一轮补充检索，补齐${gaps.length ? '缺失数据源' : '一手证据数量'}。`)
  } else {
    suggestions.push('所有关键断言均须严格绑定下方已核验引用编号 [1]..[N]，禁止引入未检索到的数字或论文 ID。')
    if (gaps.length > 0) suggestions.push('对缺失数据源维度在报告中明确标注“本次检索未命中”，避免臆测。')
  }

  return {
    score,
    verdict: score >= 75 ? 'pass' : score >= 50 ? 'partial' : 'needs_replan',
    needsReplan,
    replanQuery: needsReplan ? extractKeywords(topic).split(/\s+/).slice(0, 2).join(' ') || topic.slice(0, 40) : '',
    gaps,
    contradictions: [],
    suggestions,
    citationChecks,
    summary: needsReplan
      ? `证据覆盖评分 ${score}/100：当前仅命中 ${total} 条证据（arXiv ${counts.arxiv} / GitHub ${counts.github} / HF ${counts.huggingface}），存在关键信息缺口，建议触发补充检索。`
      : `证据覆盖评分 ${score}/100：已检索 ${total} 条外部条目（arXiv ${counts.arxiv} / GitHub ${counts.github} / HF ${counts.huggingface}）。`,
  }
}

function sanitizeVerification(parsed, topic, plan, evidence) {
  const fallback = buildFallbackVerification(topic, plan, evidence)
  if (!parsed || typeof parsed !== 'object') return fallback
  const score = Number.isFinite(Number(parsed.score))
    ? Math.max(0, Math.min(100, Math.round(Number(parsed.score))))
    : fallback.score
  const clean = (items, fallbackList) => Array.isArray(items)
    ? items.filter((item) => typeof item === 'string').map((item) => item.trim().slice(0, 140)).filter(Boolean).slice(0, 5)
    : fallbackList
  const gaps = clean(parsed.gaps, fallback.gaps)
  const contradictions = clean(parsed.contradictions, [])
  const suggestions = clean(parsed.suggestions, fallback.suggestions)
  const needsReplan = typeof parsed.needsReplan === 'boolean' ? parsed.needsReplan : fallback.needsReplan
  const replanQuery = typeof parsed.replanQuery === 'string' && parsed.replanQuery.trim()
    ? parsed.replanQuery.trim().slice(0, 100)
    : fallback.replanQuery
  return {
    score,
    verdict: needsReplan ? 'needs_replan' : score >= 75 ? 'pass' : 'partial',
    needsReplan,
    replanQuery,
    gaps,
    contradictions,
    suggestions,
    citationChecks: fallback.citationChecks,
    summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim().slice(0, 280) : fallback.summary,
  }
}

function buildFallbackReport({ topic, plan, evidence, verification, nodeContext, replanned }) {
  const papers = evidence.filter((e) => e.source === 'arxiv')
  const repos = evidence.filter((e) => e.source === 'github')
  const models = evidence.filter((e) => e.source === 'huggingface')

  const refIndex = new Map()
  evidence.forEach((item, idx) => refIndex.set(item.id, idx + 1))

  const lines = []
  lines.push(`# ${topic} — Multi-Agent Deep Research 深度调研报告`)
  lines.push('')
  lines.push('## 1. 执行摘要')
  lines.push('')
  lines.push(
    `本次调研由 **Planner → Parallel Researcher Swarm → Critic/Verifier → Synthesizer** 四阶段闭环完成`
    + `${replanned ? '（含 Verifier 触发的 1 轮 Bounded Replanning 补充检索）' : ''}，`
    + `共检索 **${evidence.length} 条外部证据条目**（arXiv/alphaXiv 论文 ${papers.length} 篇、GitHub 仓库 ${repos.length} 个、HuggingFace 模型 ${models.length} 个），`
    + `证据覆盖评分 **${verification.score}/100**。`,
  )
  lines.push('')
  lines.push('### 规划拆解的子问题')
  for (const [i, task] of plan.tasks.entries()) {
    lines.push(`${i + 1}. ${task.question}`)
  }
  lines.push('')

  lines.push('## 2. 核心技术与生态对比表')
  lines.push('')
  lines.push('| 维度 | 代表证据 | 核心特征 / 指标 | 来源与链接 |')
  lines.push('| --- | --- | --- | --- |')
  if (papers.length > 0) {
    for (const p of papers.slice(0, 4)) {
      const idx = refIndex.get(p.id)
      const authorStr = p.authors?.slice(0, 2).join(', ') || 'Unknown'
      lines.push(`| 学术前沿 | ${p.title.replace(/\|/g, '/')} | ${p.year} · ${authorStr} · arXiv:${p.arxivId} | [${idx}] [alphaXiv](${p.url}) |`)
    }
  } else {
    lines.push('| 学术前沿 | 本次检索未命中 arXiv 论文 | 建议更换英文精准术语重试 | — |')
  }
  if (repos.length > 0) {
    for (const r of repos.slice(0, 3)) {
      const idx = refIndex.get(r.id)
      lines.push(`| 开源工程 | ${r.title.replace(/\|/g, '/')} | ★ ${r.stars ?? 0} · ${r.language || 'Multi-lang'} | [${idx}] [GitHub](${r.url}) |`)
    }
  } else {
    lines.push('| 开源工程 | 本次检索未命中 GitHub 项目 | 可能受限于匿名速率或关键词 | — |')
  }
  if (models.length > 0) {
    for (const m of models.slice(0, 3)) {
      const idx = refIndex.get(m.id)
      lines.push(`| 开源模型 | ${m.title.replace(/\|/g, '/')} | ↓ ${m.downloads ?? 0} · ♥ ${m.likes ?? 0} | [${idx}] [HuggingFace](${m.url}) |`)
    }
  } else {
    lines.push('| 开源模型 | 本次检索未命中 HuggingFace 模型 | 可尝试细分模型家族关键词 | — |')
  }
  lines.push('')

  lines.push('## 3. 关键论文与 alphaXiv 精读线索')
  lines.push('')
  if (papers.length > 0) {
    for (const p of papers) {
      const idx = refIndex.get(p.id)
      lines.push(`- **[${idx}] ${p.title}** (${p.year}, arXiv:${p.arxivId}) — ${p.authors?.join(', ') || 'Unknown'}  `)
      lines.push(`  摘要要点：${p.summary || '暂无摘要。'}  `)
      lines.push(`  阅读链接：[alphaXiv](${p.url}) · [arXiv](${p.arxivUrl})`)
    }
  } else {
    lines.push('- 本轮外部检索未返回匹配的 arXiv 论文条目，建议在课题中加入具体英文术语（如算法名、基准名）后重新执行。')
  }
  lines.push('')

  lines.push('## 4. GitHub 与 HuggingFace 开源生态')
  lines.push('')
  if (repos.length > 0) {
    lines.push('### GitHub 代表性仓库')
    for (const r of repos) {
      const idx = refIndex.get(r.id)
      lines.push(`- **[${idx}] [${r.title}](${r.url})**（★ ${r.stars ?? 0}${r.language ? ` · ${r.language}` : ''}）：${r.summary || '暂无项目描述。'}`)
    }
    lines.push('')
  }
  if (models.length > 0) {
    lines.push('### HuggingFace 代表性模型')
    for (const m of models) {
      const idx = refIndex.get(m.id)
      lines.push(`- **[${idx}] [${m.title}](${m.url})**（下载 ${m.downloads ?? 0} · 点赞 ${m.likes ?? 0}${m.pipelineTag ? ` · ${m.pipelineTag}` : ''}）`)
    }
    lines.push('')
  }
  if (repos.length === 0 && models.length === 0) {
    lines.push('- 本次检索未命中 GitHub 仓库或 HuggingFace 模型，可能处于离线/受限网络环境。')
    lines.push('')
  }

  if (nodeContext.length > 0) {
    lines.push('## 5. 本地覆盖网络节点协同建议')
    lines.push('')
    lines.push(`当前在线 Agent 节点共 ${nodeContext.length} 个，可直接承接本地实验验证或日志采集：`)
    for (const node of nodeContext) {
      const toolNames = (node.tools ?? []).map((t) => `\`${t.name}\``).join('、') || '无声明工具'
      lines.push(`- **${node.name}**（${node.ip || 'overlay'}）：可用工具 ${toolNames}`)
    }
    lines.push('')
  }

  lines.push(`## ${nodeContext.length > 0 ? '6' : '5'}. 证据评估、风险与开放问题`)
  lines.push('')
  lines.push(`- **核验结论**：${verification.summary}`)
  if (verification.gaps.length > 0) {
    for (const gap of verification.gaps) lines.push(`- **信息缺口**：${gap}`)
  }
  if (verification.contradictions.length > 0) {
    for (const c of verification.contradictions) lines.push(`- **潜在矛盾**：${c}`)
  }
  for (const s of verification.suggestions) {
    lines.push(`- **审稿建议**：${s}`)
  }
  lines.push('')

  lines.push(`## ${nodeContext.length > 0 ? '7' : '6'}. 完整引用列表`)
  lines.push('')
  if (evidence.length > 0) {
    evidence.forEach((item, idx) => {
      const tag = item.source === 'arxiv' ? `arXiv:${item.arxivId}` : item.source === 'github' ? 'GitHub' : 'HuggingFace'
      lines.push(`${idx + 1}. [${item.title}](${item.url}) — *${tag}*`)
    })
  } else {
    lines.push('1. 本次调研处于离线降级模式，未获取外部实时引用。')
  }

  return lines.join('\n')
}

function buildPublishSummary(run, { includePlan = false } = {}) {
  const papers = run.evidence.filter((e) => e.source === 'arxiv').slice(0, 2)
  const repos = run.evidence.filter((e) => e.source === 'github').slice(0, 2)
  const models = run.evidence.filter((e) => e.source === 'huggingface').slice(0, 1)
  const parts = [
    `【深度研究报告】${run.topic}`,
    `证据覆盖评分：${run.verification?.score ?? '-'} / 100 · 证据：${run.evidence.length} 条${run.replanned ? '（含补充检索）' : ''}`,
  ]
  if (includePlan && run.plan?.summary) parts.push(`概览：${run.plan.summary}`)
  if (papers.length > 0) {
    parts.push('关键论文：')
    for (const p of papers) parts.push(`- ${p.title} (${p.year}) ${p.url}`)
  }
  if (repos.length > 0) {
    parts.push('开源项目：')
    for (const r of repos) parts.push(`- ${r.title} (★${r.stars ?? 0}) ${r.url}`)
  }
  if (models.length > 0) {
    parts.push('开源模型：')
    for (const m of models) parts.push(`- ${m.title} ${m.url}`)
  }
  return parts.join('\n').slice(0, 1950)
}

function dedupeEvidence(items) {
  const map = new Map()
  for (const item of items) {
    if (!item?.id) continue
    if (!map.has(item.id)) map.set(item.id, item)
  }
  return [...map.values()]
}

async function fetchWithTimeout(fetcher, url, options = {}, signal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  return fetcher(url, { ...options, signal: combined })
}

async function searchArxiv(query, { fetcher, signal, limit = 5 }) {
  const q = encodeURIComponent(query)
  const url = `https://export.arxiv.org/api/query?search_query=all:${q}&start=0&max_results=${limit}&sortBy=relevance&sortOrder=descending`
  const res = await fetchWithTimeout(fetcher, url, {
    headers: { 'User-Agent': 'Wired-DeepResearch/1.0 (mailto:research@wired.local)' },
  }, signal)
  if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`)
  const xml = await res.text()
  return parseArxivXml(xml, limit)
}

async function searchGithub(query, { fetcher, signal, env, limit = 4 }) {
  const q = encodeURIComponent(query)
  const url = `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=${limit}`
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Wired-DeepResearch/1.0',
  }
  const token = env?.GITHUB_TOKEN?.trim()
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetchWithTimeout(fetcher, url, { headers }, signal)
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const data = await res.json()
  const items = Array.isArray(data?.items) ? data.items : []
  return items.slice(0, limit).map((repo) => ({
    id: `github:${repo.full_name ?? repo.id}`,
    source: 'github',
    title: String(repo.full_name || repo.name || 'unknown').slice(0, 160),
    summary: String(repo.description ?? '').slice(0, 320),
    stars: Number(repo.stargazers_count ?? 0),
    forks: Number(repo.forks_count ?? 0),
    language: repo.language || '',
    updatedAt: repo.updated_at || '',
    url: repo.html_url || `https://github.com/${repo.full_name}`,
  }))
}

async function searchHuggingFace(query, { fetcher, signal, limit = 4 }) {
  const q = encodeURIComponent(query)
  const url = `https://huggingface.co/api/models?search=${q}&sort=downloads&direction=-1&limit=${limit}`
  const res = await fetchWithTimeout(fetcher, url, {
    headers: { 'User-Agent': 'Wired-DeepResearch/1.0' },
  }, signal)
  if (!res.ok) throw new Error(`HuggingFace HTTP ${res.status}`)
  const items = await res.json()
  if (!Array.isArray(items)) return []
  return items.slice(0, limit).map((model) => {
    const modelId = model.id || model.modelId || 'unknown'
    return {
      id: `hf:${modelId}`,
      source: 'huggingface',
      title: String(modelId).slice(0, 160),
      summary: model.pipeline_tag
        ? `任务类型：${model.pipeline_tag} · 标签：${(model.tags ?? []).slice(0, 4).join(', ')}`
        : `标签：${(model.tags ?? []).slice(0, 5).join(', ')}`,
      downloads: Number(model.downloads ?? 0),
      likes: Number(model.likes ?? 0),
      pipelineTag: model.pipeline_tag || '',
      url: `https://huggingface.co/${modelId}`,
    }
  })
}

function createInitialStages() {
  return STAGE_ORDER.map((id) => ({
    id,
    label: id === 'planner'
      ? 'Planner · 课题规划'
      : id === 'researcher'
        ? 'Researcher Swarm · 并行检索'
        : id === 'verifier'
          ? 'Verifier · 证据评估'
          : 'Synthesizer · 报告撰写',
    status: 'pending', // pending | running | done | error | cancelled
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    detail: '',
  }))
}

function runDetails(run) {
  return {
    runId: run.runId,
    ownerId: run.ownerId,
    ownerName: run.ownerName,
    topic: run.topic,
    providerId: run.providerId,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
    replanned: run.replanned,
    nodeContext: run.nodeContext.map(({ name, ip, tools }) => ({
      name, ip, tools: tools.slice(0, 6).map(({ name }) => ({ name })),
    })),
    stages: run.stages.map((s) => ({ ...s })),
    plan: run.plan,
    researchers: run.researchers.map((branch) => ({ ...branch })),
    sourceStats: { ...run.sourceStats },
    evidence: run.evidence,
    verification: run.verification,
    report: run.report,
    error: run.error,
  }
}

function runSummary({ runId, topic, providerId, status, createdAt, updatedAt, finishedAt }) {
  return { runId, topic, providerId, status, createdAt, updatedAt, finishedAt }
}

export function createResearchFeature({
  fetcher = globalThis.fetch,
  env = process.env,
} = {}) {
  return function researchFeature(ctx) {
    const { models, agentNodes, online, broadcast, sendTo, ChatError } = ctx

    /** @type {Map<string, Map<string, any>>} userId -> (runId -> run) */
    const userRuns = new Map()
    /** @type {Map<string, AbortController>} runId -> controller */
    const controllers = new Map()

    function getUserStore(userId) {
      let store = userRuns.get(userId)
      if (!store) {
        store = new Map()
        userRuns.set(userId, store)
      }
      return store
    }

    function activeCountForUser(userId) {
      const store = userRuns.get(userId)
      if (!store) return 0
      let count = 0
      for (const run of store.values()) {
        if (['planning', 'researching', 'verifying', 'synthesizing'].includes(run.status)) count += 1
      }
      return count
    }

    function emitUpdate(run) {
      run.updatedAt = new Date().toISOString()
      sendTo(run.ownerId, { type: 'research:update', run: runDetails(run) })
      if (run.card) publishCard(run, 'message:update')
    }

    function publishCard(run, type) {
      const research = {
        topic: run.topic,
        status: run.status,
        settled: run.researchers.filter((branch) => ['done', 'error', 'cancelled'].includes(branch.status)).length,
        total: run.researchers.length,
      }
      const message = {
        ...run.card,
        text: run.status === 'done' ? buildPublishSummary(run) : '',
        research,
      }
      for (const session of online.values()) {
        if (!session.isOpen()) continue
        const owned = session.user.id === run.ownerId
        session.send({ type, message: owned ? { ...message, research: { ...research, runId: run.runId } } : message })
      }
    }

    function setStage(run, stageId, patch) {
      const stage = run.stages.find((s) => s.id === stageId)
      if (!stage) return
      Object.assign(stage, patch)
    }

    function resolveProviderId(requested) {
      const catalog = models?.catalog ?? []
      if (typeof requested === 'string' && requested.trim()) {
        const hit = catalog.find((p) => p.id === requested.trim() && p.available)
        if (hit) return hit.id
      }
      if (models?.defaultAssistant && catalog.some((p) => p.id === models.defaultAssistant && p.available)) {
        return models.defaultAssistant
      }
      return 'demo'
    }

    async function callModel(providerId, { system, input, fallback, signal, maxTokens = 1100 }) {
      if (!models || providerId === 'demo') {
        if (models && providerId === 'demo') {
          try {
            return await models.complete('demo', { system, input, fallback, signal, maxTokens })
          } catch (error) {
            if (signal?.aborted) throw error
            return fallback
          }
        }
        return fallback
      }
      try {
        return await models.complete(providerId, { system, input, fallback, signal, maxTokens })
      } catch (error) {
        if (signal?.aborted) throw error
        // 外部模型临时不可达或额度不足时，优雅降级至结构化合成器
        return fallback
      }
    }

    const searchers = { arxiv: searchArxiv, github: searchGithub, huggingface: searchHuggingFace }

    async function runResearchSwarm(run, tasks, { signal, limit, round }) {
      const branches = tasks.map((task, index) => ({
        ...task, branchId: `${round}-${index + 1}`, round, status: 'pending',
        finding: '', evidenceIds: [], mode: 'sources', error: null,
      }))
      run.researchers.push(...branches)
      emitUpdate(run)
      const graph = new StateGraph(RESEARCH_STATE)
        .addNode('researcher', async ({ branchId }) => {
          const branch = branches.find((item) => item.branchId === branchId)
          const started = performance.now()
          branch.status = 'running'
          emitUpdate(run)
          let evidence = []
          try {
            evidence = await searchers[branch.source](branch.query, { fetcher, signal, env, limit })
            signal.throwIfAborted()
            branch.evidenceIds = evidence.map((item) => item.id)
            if (evidence.length && run.providerId !== 'demo') {
              const assessment = await callModel(run.providerId, {
                system: '你是独立的 Researcher Agent。根据给出的公开检索结果回答单个子问题。明确区分证据和推断，返回 JSON {"finding":"不超过 300 字的结论","evidenceIds":["支持结论的输入条目 ID"]}。',
                input: { question: branch.question, evidence },
                fallback: '',
                signal,
                maxTokens: 420,
              })
              signal.throwIfAborted()
              const parsed = safeParseJson(assessment)
              if (typeof parsed?.finding === 'string' && parsed.finding.trim() && Array.isArray(parsed.evidenceIds)) {
                const allowed = new Set(branch.evidenceIds)
                const selected = [...new Set(parsed.evidenceIds.filter((id) => allowed.has(id)))]
                if (selected.length) {
                  branch.mode = 'model'
                  branch.finding = parsed.finding.trim().slice(0, 320)
                  branch.evidenceIds = selected
                }
              }
            }
            branch.status = 'done'
          } catch (error) {
            if (signal.aborted) throw error
            branch.status = 'error'
            branch.error = error.message
          } finally {
            branch.durationMs = Math.round(performance.now() - started)
            if (!signal.aborted) emitUpdate(run)
          }
          return { results: [evidence] }
        })
        .addConditionalEdges(START, ({ branches: ids }) => ids.map((branchId) => new Send('researcher', { branchId })), ['researcher'])
        .addEdge('researcher', END)
        .compile()
      const { results } = await graph.invoke({ branches: branches.map((branch) => branch.branchId) }, {
        signal, maxConcurrency: 3, callbacks: [],
      })
      signal.throwIfAborted()
      run.evidence = dedupeEvidence([...run.evidence, ...results.flat()]).slice(0, MAX_RUN_EVIDENCE)
      for (const source of SOURCES) {
        const matching = run.researchers.filter((branch) => branch.source === source)
        const ok = matching.some((branch) => branch.status === 'done')
        run.sourceStats[source] = {
          ok,
          count: run.evidence.filter((item) => item.source === source).length,
          error: ok ? null : matching.at(-1)?.error ?? null,
        }
      }
    }

    async function executePipeline(run, { maxSources, allowReplan, signal }) {
      try {
        // ── Stage 1: Planner Agent ───────────────────────────────────────────
        run.status = 'planning'
        const t1 = Date.now()
        setStage(run, 'planner', { status: 'running', startedAt: new Date().toISOString(), detail: '拆解子问题并生成多源检索查询...' })
        emitUpdate(run)

        const fallbackPlan = buildFallbackPlan(run.topic)
        const planRaw = await callModel(run.providerId, {
          system: [
            '你是 Multi-Agent Deep Research 的 Planner Agent。',
            '请将研究课题拆解为 2–4 个独立研究任务。每个任务包含可回答的子问题、一个来源（arxiv、github 或 huggingface）及短英文查询。来源按课题选择，可复用同一来源。',
            '严格输出 JSON，不要包含额外解释：',
            '{"summary":"简短规划说明","tasks":[{"question":"子问题","source":"arxiv","query":"english keywords"}]}',
          ].join('\n'),
          input: { topic: run.topic },
          fallback: JSON.stringify(fallbackPlan),
          signal,
          maxTokens: 700,
        })
        signal.throwIfAborted()

        run.plan = sanitizePlan(safeParseJson(planRaw), fallbackPlan)
        setStage(run, 'planner', {
          status: 'done',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t1,
          detail: `已分派 ${run.plan.tasks.length} 个子问题`,
        })
        emitUpdate(run)

        // ── Stage 2: Parallel Researcher Swarm ───────────────────────────────
        run.status = 'researching'
        const t2 = Date.now()
        setStage(run, 'researcher', {
          status: 'running',
          startedAt: new Date().toISOString(),
          detail: '并发检索 arXiv/alphaXiv、GitHub 与 HuggingFace...',
        })
        emitUpdate(run)

        await runResearchSwarm(run, run.plan.tasks, { signal, limit: maxSources, round: 1 })
        setStage(run, 'researcher', {
          status: 'done',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t2,
          detail: `检索得到 ${run.evidence.length} 条证据`,
        })
        emitUpdate(run)

        // ── Stage 3: Critic / Verifier Agent (PhyAgentOS 闭环) ───────────────
        run.status = 'verifying'
        const t3 = Date.now()
        setStage(run, 'verifier', {
          status: 'running',
          startedAt: new Date().toISOString(),
          detail: '评估证据覆盖度和信息缺口…',
        })
        emitUpdate(run)

        const runVerifier = async (evidenceList, roundLabel) => {
          const fallbackVer = buildFallbackVerification(run.topic, run.plan, evidenceList)
          const verRaw = await callModel(run.providerId, {
            system: [
              '你是 Multi-Agent Deep Research 的 Verifier Agent。',
              '请根据检索到的真实证据列表，评估证据充分性、信息缺口和潜在矛盾；若存在关键缺口，设置 needsReplan=true 并给出更宽泛的英文 replanQuery。',
              '严格输出 JSON：',
              '{"score":0-100,"needsReplan":false,"replanQuery":"","summary":"...","gaps":["..."],"contradictions":["..."],"suggestions":["..."]}',
            ].join('\n'),
            input: {
              topic: run.topic,
              round: roundLabel,
              researchers: run.researchers.map(({ question, source, finding, evidenceIds }) => ({ question, source, finding, evidenceIds })),
              evidence: evidenceList.map((e) => ({ id: e.id, source: e.source, title: e.title, year: e.year, stars: e.stars, downloads: e.downloads, url: e.url })),
            },
            fallback: JSON.stringify(fallbackVer),
            signal,
            maxTokens: 700,
          })
          signal.throwIfAborted()
          return sanitizeVerification(safeParseJson(verRaw), run.topic, run.plan, evidenceList)
        }

        let verification = await runVerifier(run.evidence, 1)

        // Bounded Replanning：最多触发 1 轮补充检索，避免死循环
        if (allowReplan && verification.needsReplan && verification.replanQuery) {
          run.replanned = true
          setStage(run, 'verifier', {
            status: 'running',
            detail: `发现关键缺口，触发补充检索（Bounded Replanning: "${verification.replanQuery}"）...`,
          })
          emitUpdate(run)

          const query = verification.replanQuery
          const tasks = SOURCES.map((source) => ({ source, query, question: `补充检索 ${run.topic}` }))
          await runResearchSwarm(run, tasks, { signal, limit: maxSources, round: 2 })
          setStage(run, 'researcher', {
            detail: `含补充检索共命中 ${run.evidence.length} 条证据（arXiv ${run.sourceStats.arxiv.count} / GitHub ${run.sourceStats.github.count} / HF ${run.sourceStats.huggingface.count}）`,
          })

          verification = await runVerifier(run.evidence, 2)
          verification.needsReplan = false
        }

        run.verification = verification
        setStage(run, 'verifier', {
          status: 'done',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t3,
          detail: `证据覆盖评分 ${verification.score}/100${run.replanned ? ' · 已完成补充检索' : ''} · ${verification.citationChecks.length} 条来源记录`,
        })
        emitUpdate(run)

        // ── Stage 4: Synthesizer Agent ───────────────────────────────────────
        run.status = 'synthesizing'
        const t4 = Date.now()
        setStage(run, 'synthesizer', {
          status: 'running',
          startedAt: new Date().toISOString(),
          detail: '融合已核验的一手证据，撰写结构化深度研究报告...',
        })
        emitUpdate(run)

        const fallbackReport = buildFallbackReport({
          topic: run.topic,
          plan: run.plan,
          evidence: run.evidence,
          verification: run.verification,
          nodeContext: run.nodeContext,
          replanned: run.replanned,
        })
        const reportText = await callModel(run.providerId, {
          system: [
            '你是 Multi-Agent Deep Research 的 Synthesizer Agent。',
            '请基于已核验的真实证据列表，撰写一份结构化中文深度研究报告（Markdown）。',
            '必须包含：1) 执行摘要 2) 核心技术对比表（Markdown 表格） 3) 关键论文与 alphaXiv 链接 4) GitHub / HuggingFace 开源生态 5) 风险与开放问题 6) 完整可点击引用列表。',
            '严格遵守事实纪律：所有论文 ID、仓库名、模型名与链接必须直接来自输入 evidence，严禁编造任何未提供的引用。',
          ].join('\n'),
          input: {
            topic: run.topic,
            plan: run.plan,
            verification: run.verification,
            researchers: run.researchers.map(({ question, finding, evidenceIds }) => ({ question, finding, evidenceIds })),
            onlineNodes: run.nodeContext,
            evidence: run.evidence,
          },
          fallback: fallbackReport,
          signal,
          maxTokens: 1800,
        })
        signal.throwIfAborted()

        const report = typeof reportText === 'string' && reportText.trim().length > 40 ? reportText.trim() : fallbackReport
        const reportBytes = Buffer.from(report)
        run.report = reportBytes.subarray(0, REPORT_MAX_BYTES).toString('utf8').replace(/\uFFFD$/u, '')
        setStage(run, 'synthesizer', {
          status: 'done',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t4,
          detail: `报告生成完成（${run.report.length} 字符，${run.evidence.length} 条引用）`,
        })

        run.status = 'done'
        run.finishedAt = new Date().toISOString()
        emitUpdate(run)
      } catch (error) {
        if (signal.aborted || error?.name === 'AbortError') {
          run.status = 'cancelled'
          for (const branch of run.researchers) {
            if (branch.status === 'pending' || branch.status === 'running') branch.status = 'cancelled'
          }
          run.finishedAt = new Date().toISOString()
          for (const s of run.stages) {
            if (s.status === 'running') {
              s.status = 'cancelled'
              s.finishedAt = run.finishedAt
              s.detail = '任务已被用户取消。'
            }
          }
          emitUpdate(run)
        } else {
          run.status = 'error'
          run.error = error?.message || '研究流程执行失败。'
          run.finishedAt = new Date().toISOString()
          for (const s of run.stages) {
            if (s.status === 'running') {
              s.status = 'error'
              s.finishedAt = run.finishedAt
              s.detail = run.error
            }
          }
          emitUpdate(run)
        }
      } finally {
        controllers.delete(run.runId)
      }
    }

    function researchMessage(text) {
      return {
        type: 'message',
        message: {
          messageId: randomUUID(),
          conversationId: PUBLIC_CONVERSATION,
          transient: true,
          sender: { id: 'ai:research', name: '深度研究', icon: '◈', bot: true },
          recipient: null,
          text,
          sentAt: new Date().toISOString(),
        },
      }
    }

    function startResearch(session, payload, { publishToGroup = false } = {}) {
      const topic = typeof payload?.topic === 'string' ? payload.topic.trim() : ''
      if (!topic || topic.length > MAX_TOPIC_LEN) {
        throw new ChatError('RESEARCH_INVALID_TOPIC', `研究课题须为 1–${MAX_TOPIC_LEN} 个字符。`)
      }
      const userId = session.user.id
      if (activeCountForUser(userId) >= MAX_CONCURRENT_RUNS) {
        throw new ChatError('RESEARCH_TOO_MANY_RUNS', `最多同时运行 ${MAX_CONCURRENT_RUNS} 个深度研究任务，请先等待或取消。`)
      }

      const providerId = resolveProviderId(payload?.providerId)
      const maxSources = Math.max(1, Math.min(6, Number(payload?.maxSources) || 4))
      const allowReplan = payload?.allowReplan !== false

      const nodeContext = agentNodes?.list(userId).slice(0, 4) ?? []
      const runId = randomUUID()
      const now = new Date().toISOString()
      const run = {
        runId,
        ownerId: userId,
        ownerName: session.user.name,
        topic,
        providerId,
        status: 'planning',
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
        replanned: false,
        nodeContext,
        stages: createInitialStages(),
        plan: null,
        researchers: [],
        sourceStats: {
          arxiv: { ok: false, count: 0, error: null },
          github: { ok: false, count: 0, error: null },
          huggingface: { ok: false, count: 0, error: null },
        },
        evidence: [],
        verification: null,
        report: '',
        error: null,
      }

      const store = getUserStore(userId)
      store.set(runId, run)
      if (store.size > MAX_HISTORY_PER_USER) {
        for (const oldId of store.keys()) {
          if (oldId !== runId && !controllers.has(oldId)) {
            store.delete(oldId)
            if (store.size <= MAX_HISTORY_PER_USER) break
          }
        }
      }

      const controller = new AbortController()
      controllers.set(runId, controller)

      if (publishToGroup) {
        run.card = researchMessage('').message
        publishCard(run, 'message')
      }
      queueMicrotask(() => executePipeline(run, { maxSources, allowReplan, signal: controller.signal }))

      return runDetails(run)
    }

    return {
      name: 'research',
      requests: {
        'research:start': startResearch,

        'research:cancel'(session, payload) {
          const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : ''
          const store = userRuns.get(session.user.id)
          const run = store?.get(runId)
          if (!run) {
            throw new ChatError('RESEARCH_NOT_FOUND', '找不到对应的深度研究任务。')
          }
          const controller = controllers.get(runId)
          if (!controller) {
            return { runId, cancelled: false, status: run.status }
          }
          controller.abort(new Error('Cancelled by user'))
          return { runId, cancelled: true, status: 'cancelled' }
        },

        'research:list'(session) {
          const store = userRuns.get(session.user.id)
          const runs = store ? [...store.values()].reverse().map(runSummary) : []
          return { runs }
        },

        'research:get'(session, payload) {
          const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : ''
          const store = userRuns.get(session.user.id)
          const run = store?.get(runId)
          if (!run) {
            throw new ChatError('RESEARCH_NOT_FOUND', '找不到对应的深度研究任务。')
          }
          return { run: runDetails(run) }
        },

        'research:publish'(session, payload) {
          const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : ''
          const store = userRuns.get(session.user.id)
          const run = store?.get(runId)
          if (!run) {
            throw new ChatError('RESEARCH_NOT_FOUND', '找不到对应的深度研究任务。')
          }
          if (run.status !== 'done' || !run.report) {
            throw new ChatError('RESEARCH_NOT_READY', '研究报告尚未完成，暂无法发布到聊天室。')
          }

          const to = payload?.to ?? null
          let conversationId = PUBLIC_CONVERSATION
          let recipient = null
          if (to !== null) {
            if (typeof to !== 'string' || to === session.user.id) {
              throw new ChatError('INVALID_RECIPIENT', '请选择有效的私聊接收者。')
            }
            const targetSession = online.get(to)
            if (!targetSession?.isOpen()) {
              throw new ChatError('RECIPIENT_OFFLINE', '对方已离线，消息未发送。')
            }
            recipient = targetSession.user
            conversationId = privateConversationId(session.user.id, recipient.id)
          }

          const text = typeof payload?.summary === 'string' && payload.summary.trim()
            ? payload.summary.trim().slice(0, 1950)
            : buildPublishSummary(run, { includePlan: true })

          const message = {
            messageId: randomUUID(),
            conversationId,
            sender: session.user,
            transient: true,
            recipient,
            text,
            sentAt: new Date().toISOString(),
          }

          if (recipient) {
            sendTo(session.user.id, { type: 'message', message })
            sendTo(recipient.id, { type: 'message', message })
          } else {
            broadcast({ type: 'message', message })
          }

          return { published: true, messageId: message.messageId, conversationId }
        },
      },

      onPublicMessage(session, message) {
        const match = message.text.match(/^\/(?:研究|research)(?:\s+([\s\S]+))?$/i)
        if (!match) return
        try {
          startResearch(session, { topic: match[1] }, { publishToGroup: true })
        } catch (error) {
          if (!(error instanceof ChatError)) throw error
          sendTo(session.user.id, researchMessage(error.message))
        }
      },

      onDisconnect(session) {
        if (!session.user) return
        const store = userRuns.get(session.user.id)
        if (!store) return
        for (const run of store.values()) {
          const controller = controllers.get(run.runId)
          if (controller) controller.abort(new Error('Session disconnected'))
        }
      },
    }
  }
}

export const researchFeature = createResearchFeature()
