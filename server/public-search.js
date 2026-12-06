const FETCH_TIMEOUT_MS = 10_000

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
  const repository = query.match(/(?:^|\s)repo:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=\s|$)/)?.[1]
  const q = encodeURIComponent(query)
  const url = repository
    ? `https://api.github.com/repos/${repository}`
    : `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=${limit}`
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Wired-DeepResearch/1.0',
  }
  const token = env?.GITHUB_TOKEN?.trim()
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetchWithTimeout(fetcher, url, { headers }, signal)
  if (repository && res.status === 404) return []
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const data = await res.json()
  const items = repository ? [data] : Array.isArray(data?.items) ? data.items : []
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

const searchers = Object.freeze({ arxiv: searchArxiv, github: searchGithub, huggingface: searchHuggingFace })
export const PUBLIC_SOURCES = Object.freeze(Object.keys(searchers))

export function searchPublicSource(source, query, { fetcher = globalThis.fetch, signal, env, limit = 4 } = {}) {
  if (!Object.hasOwn(searchers, source)) throw new Error('不支持该公开检索来源。')
  return searchers[source](query, { fetcher, signal, env, limit })
}
