// 分布式生态 Agent OS 工具集（MCP 格式）。
//
// 支持按宿主环境自动发现（autoDiscoverTools）或按需构建：
//   - Tailscale 维护（检测到 tailscale 时自动注册）：tailscale_status、tailscale_ping
//   - GitHub（检测到 gh 已登录或 GITHUB_TOKEN 时自动注册）：github_profile_repos、github_repo_issues_prs、github_search_code
//   - HuggingFace（始终注册，自动探测 HF_TOKEN 或 ~/.cache/huggingface/token）：hf_search_models、hf_model_info、hf_whoami
//   - alphaXiv / arXiv（始终注册）：alphaxiv_search、alphaxiv_paper
//   - H100 Slurm / DiT-WAM-VLA 集群（检测到 sinfo/squeue 或显式开启时自动注册）：
//       slurm_cluster_status、slurm_my_jobs、slurm_submit_dit_demo（带一次性二次确认机制）

import { execFile } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createConfirmationStore } from '../ops/tools.js'

const execFileAsync = promisify(execFile)

const TAILSCALE_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const GITHUB_USER_RE = /^[A-Za-z0-9-]{1,39}$/
const HF_MODEL_ID_RE = /^[A-Za-z0-9_.-]{1,96}(?:\/[A-Za-z0-9_.-]{1,96})?$/
const ARXIV_ID_RE = /^(?:[0-9]{4}\.[0-9]{4,5}(?:v[0-9]+)?|[a-z-]+(?:\.[A-Z]{2})?\/[0-9]{7}(?:v[0-9]+)?)$/i
const SLURM_JOB_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/
const SLURM_PARTITION_RE = /^[A-Za-z0-9_.-]{1,48}$/
const SLURM_TIME_RE = /^(?:[0-9]{1,2}-)?[0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?$/

async function defaultExec(cmd, args = [], options = {}) {
  const result = execFileAsync(cmd, args, {
    timeout: options.timeout ?? 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  result.child.stdin.on('error', error => {
    if (error.code !== 'EPIPE') result.child.kill('SIGKILL')
  })
  result.child.stdin.end(options.input)
  const { stdout, stderr } = await result
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

async function commandAvailable(exec, cmd, args = ['--version']) {
  try {
    await exec(cmd, args, { timeout: 3000 })
    return true
  } catch {
    return false
  }
}

async function readHfToken({ env = process.env, readFileFn = readFile } = {}) {
  if (env.HF_TOKEN?.trim()) return env.HF_TOKEN.trim()
  if (env.HUGGING_FACE_HUB_TOKEN?.trim()) return env.HUGGING_FACE_HUB_TOKEN.trim()
  try {
    const token = await readFileFn(join(homedir(), '.cache', 'huggingface', 'token'), 'utf8')
    return token.trim() || null
  } catch {
    return null
  }
}

async function fetchJson(fetchFn, url, { headers = {}, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'lain-agent-os/1.0', ...headers },
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function fetchText(fetchFn, url, { headers = {}, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': 'lain-agent-os/1.0', ...headers },
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`)
    }
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

// ---------- Tailscale 工具 ----------

export function createTailscaleTools({ exec = defaultExec } = {}) {
  return [
    {
      name: 'tailscale_status',
      description: '查询 Tailscale 节点状态（在线/离线、Tailscale IP、OS、中继/直连信息）。',
      inputSchema: {
        type: 'object',
        properties: {
          onlineOnly: { type: 'boolean', description: '是否仅列出在线节点，默认 false' },
        },
      },
      async run({ onlineOnly = false } = {}) {
        const { stdout } = await exec('tailscale', ['status', '--json'])
        const data = JSON.parse(stdout)
        const self = data.Self
          ? {
            hostname: data.Self.HostName,
            dnsName: data.Self.DNSName,
            tailscaleIps: data.Self.TailscaleIPs ?? [],
            os: data.Self.OS,
            online: Boolean(data.Self.Online),
            relay: data.Self.Relay ?? null,
          }
          : null
        const peers = Object.values(data.Peer ?? {}).map((peer) => ({
          hostname: peer.HostName,
          dnsName: peer.DNSName,
          tailscaleIps: peer.TailscaleIPs ?? [],
          os: peer.OS,
          online: Boolean(peer.Online),
          active: Boolean(peer.Active),
          curAddr: peer.CurAddr || null,
          relay: peer.Relay || null,
          lastSeen: peer.LastSeen || null,
          rxBytes: peer.RxBytes ?? 0,
          txBytes: peer.TxBytes ?? 0,
        }))
        const filtered = onlineOnly ? peers.filter((p) => p.online) : peers
        return {
          backendState: data.BackendState ?? 'Unknown',
          self,
          totalPeers: peers.length,
          onlinePeers: peers.filter((p) => p.online).length,
          peers: filtered,
        }
      },
    },
    {
      name: 'tailscale_ping',
      description: '对指定 Tailscale 节点（主机名或 IP）执行 3 次 tailscale ping 连通性测试。',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Tailscale 节点名或 100.x IP' },
        },
        required: ['target'],
      },
      async run({ target } = {}) {
        if (typeof target !== 'string' || !TAILSCALE_TARGET_RE.test(target.trim()) || target.trim().startsWith('-')) {
          throw new Error(`非法的 Tailscale 目标：${String(target)}`)
        }
        const cleanTarget = target.trim()
        const { stdout, stderr } = await exec('tailscale', ['ping', '-c', '3', '--', cleanTarget])
        const lines = `${stdout}\n${stderr}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        const latenciesMs = []
        for (const line of lines) {
          const match = line.match(/in\s+([0-9]+(?:\.[0-9]+)?)\s*(ms|µs|us|s)/i)
          if (match) {
            let ms = Number(match[1])
            const unit = match[2].toLowerCase()
            if (unit === 's') ms *= 1000
            else if (unit === 'us' || unit === 'µs') ms /= 1000
            latenciesMs.push(Number(ms.toFixed(2)))
          }
        }
        return {
          target: cleanTarget,
          reachable: latenciesMs.length > 0 || lines.some((l) => /pong from/i.test(l)),
          latenciesMs,
          avgLatencyMs: latenciesMs.length
            ? Number((latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length).toFixed(2))
            : null,
          lines: lines.slice(0, 12),
        }
      },
    },
  ]
}

// ---------- GitHub 工具 ----------

export function createGitHubTools({
  exec = defaultExec,
  fetchFn = globalThis.fetch,
  env = process.env,
  preferGh = true,
} = {}) {
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || null

  async function ghApi(path, { useGh = preferGh } = {}) {
    if (useGh) {
      try {
        const { stdout } = await exec('gh', ['api', path])
        return JSON.parse(stdout)
      } catch (err) {
        if (!token) throw err
      }
    }
    const headers = { Accept: 'application/vnd.github+json' }
    if (token) headers.Authorization = `Bearer ${token}`
    return fetchJson(fetchFn, `https://api.github.com/${path.replace(/^\/+/, '')}`, { headers })
  }

  return [
    {
      name: 'github_profile_repos',
      description: '列出当前登录 GitHub 账号或指定用户的最近活跃仓库（含 stars、语言与更新时间）。',
      inputSchema: {
        type: 'object',
        properties: {
          user: { type: 'string', description: '可选 GitHub 用户名；留空则查询当前登录账号' },
          limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回数量，默认 10' },
        },
      },
      async run({ user, limit = 10 } = {}) {
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 30)
        let path = `user/repos?sort=updated&per_page=${count}`
        if (typeof user === 'string' && user.trim()) {
          const cleanUser = user.trim()
          if (!GITHUB_USER_RE.test(cleanUser)) throw new Error(`非法的 GitHub 用户名：${cleanUser}`)
          path = `users/${cleanUser}/repos?sort=updated&per_page=${count}`
        }
        const repos = await ghApi(path)
        const list = Array.isArray(repos) ? repos : []
        return {
          user: user?.trim() || 'authenticated',
          count: list.length,
          repos: list.slice(0, count).map((repo) => ({
            fullName: repo.full_name,
            description: (repo.description ?? '').slice(0, 180),
            language: repo.language ?? null,
            stars: repo.stargazers_count ?? 0,
            forks: repo.forks_count ?? 0,
            openIssues: repo.open_issues_count ?? 0,
            private: Boolean(repo.private),
            updatedAt: repo.updated_at ?? null,
            url: repo.html_url ?? null,
          })),
        }
      },
    },
    {
      name: 'github_repo_issues_prs',
      description: '查看指定 GitHub 仓库（owner/repo）的开放 Issue 与 PR 列表。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '仓库名，格式 owner/repo，如 PhyAgentOS/PhyAgentOS-core' },
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: '状态，默认 open' },
          limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回数量，默认 15' },
        },
        required: ['repo'],
      },
      async run({ repo, state = 'open', limit = 15 } = {}) {
        if (typeof repo !== 'string' || !GITHUB_REPO_RE.test(repo.trim())) {
          throw new Error(`非法的仓库名（须为 owner/repo）：${String(repo)}`)
        }
        const cleanRepo = repo.trim()
        const safeState = ['open', 'closed', 'all'].includes(state) ? state : 'open'
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 15, 1), 30)
        const items = await ghApi(`repos/${cleanRepo}/issues?state=${safeState}&per_page=${count}`)
        const list = Array.isArray(items) ? items : []
        const issues = []
        const pullRequests = []
        for (const item of list.slice(0, count)) {
          const entry = {
            number: item.number,
            title: item.title,
            state: item.state,
            author: item.user?.login ?? null,
            labels: (item.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
            updatedAt: item.updated_at ?? null,
            url: item.html_url ?? null,
          }
          if (item.pull_request) pullRequests.push(entry)
          else issues.push(entry)
        }
        return { repo: cleanRepo, state: safeState, issues, pullRequests }
      },
    },
    {
      name: 'github_search_code',
      description: '在 GitHub 中执行只读代码搜索（支持限定 repo）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          repo: { type: 'string', description: '可选，限定仓库 owner/repo' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回数量，默认 10' },
        },
        required: ['query'],
      },
      async run({ query, repo, limit = 10 } = {}) {
        if (typeof query !== 'string' || !query.trim() || query.trim().length > 200) {
          throw new Error('query 须为 1–200 字符。')
        }
        let q = query.trim()
        if (typeof repo === 'string' && repo.trim()) {
          if (!GITHUB_REPO_RE.test(repo.trim())) throw new Error(`非法的仓库名：${repo}`)
          q = `${q} repo:${repo.trim()}`
        }
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 20)
        const data = await ghApi(`search/code?q=${encodeURIComponent(q)}&per_page=${count}`)
        const items = Array.isArray(data?.items) ? data.items : []
        return {
          query: q,
          totalCount: data?.total_count ?? items.length,
          items: items.slice(0, count).map((item) => ({
            repo: item.repository?.full_name ?? null,
            path: item.path,
            name: item.name,
            url: item.html_url ?? null,
          })),
        }
      },
    },
  ]
}

// ---------- HuggingFace 工具 ----------

export function createHuggingFaceTools({
  fetchFn = globalThis.fetch,
  env = process.env,
  readFileFn = readFile,
} = {}) {
  async function authHeaders() {
    const token = await readHfToken({ env, readFileFn })
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  return [
    {
      name: 'hf_search_models',
      description: '按关键词或任务标签搜索 HuggingFace 模型（如 world model、VLA、DiT、robotics）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          pipelineTag: { type: 'string', description: '可选任务类型，如 text-to-video、robotics、image-text-to-text' },
          limit: { type: 'integer', minimum: 1, maximum: 25, description: '返回数量，默认 10' },
        },
        required: ['query'],
      },
      async run({ query, pipelineTag, limit = 10 } = {}) {
        if (typeof query !== 'string' || !query.trim()) throw new Error('query 不能为空。')
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 25)
        const params = new URLSearchParams({
          search: query.trim(),
          sort: 'downloads',
          direction: '-1',
          limit: String(count),
        })
        if (typeof pipelineTag === 'string' && pipelineTag.trim()) {
          params.set('pipeline_tag', pipelineTag.trim())
        }
        const headers = await authHeaders()
        const models = await fetchJson(fetchFn, `https://huggingface.co/api/models?${params.toString()}`, { headers })
        const list = Array.isArray(models) ? models : []
        return {
          query: query.trim(),
          count: list.length,
          models: list.slice(0, count).map((m) => ({
            id: m.id ?? m.modelId,
            pipelineTag: m.pipeline_tag ?? null,
            downloads: m.downloads ?? 0,
            likes: m.likes ?? 0,
            tags: (m.tags ?? []).slice(0, 10),
            lastModified: m.lastModified ?? null,
            url: `https://huggingface.co/${m.id ?? m.modelId}`,
          })),
        }
      },
    },
    {
      name: 'hf_model_info',
      description: '查看指定 HuggingFace 模型的详情、下载量、tags 与 README 摘要。',
      inputSchema: {
        type: 'object',
        properties: {
          modelId: { type: 'string', description: '模型 ID，例如 facebook/vjepa2 或 black-forest-labs/FLUX.1-dev' },
        },
        required: ['modelId'],
      },
      async run({ modelId } = {}) {
        if (typeof modelId !== 'string' || !HF_MODEL_ID_RE.test(modelId.trim())) {
          throw new Error(`非法的 HuggingFace 模型 ID：${String(modelId)}`)
        }
        const cleanId = modelId.trim()
        const headers = await authHeaders()
        const info = await fetchJson(fetchFn, `https://huggingface.co/api/models/${cleanId}`, { headers })
        let readmePreview = null
        try {
          const readme = await fetchText(fetchFn, `https://huggingface.co/${cleanId}/raw/main/README.md`, { headers, timeoutMs: 8000 })
          readmePreview = readme.replace(/^---[\s\S]*?---\s*/, '').trim().slice(0, 800)
        } catch {
          readmePreview = null
        }
        return {
          id: info.id ?? cleanId,
          author: info.author ?? null,
          pipelineTag: info.pipeline_tag ?? null,
          libraryName: info.library_name ?? null,
          downloads: info.downloads ?? 0,
          likes: info.likes ?? 0,
          gated: Boolean(info.gated),
          tags: (info.tags ?? []).slice(0, 20),
          lastModified: info.lastModified ?? null,
          url: `https://huggingface.co/${cleanId}`,
          readmePreview,
        }
      },
    },
    {
      name: 'hf_whoami',
      description: '查询当前 HuggingFace 认证账号（或指定用户名）发布的模型与数据集。',
      inputSchema: {
        type: 'object',
        properties: {
          username: { type: 'string', description: '可选用户名；留空则使用当前 token 查询 whoami-v2' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '每类最多返回数量，默认 10' },
        },
      },
      async run({ username, limit = 10 } = {}) {
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 20)
        const headers = await authHeaders()
        let targetUser = typeof username === 'string' && username.trim() ? username.trim() : null
        let profile = null
        if (!targetUser) {
          if (!headers.Authorization) {
            return { authenticated: false, note: '未配置 HF_TOKEN 或 ~/.cache/huggingface/token，请传入 username 参数查询公开主页。' }
          }
          profile = await fetchJson(fetchFn, 'https://huggingface.co/api/whoami-v2', { headers })
          targetUser = profile.name
        }
        if (!HF_MODEL_ID_RE.test(targetUser) || targetUser.includes('/')) {
          throw new Error(`非法的 HuggingFace 用户名：${targetUser}`)
        }
        const [models, datasets] = await Promise.all([
          fetchJson(fetchFn, `https://huggingface.co/api/models?author=${encodeURIComponent(targetUser)}&limit=${count}`, { headers }),
          fetchJson(fetchFn, `https://huggingface.co/api/datasets?author=${encodeURIComponent(targetUser)}&limit=${count}`, { headers }),
        ])
        return {
          authenticated: Boolean(profile),
          username: targetUser,
          orgs: profile?.orgs?.map((o) => o.name) ?? [],
          models: (Array.isArray(models) ? models : []).slice(0, count).map((m) => ({
            id: m.id,
            downloads: m.downloads ?? 0,
            likes: m.likes ?? 0,
            pipelineTag: m.pipeline_tag ?? null,
          })),
          datasets: (Array.isArray(datasets) ? datasets : []).slice(0, count).map((d) => ({
            id: d.id,
            downloads: d.downloads ?? 0,
            likes: d.likes ?? 0,
          })),
        }
      },
    },
  ]
}

// ---------- alphaXiv / arXiv 工具 ----------

function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseArxivAtom(xml) {
  const entries = []
  const entryMatches = String(xml ?? '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)
  for (const match of entryMatches) {
    const block = match[1]
    const idRaw = block.match(/<id>([\s\S]*?)<\/id>/)?.[1]?.trim() ?? ''
    const arxivId = idRaw.replace(/^https?:\/\/arxiv\.org\/abs\//i, '').trim()
    const baseId = arxivId.replace(/v\d+$/i, '')
    const title = decodeXmlEntities(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '')
    const summary = decodeXmlEntities(block.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? '')
    const published = block.match(/<published>([\s\S]*?)<\/published>/)?.[1]?.trim() ?? null
    const updated = block.match(/<updated>([\s\S]*?)<\/updated>/)?.[1]?.trim() ?? null
    const authors = [...block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) => decodeXmlEntities(m[1]))
    const categories = [...block.matchAll(/<category[^>]*term="([^"]+)"/g)].map((m) => m[1])
    if (!arxivId || !title) continue
    entries.push({
      arxivId,
      title,
      authors,
      summary: summary.slice(0, 600),
      published,
      updated,
      categories,
      alphaxivUrl: `https://www.alphaxiv.org/abs/${baseId}`,
      arxivUrl: `https://arxiv.org/abs/${arxivId}`,
      pdfUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
    })
  }
  return entries
}

export function createAlphaXivTools({ fetchFn = globalThis.fetch } = {}) {
  return [
    {
      name: 'alphaxiv_search',
      description: '检索 arXiv 论文并整合 alphaXiv 讨论链接与 PDF 链接（适用于 World Model、DiT、VLA、Agent 等调研）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词' },
          limit: { type: 'integer', minimum: 1, maximum: 15, description: '返回论文数，默认 6' },
        },
        required: ['query'],
      },
      async run({ query, limit = 6 } = {}) {
        if (typeof query !== 'string' || !query.trim()) throw new Error('query 不能为空。')
        const count = Math.min(Math.max(Number.parseInt(limit, 10) || 6, 1), 15)
        const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query.trim())}&start=0&max_results=${count}&sortBy=relevance&sortOrder=descending`
        const xml = await fetchText(fetchFn, url)
        const papers = parseArxivAtom(xml)
        return { query: query.trim(), count: papers.length, papers }
      },
    },
    {
      name: 'alphaxiv_paper',
      description: '按 arXiv ID 拉取完整论文元数据、摘要与 alphaXiv 讨论页链接。',
      inputSchema: {
        type: 'object',
        properties: {
          arxivId: { type: 'string', description: 'arXiv ID，例如 2406.09246 或 2501.00001v1' },
        },
        required: ['arxivId'],
      },
      async run({ arxivId } = {}) {
        if (typeof arxivId !== 'string' || !ARXIV_ID_RE.test(arxivId.trim())) {
          throw new Error(`非法的 arXiv ID：${String(arxivId)}`)
        }
        const cleanId = arxivId.trim()
        const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(cleanId)}`
        const xml = await fetchText(fetchFn, url)
        const papers = parseArxivAtom(xml)
        if (!papers.length) throw new Error(`未找到 arXiv 论文：${cleanId}`)
        return papers[0]
      },
    },
  ]
}

// ---------- H100 Slurm / DiT-WAM-VLA 集群工具 ----------

function buildSafeDitDemoScript({ jobName, partition, gpus, timeLimit, modelProfile }) {
  const lines = [
    '#!/usr/bin/env bash',
    `#SBATCH --job-name=${jobName}`,
    `#SBATCH --gpus=${gpus}`,
    `#SBATCH --time=${timeLimit}`,
    ...(partition ? [`#SBATCH --partition=${partition}`] : []),
    '#SBATCH --output=slurm-%x-%j.out',
    'set -euo pipefail',
    `echo "[DiT-WAM-VLA] job=${jobName} profile=${modelProfile} host=$(hostname) date=$(date -Is)"`,
    'nvidia-smi --query-gpu=name,memory.total,utilization.gpu --format=csv,noheader || true',
    'python3 - <<\'PY\'',
    'import platform, time',
    `profile = ${JSON.stringify(modelProfile)}`,
    'print(f"[check] python={platform.python_version()} profile={profile}")',
    'try:',
    '    import torch',
    '    cuda = torch.cuda.is_available()',
    '    count = torch.cuda.device_count() if cuda else 0',
    '    print(f"[torch] version={torch.__version__} cuda={cuda} devices={count}")',
    '    if cuda:',
    '        t0 = time.time()',
    '        x = torch.randn((4, 16, 64), device="cuda", dtype=torch.bfloat16)',
    '        y = torch.nn.functional.scaled_dot_product_attention(x, x, x)',
    '        torch.cuda.synchronize()',
    '        print(f"[dit-attn-smoke] shape={tuple(y.shape)} elapsed_ms={(time.time()-t0)*1000:.2f}")',
    'except Exception as e:',
    '    print(f"[torch] skipped: {e}")',
    'PY',
  ]
  return `${lines.join('\n')}\n`
}

export function createSlurmTools({
  exec = defaultExec,
  env = process.env,
  now = () => Date.now(),
  confirmTtlMs,
  proxy = false,
} = {}) {
  const ssh = ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', 'h100']
  const submitTool = proxy ? 'h100_ondemand_submit_dit' : 'slurm_submit_dit_demo'
  const confirmations = createConfirmationStore({ ttlMs: confirmTtlMs, now })

  const tools = [
    {
      name: proxy ? 'h100_ondemand_status' : 'slurm_cluster_status',
      description: '查询 Slurm GPU 集群节点状态（sinfo）与当前队列概览（squeue）。',
      inputSchema: {
        type: 'object',
        properties: {
          partition: { type: 'string', description: '可选分区名筛选' },
        },
      },
      async run({ partition } = {}) {
        const sinfoArgs = ['-N', '-h', '-o', '%N|%P|%t|%c|%m|%G']
        const squeueArgs = ['-h', '-o', '%i|%j|%u|%t|%P|%M|%R']
        if (typeof partition === 'string' && partition.trim()) {
          if (!SLURM_PARTITION_RE.test(partition.trim())) throw new Error(`非法的分区名：${partition}`)
          sinfoArgs.push('-p', partition.trim())
          squeueArgs.push('-p', partition.trim())
        }
        let nodeText, jobText
        if (proxy) {
          const quoted = argv => argv.map(arg => `'${arg}'`).join(' ')
          const command = `sinfo ${quoted(sinfoArgs)} && echo --- && squeue -u "$(whoami)" ${quoted(squeueArgs)}`
          const { stdout } = await exec('ssh', [...ssh, command])
          const parts = stdout.split(/^---\r?$/m)
          if (parts.length !== 2) throw new Error('H100 返回的节点与作业数据格式无效。')
          nodeText = parts[0]
          jobText = parts[1]
        } else {
          const outputs = await Promise.all([exec('sinfo', sinfoArgs), exec('squeue', squeueArgs)])
          nodeText = outputs[0].stdout
          jobText = outputs[1].stdout
        }
        const nodes = nodeText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
          const [node, part, state, cpus, memMb, gres] = line.split('|')
          return { node, partition: part, state, cpus: Number(cpus) || cpus, memMb: Number(memMb) || memMb, gres }
        })
        const jobs = jobText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
          const [jobId, name, user, state, part, elapsed, reason] = line.split('|')
          return { jobId, name, user, state, partition: part, elapsed, reason }
        })
        return {
          partition: partition?.trim() || 'all',
          nodeCount: nodes.length,
          runningJobs: jobs.filter((j) => j.state === 'R').length,
          pendingJobs: jobs.filter((j) => j.state === 'PD').length,
          nodes: nodes.slice(0, 64),
          queuePreview: jobs.slice(0, 30),
        }
      },
    },
    {
      name: 'slurm_my_jobs',
      description: '查询当前用户在 Slurm 集群上的作业列表与状态。',
      inputSchema: {
        type: 'object',
        properties: {
          user: { type: 'string', description: '可选用户名，默认当前环境变量 USER' },
        },
      },
      async run({ user } = {}) {
        const targetUser = (typeof user === 'string' && user.trim()) ? user.trim() : (env.USER || env.LOGNAME || '')
        if (!targetUser || !/^[A-Za-z0-9_.-]{1,32}$/.test(targetUser)) {
          throw new Error(`非法的 Slurm 用户名：${String(targetUser)}`)
        }
        const { stdout } = await exec('squeue', ['-u', targetUser, '-h', '-o', '%i|%j|%t|%P|%M|%l|%D|%R'])
        const jobs = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
          const [jobId, name, state, partition, elapsed, timeLimit, nodes, reason] = line.split('|')
          return { jobId, name, state, partition, elapsed, timeLimit, nodes: Number(nodes) || nodes, reason }
        })
        return { user: targetUser, count: jobs.length, jobs }
      },
    },
    {
      name: submitTool,
      description: '提交安全的只读 DiT/WAM/VLA GPU 多模态推理自检 Slurm 作业（需二次确认：首次调用返回确认 token，携带 token 再次调用后才执行 sbatch）。',
      inputSchema: {
        type: 'object',
        properties: {
          jobName: { type: 'string', description: '作业名，默认 dit-guian-wam-vla-demo' },
          partition: { type: 'string', description: '可选 Slurm 分区名' },
          gpus: { type: 'integer', minimum: 1, maximum: 8, description: 'GPU 数量，默认 1' },
          timeLimit: { type: 'string', description: '时间上限（HH:MM:SS），默认 00:10:00' },
          modelProfile: { type: 'string', enum: ['dit-wam-vla', 'dit-video', 'vla-policy'], description: '自检配置档，默认 dit-wam-vla' },
          token: { type: 'string', description: '二次确认 token（首次调用留空）' },
        },
      },
      async run({
        jobName = 'dit-guian-wam-vla-demo',
        partition = '',
        gpus = 1,
        timeLimit = '00:10:00',
        modelProfile = 'dit-wam-vla',
        token,
      } = {}) {
        const cleanName = String(jobName).trim()
        if (!SLURM_JOB_NAME_RE.test(cleanName)) {
          throw new Error(`非法的作业名（仅允许小写字母、数字、下划线和连字符，2–63 字符）：${cleanName}`)
        }
        const cleanPart = typeof partition === 'string' ? partition.trim() : ''
        if (cleanPart && !SLURM_PARTITION_RE.test(cleanPart)) {
          throw new Error(`非法的分区名：${cleanPart}`)
        }
        const gpuCount = Number(gpus)
        if (!Number.isInteger(gpuCount) || gpuCount < 1 || gpuCount > 8) {
          throw new Error('gpus 须为 1–8 的整数。')
        }
        const cleanTime = String(timeLimit).trim()
        if (!SLURM_TIME_RE.test(cleanTime)) {
          throw new Error(`非法的时间上限格式（应为 HH:MM:SS）：${cleanTime}`)
        }
        const allowedProfiles = ['dit-wam-vla', 'dit-video', 'vla-policy']
        if (!allowedProfiles.includes(modelProfile)) {
          throw new Error(`不支持的 modelProfile：${modelProfile}`)
        }

        const normalizedArgs = {
          jobName: cleanName,
          partition: cleanPart,
          gpus: gpuCount,
          timeLimit: cleanTime,
          modelProfile,
        }
        const summary = `提交安全只读 DiT/WAM/VLA 自检作业 ${cleanName}（profile=${modelProfile}, gpus=${gpuCount}, time=${cleanTime}${cleanPart ? `, partition=${cleanPart}` : ''}）`

        if (!token) {
          const issued = confirmations.issue(submitTool, normalizedArgs, summary)
          return {
            needs_confirmation: true,
            ...issued,
            summary,
            params: normalizedArgs,
          }
        }

        confirmations.verifyAndConsume(token, submitTool, normalizedArgs)
        const script = buildSafeDitDemoScript(normalizedArgs)
        const { stdout, stderr } = proxy
          ? await exec('ssh', [...ssh, 'sbatch --parsable'], { input: script })
          : await exec('sbatch', ['--parsable'], { input: script })
        const jobId = stdout.trim().split(';')[0]
        return {
          submitted: true,
          jobId: jobId || null,
          jobName: cleanName,
          partition: cleanPart || null,
          gpus: gpuCount,
          timeLimit: cleanTime,
          modelProfile,
          rawOutput: `${stdout}${stderr ? `\n${stderr}` : ''}`.trim(),
        }
      },
    },
  ]
  return proxy ? tools.filter(tool => tool.name !== 'slurm_my_jobs') : tools
}

// ---------- 自动发现入口 ----------

export async function autoDiscoverTools({
  exec = defaultExec,
  fetchFn = globalThis.fetch,
  env = process.env,
  readFileFn = readFile,
  home = env.HOME || homedir(),
  enableSlurm,
  enableTailscale,
  enableGitHub,
  now,
  confirmTtlMs,
} = {}) {
  const tools = []
  const capabilities = new Set()
  const detected = {}

  // 1. Tailscale
  const hasTailscale = enableTailscale ?? await commandAvailable(exec, 'tailscale', ['version'])
  detected.tailscale = Boolean(hasTailscale)
  if (hasTailscale) {
    tools.push(...createTailscaleTools({ exec }))
    capabilities.add('tailscale')
    capabilities.add('network')
  }

  // 2. GitHub
  let hasGhCli = false
  if (enableGitHub !== false) {
    hasGhCli = await commandAvailable(exec, 'gh', ['auth', 'status'])
  }
  const hasGhToken = Boolean(env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim())
  const hasGitHub = enableGitHub ?? (hasGhCli || hasGhToken)
  detected.github = Boolean(hasGitHub)
  if (hasGitHub) {
    tools.push(...createGitHubTools({ exec, fetchFn, env, preferGh: hasGhCli }))
    capabilities.add('github')
    capabilities.add('code')
  }

  // 3. HuggingFace（始终注册）
  tools.push(...createHuggingFaceTools({ fetchFn, env, readFileFn }))
  capabilities.add('hf')
  capabilities.add('models')
  detected.hf = true

  // 4. alphaXiv / arXiv（始终注册）
  tools.push(...createAlphaXivTools({ fetchFn }))
  capabilities.add('alphaxiv')
  capabilities.add('arxiv')
  capabilities.add('research')
  detected.alphaxiv = true

  // 5. H100 Slurm / DiT-WAM-VLA
  const hasSlurm = enableSlurm ?? (
    await commandAvailable(exec, 'sinfo', ['--version'])
    || await commandAvailable(exec, 'squeue', ['--version'])
  )
  detected.slurm = Boolean(hasSlurm)
  if (hasSlurm) {
    tools.push(...createSlurmTools({ exec, env, now, confirmTtlMs }))
    capabilities.add('slurm')
    capabilities.add('gpu')
    capabilities.add('dit')
    capabilities.add('vla')
  }

  const local = await discoverLocalTools({ home, exec, readFileFn, now, confirmTtlMs })
  tools.push(...local.tools)
  for (const cap of local.capabilities) capabilities.add(cap)
  if (!hasSlurm) {
    const config = await readFileFn(join(home, '.ssh', 'config'), 'utf8').catch(() => '')
    const hasAlias = config.split(/\r?\n/).some(line => {
      const [directive, ...hosts] = line.split('#')[0].trim().split(/\s+/)
      return directive.toLowerCase() === 'host' && hosts.includes('h100')
    })
    if (hasAlias) {
      tools.push(...createSlurmTools({ exec, env, now, confirmTtlMs, proxy: true }))
      for (const cap of ['h100', 'slurm', 'gpu', 'dit', 'vla']) capabilities.add(cap)
    }
  }

  return {
    tools,
    capabilities: [...capabilities],
    detected,
  }
}

async function localSkills(home, readFileFn) {
  const result = []
  for (const root of ['.agents/skills', '.gemini/config/skills']) {
    const directory = join(home, root)
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const path = join(directory, entry.name, 'SKILL.md')
      const text = await readFileFn(path, 'utf8').catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return ''
        throw error
      })
      if (!text) continue
      const header = text.replace(/\r\n/g, '\n').match(/^---[ \t]*\n([\s\S]*?)\n---(?:\n|$)/)?.[1] ?? ''
      const fields = {}
      for (const match of header.matchAll(/^(name|description):[ \t]*([^\n]*)((?:\n[ \t]+[^\n]*)*)/gm)) {
        const [, key, first, rest] = match
        const multiline = /^[|>][+-]?$/.test(first.trim())
        const pieces = [multiline ? '' : first.trim(), ...rest.split('\n').map(line => line.trim())].filter(Boolean)
        fields[key] = pieces.join(first.startsWith('|') ? '\n' : ' ').replace(/^(['"])([\s\S]*)\1$/, '$2')
      }
      result.push({ name: fields.name || entry.name, description: fields.description || '', path })
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path))
}

async function discoverLocalTools({ home, exec, readFileFn, now, confirmTtlMs }) {
  const commands = ['codex', 'claude', 'agy', 'gh', 'tailscale', 'uv', 'ffmpeg', 'pandoc']
  const available = await Promise.all(commands.map(cmd => commandAvailable(exec, cmd,
    [cmd === 'ffmpeg' ? '-version' : cmd === 'tailscale' ? 'version' : '--version'])))
  const clis = commands.filter((_, i) => available[i])
  const agents = clis.filter(cmd => ['codex', 'claude'].includes(cmd))
  const capabilities = ['skills']
  const store = createConfirmationStore({ now, ttlMs: confirmTtlMs })
  const tools = [{ name: 'list_local_skills', description: '列出本机 Skill 和 CLI。',
    inputSchema: { type: 'object', properties: {} },
    async run() { return { skills: await localSkills(home, readFileFn), clis } },
  }]
  if (agents.length) {
    capabilities.push('acp')
    tools.push({ name: 'run_acp_agent_cli', description: '经确认后执行本机只读 Agent 任务。',
      inputSchema: { type: 'object', required: ['cli', 'prompt'], properties: {
        cli: { type: 'string', enum: agents }, prompt: { type: 'string', maxLength: 16000 }, token: { type: 'string' },
      } },
      async run({ cli, prompt, token } = {}) {
        if (!agents.includes(cli) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) {
          throw new Error('CLI 或提示词无效。')
        }
        const args = { cli, prompt }
        const summary = `运行 ${cli} 只读任务：${prompt}`
        if (!token) return store.issue('run_acp_agent_cli', args, summary)
        store.verifyAndConsume(token, 'run_acp_agent_cli', args)
        const flags = cli === 'codex'
          ? ['exec', '--sandbox', 'read-only', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '-c', 'approval_policy="never"', '-']
          : ['-p', '--bare', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep']
        const { stdout } = await exec(cli, flags, { input: prompt, timeout: 60_000 })
        return { cli, output: stdout.trim() }
      },
    })
  }
  const script = join(home, '.agents/skills/pnp-todo/scripts/pnp.py')
  if ((await stat(script).catch(() => null))?.isFile()) {
    capabilities.push('pnp')
    const categories = ['研究', '学习', '生活', '其他']
    tools.push({ name: 'pnp_list', description: '查询待办与截止日期。', inputSchema: { type: 'object', properties: {} },
      async run() { return JSON.parse((await exec('python3', [script, 'list', '--json'])).stdout) },
    }, { name: 'pnp_add', description: '经确认后创建待办。',
      inputSchema: { type: 'object', required: ['title', 'due', 'category'], properties: {
        title: { type: 'string' }, due: { type: 'string', format: 'date' }, category: { type: 'string', enum: categories },
        note: { type: 'string' }, token: { type: 'string' },
      } },
      async run({ title, due, category, note = '', token } = {}) {
        if (typeof title !== 'string' || !title.trim() || typeof note !== 'string' || !categories.includes(category)) {
          throw new Error('待办标题、分类或备注无效。')
        }
        if (typeof due !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(due) || !Number.isFinite(Date.parse(due))
          || new Date(due).toISOString().slice(0, 10) !== due) throw new Error('截止日期无效。')
        const args = { title: title.trim(), due, category, note }
        if (!token) return store.issue('pnp_add', args, `新增待办 ${args.title}（${due}，${category}）${note}`)
        store.verifyAndConsume(token, 'pnp_add', args)
        const flags = [`--title=${args.title}`, `--due=${due}`, `--category=${category}`]
        if (note) flags.push(`--note=${note}`)
        const { stdout } = await exec('python3', [script, 'add', ...flags])
        return { added: true, output: stdout.trim() }
      },
    })
  }
  return { tools, capabilities }
}
