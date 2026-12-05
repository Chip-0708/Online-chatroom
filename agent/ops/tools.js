// bt 服务器运维 Agent 节点工具集（MCP 格式）。
//
// 工具清单（7 个）：
//   只读：list_services、service_logs、system_status、list_jobs
//   需确认：restart_service、run_job、create_job
//
// 安全边界：
//   - 所有外部命令通过 execFile（非 shell）执行，严格校验参数格式，防止命令注入。
//   - 白名单从 allowlist.json 读取（默认 /opt/lain-ops/allowlist.json），硬编码禁止
//     lain.service 与 sshd（以及变体如 ssh.service、lain），即使配置文件误加也强制拒绝。
//   - 确认机制在节点内实现：需确认工具首次调用不执行，返回 { needs_confirmation: true, token, summary }；
//     再次调用须携带该 token 且工具名与标准化后的参数完全一致；token 一次性有效，2 分钟过期。

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { access, readdir, readFile } from 'node:fs/promises'
import { arch, cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_ALLOWLIST_PATH = '/opt/lain-ops/allowlist.json'
export const DEFAULT_NGINX_CONF_DIR = '/etc/nginx/conf.d'
export const DEFAULT_CERT_DIR = '/etc/letsencrypt/live'
export const DEFAULT_JOB_PREFIX = 'lain-ops-'
export const CONFIRM_TTL_MS = 2 * 60 * 1000
export const MAX_LOG_LINES = 200
export const MAX_LOG_CHARS = 12_000

// 硬编码禁止重启或操作的关键单元（归一化后比对）
export const FORBIDDEN_UNITS = new Set([
  'lain',
  'lain.service',
  'sshd',
  'sshd.service',
  'ssh',
  'ssh.service',
])

const UNIT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9@._:-]{0,127}$/
const DOCKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const JOB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const ON_CALENDAR_RE = /^[A-Za-z0-9*:,./_ -]{1,80}$/
const SAFE_ARG_RE = /^[A-Za-z0-9_./:@%+=,-]{1,256}$/
const GB = 1024 ** 3

const round = (value, digits = 2) => Number(value.toFixed(digits))

/** 归一化 systemd 单元名用于禁止名单比对。 */
export function normalizeUnitName(name) {
  return String(name ?? '').trim().toLowerCase()
}

export function isForbiddenUnit(name) {
  const norm = normalizeUnitName(name)
  if (!norm) return true
  if (FORBIDDEN_UNITS.has(norm)) return true
  // 去掉 .service 后缀再检查一次，防止 lain.service / sshd.service 及其别名绕过
  const base = norm.endsWith('.service') ? norm.slice(0, -'.service'.length) : norm
  return FORBIDDEN_UNITS.has(base) || FORBIDDEN_UNITS.has(`${base}.service`)
}

export function assertValidUnitName(name, label = '服务名') {
  if (typeof name !== 'string' || !UNIT_NAME_RE.test(name) || name.startsWith('-')) {
    throw new Error(`非法的${label}：${String(name)}`)
  }
  return name
}

export function assertValidDockerName(name) {
  if (typeof name !== 'string' || !DOCKER_NAME_RE.test(name) || name.startsWith('-')) {
    throw new Error(`非法的容器名：${String(name)}`)
  }
  return name
}

export function assertValidJobName(name) {
  if (typeof name !== 'string' || !JOB_NAME_RE.test(name)) {
    throw new Error(`非法的任务名：${String(name)}（仅允许小写字母、数字和连字符，1–48 字符）`)
  }
  return name
}

export function assertValidOnCalendar(expr) {
  if (typeof expr !== 'string' || !ON_CALENDAR_RE.test(expr.trim())) {
    throw new Error(`非法的定时表达式 OnCalendar：${String(expr)}`)
  }
  const trimmed = expr.trim()
  if (/[;`$()|&<>\\\n\r]/.test(trimmed)) {
    throw new Error(`定时表达式包含非法字符：${trimmed}`)
  }
  return trimmed
}

/** 稳定序列化用于参数绑定哈希（递归对对象键排序，忽略 token 字段）。 */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const keys = Object.keys(value).filter((k) => k !== 'token' && value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`
}

function digestCall(toolName, args) {
  return createHash('sha256').update(`${toolName}\0${canonicalize(args)}`).digest('hex')
}

/**
 * 一次性确认令牌存储：
 *   - 绑定 toolName + 规范化后的参数
 *   - 有效期默认 2 分钟
 *   - 验证成功后立即删除（一次性）
 */
export function createConfirmationStore({ ttlMs = CONFIRM_TTL_MS, now = () => Date.now() } = {}) {
  const pending = new Map()

  function prune() {
    const current = now()
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= current) pending.delete(token)
    }
  }

  return {
    issue(toolName, args, summary) {
      prune()
      const token = randomBytes(9).toString('base64url')
      const expiresAt = now() + ttlMs
      pending.set(token, { toolName, digest: digestCall(toolName, args), expiresAt, summary })
      return {
        needs_confirmation: true,
        token,
        expires_in_seconds: Math.round(ttlMs / 1000),
        summary,
      }
    },

    verifyAndConsume(token, toolName, args) {
      prune()
      if (typeof token !== 'string' || !token.trim()) {
        throw new Error('缺少确认 token。')
      }
      const entry = pending.get(token)
      if (!entry) {
        throw new Error('确认 token 无效、已使用或已过期，请重新发起操作获取新的 token。')
      }
      if (entry.expiresAt <= now()) {
        pending.delete(token)
        throw new Error('确认 token 已过期（超过 2 分钟），请重新发起操作获取新的 token。')
      }
      const expected = digestCall(toolName, args)
      if (entry.toolName !== toolName || entry.digest !== expected) {
        throw new Error('确认 token 与当前工具或参数不匹配，已拒绝执行。')
      }
      pending.delete(token)
      return true
    },

    size() {
      prune()
      return pending.size
    },
  }
}

/**
 * 解析并净化白名单配置。
 * 强制剔除硬编码禁止项（lain.service、sshd 等）。
 */
export function normalizeAllowlist(raw = {}) {
  const filterServices = (list) => {
    const out = new Set()
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || !UNIT_NAME_RE.test(trimmed) || trimmed.startsWith('-')) continue
      if (isForbiddenUnit(trimmed)) continue
      out.add(trimmed)
    }
    return [...out]
  }

  const filterContainers = (list) => {
    const out = new Set()
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || !DOCKER_NAME_RE.test(trimmed) || trimmed.startsWith('-')) continue
      if (isForbiddenUnit(trimmed)) continue
      out.add(trimmed)
    }
    return [...out]
  }

  const filterJobs = (list) => {
    const out = new Set()
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || !JOB_NAME_RE.test(trimmed)) continue
      out.add(trimmed)
    }
    return [...out]
  }

  // 允许 create_job 选择的预定义命令模板：{ [templateId]: { command: '/usr/bin/...', args?: [...], description?: '...' } }
  const jobTemplates = {}
  if (raw.jobTemplates && typeof raw.jobTemplates === 'object' && !Array.isArray(raw.jobTemplates)) {
    for (const [id, tpl] of Object.entries(raw.jobTemplates)) {
      if (!JOB_NAME_RE.test(id) || !tpl || typeof tpl.command !== 'string') continue
      if (!tpl.command.startsWith('/') || !SAFE_ARG_RE.test(tpl.command)) continue
      const args = Array.isArray(tpl.args)
        ? tpl.args.filter((a) => typeof a === 'string' && SAFE_ARG_RE.test(a))
        : []
      jobTemplates[id] = {
        command: tpl.command,
        args,
        description: String(tpl.description ?? '').slice(0, 200),
      }
    }
  }

  return {
    systemd: filterServices(raw.systemd ?? raw.services),
    docker: filterContainers(raw.docker ?? raw.containers),
    logs: {
      systemd: filterServices(raw.logs?.systemd ?? raw.systemd ?? raw.services),
      docker: filterContainers(raw.logs?.docker ?? raw.docker ?? raw.containers),
    },
    jobs: filterJobs(raw.jobs),
    jobTemplates,
  }
}

export async function loadAllowlist(allowlistPath = DEFAULT_ALLOWLIST_PATH) {
  try {
    const content = await readFile(allowlistPath, 'utf8')
    return normalizeAllowlist(JSON.parse(content))
  } catch (error) {
    if (error.code === 'ENOENT') return normalizeAllowlist({})
    throw new Error(`读取白名单配置失败（${allowlistPath}）：${error.message}`)
  }
}

/** 默认命令执行器：使用 execFile（绝不经过 shell）。 */
export async function defaultExec(command, args = [], options = {}) {
  const { stdout = '', stderr = '' } = await execFileAsync(command, args, {
    timeout: options.timeout ?? 10_000,
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    encoding: 'utf8',
  })
  return { stdout, stderr }
}

/** 解析 `systemctl list-units --type=service --all --no-pager --no-legend --plain` 输出。 */
export function parseSystemdServices(stdout) {
  const services = []
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 4) continue
    const [unit, load, active, sub, ...descParts] = parts
    if (!unit.endsWith('.service')) continue
    services.push({
      name: unit,
      load,
      active,
      sub,
      description: descParts.join(' '),
    })
  }
  return services
}

/** 解析 `docker ps -a --format '{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}'` 输出。 */
export function parseDockerContainers(stdout) {
  const containers = []
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const [name, image = '', state = '', status = ''] = line.split('\t')
    if (!name) continue
    containers.push({ name, image, state, status })
  }
  return containers
}

/** 从 nginx 配置文件文本中提取 server_name 列表（忽略注释行与无效占位）。 */
export function parseNginxServerNames(confText) {
  const names = new Set()
  const lines = String(confText ?? '').split('\n')
  const cleaned = lines
    .map((line) => {
      const idx = line.indexOf('#')
      return idx >= 0 ? line.slice(0, idx) : line
    })
    .join('\n')
  const re = /(?:^|[{;\n])\s*server_name\s+([^;]+);/g
  let match
  while ((match = re.exec(cleaned)) !== null) {
    for (const token of match[1].trim().split(/\s+/)) {
      if (!token || token === '_') continue
      names.add(token)
    }
  }
  return [...names]
}

/** 解析 `df -B1 -P` 输出，跳过虚拟文件系统。 */
export function parseDiskUsage(stdout) {
  const disks = []
  const lines = String(stdout ?? '').trim().split('\n')
  for (const line of lines.slice(1)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 6) continue
    const [filesystem, totalStr, usedStr, availStr, percentStr, ...mountParts] = parts
    if (['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'udev'].includes(filesystem)) continue
    const total = Number(totalStr)
    const used = Number(usedStr)
    const available = Number(availStr)
    if (!Number.isFinite(total) || total <= 0) continue
    disks.push({
      filesystem,
      mount: mountParts.join(' '),
      totalGB: round(total / GB),
      usedGB: round(used / GB),
      availableGB: round(available / GB),
      usedPercent: Number(percentStr.replace('%', '')) || round((used / total) * 100, 1),
    })
  }
  return disks
}

/** 解析 `openssl x509 -enddate -noout` 输出，如 `notAfter=May 12 03:14:15 2027 GMT`。 */
export function parseCertExpiry(stdout, nowMs = Date.now()) {
  const match = /notAfter=(.+)/.exec(String(stdout ?? ''))
  if (!match) return null
  const expiresAt = Date.parse(match[1].trim())
  if (Number.isNaN(expiresAt)) return null
  const daysRemaining = round((expiresAt - nowMs) / (24 * 3600 * 1000), 1)
  return {
    notAfter: new Date(expiresAt).toISOString(),
    daysRemaining,
    expired: daysRemaining < 0,
  }
}

/** 解析 `systemctl list-timers --all --no-pager --no-legend --plain` 输出。 */
export function parseSystemdTimers(stdout) {
  const timers = []
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const tokens = line.split(/\s+/)
    const timerIdx = tokens.findIndex((t) => t.endsWith('.timer'))
    if (timerIdx === -1) continue
    const unit = tokens[timerIdx]
    const activates = tokens[timerIdx + 1] ?? ''
    const before = tokens.slice(0, timerIdx).join(' ')
    timers.push({
      unit,
      activates,
      scheduleInfo: before,
    })
  }
  return timers
}

/** 默认文件系统适配器（便于测试注入）。 */
function defaultFs() {
  return {
    readdir,
    readFile,
    async exists(path) {
      try {
        await access(path)
        return true
      } catch {
        return false
      }
    },
  }
}

/**
 * 创建运维工具集（MCP 格式）。
 *
 * @param {object} options
 * @param {object} [options.allowlist] - 直接传入白名单对象（测试或自定义用）
 * @param {string} [options.allowlistPath] - 白名单文件路径（未传 allowlist 时从此路径读取）
 * @param {function} [options.exec] - 命令执行器 (cmd, args, opts) => Promise<{ stdout, stderr }>
 * @param {object} [options.fs] - 文件系统适配 { readdir, readFile, exists }
 * @param {string} [options.nginxConfDir] - nginx 配置目录，默认 /etc/nginx/conf.d
 * @param {string} [options.certDir] - TLS 证书目录，默认 /etc/letsencrypt/live
 * @param {string} [options.jobPrefix] - 定时任务 systemd 单元前缀，默认 lain-ops-
 * @param {boolean} [options.useSudo] - 特权命令是否前缀 sudo -n（生产环境默认 true）
 * @param {string} [options.timerHelper] - 创建 systemd timer 的受限辅助脚本路径
 * @param {function} [options.now] - 时钟函数（测试用）
 * @param {number} [options.confirmTtlMs] - 确认 token 有效期（毫秒）
 * @param {function} [options.systemInfo] - 读取主机基础信息的函数（测试可替换）
 */
export async function createOpsTools(options = {}) {
  const exec = options.exec ?? defaultExec
  const fs = options.fs ?? defaultFs()
  const nginxConfDir = options.nginxConfDir ?? DEFAULT_NGINX_CONF_DIR
  const certDir = options.certDir ?? DEFAULT_CERT_DIR
  const jobPrefix = options.jobPrefix ?? DEFAULT_JOB_PREFIX
  const useSudo = options.useSudo ?? true
  const timerHelper = options.timerHelper ?? '/usr/local/sbin/lain-ops-create-timer'
  const now = options.now ?? (() => Date.now())
  const confirmStore = createConfirmationStore({ ttlMs: options.confirmTtlMs ?? CONFIRM_TTL_MS, now })

  const allowlist = options.allowlist
    ? normalizeAllowlist(options.allowlist)
    : await loadAllowlist(options.allowlistPath ?? DEFAULT_ALLOWLIST_PATH)

  const systemInfo = options.systemInfo ?? (() => {
    const processors = cpus()
    return {
      hostname: hostname(),
      os: `${platform()} ${release()} ${arch()}`,
      uptimeHours: round(uptime() / 3600, 1),
      cpu: {
        model: processors[0]?.model ?? 'unknown',
        cores: processors.length,
        loadAverage: loadavg().map((v) => round(v, 2)),
      },
      memory: {
        totalGB: round(totalmem() / GB),
        freeGB: round(freemem() / GB),
        usedGB: round((totalmem() - freemem()) / GB),
        usedPercent: round(((totalmem() - freemem()) / totalmem()) * 100, 1),
      },
    }
  })

  function runPrivileged(command, args, opts) {
    if (useSudo) return exec('sudo', ['-n', command, ...args], opts)
    return exec(command, args, opts)
  }

  function resolveServiceUnit(name) {
    assertValidUnitName(name)
    return name.endsWith('.service') ? name : `${name}.service`
  }

  function isAllowedSystemd(name, list) {
    const unit = resolveServiceUnit(name)
    const bare = unit.slice(0, -'.service'.length)
    return list.some((item) => item === unit || item === bare || `${item}.service` === unit)
  }

  async function listNginxSites() {
    const sites = []
    let entries = []
    try {
      entries = await fs.readdir(nginxConfDir)
    } catch {
      return { dir: nginxConfDir, nginxActive: 'unknown', sites: [] }
    }
    const confFiles = entries.filter((f) => typeof f === 'string' && f.endsWith('.conf')).sort()
    for (const file of confFiles) {
      try {
        const content = await fs.readFile(join(nginxConfDir, file), 'utf8')
        const serverNames = parseNginxServerNames(content)
        sites.push({ file, serverNames })
      } catch (error) {
        sites.push({ file, serverNames: [], error: error.message })
      }
    }
    let nginxActive = 'unknown'
    try {
      const { stdout } = await exec('systemctl', ['is-active', 'nginx.service'], { timeout: 3000 })
      nginxActive = stdout.trim() || 'unknown'
    } catch (error) {
      nginxActive = String(error.stdout ?? '').trim() || 'inactive'
    }
    return { dir: nginxConfDir, nginxActive, sites }
  }

  async function listCerts() {
    const certs = []
    let domains = []
    try {
      domains = await fs.readdir(certDir)
    } catch {
      return certs
    }
    for (const domain of domains.sort()) {
      if (domain.startsWith('.') || domain === 'README') continue
      const certPath = join(certDir, domain, 'fullchain.pem')
      if (!(await fs.exists(certPath))) continue
      try {
        const { stdout } = await exec('openssl', ['x509', '-enddate', '-noout', '-in', certPath], { timeout: 3000 })
        const parsed = parseCertExpiry(stdout, now())
        if (parsed) certs.push({ domain, certPath, ...parsed })
      } catch (error) {
        certs.push({ domain, certPath, error: error.message })
      }
    }
    return certs
  }

  const tools = [
    {
      name: 'list_services',
      description: '只读：列出服务器上的 systemd 服务、Docker 容器和 Nginx 站点（/etc/nginx/conf.d/*.conf 的 server_name）及其运行状态。可按 filter 过滤名称。',
      inputSchema: {
        type: 'object',
        properties: {
          filter: { type: 'string', description: '可选：按关键词过滤服务/容器/站点名（不区分大小写）' },
          onlyAllowlisted: { type: 'boolean', description: '可选：仅列出白名单内的 systemd 服务与 Docker 容器，默认 false' },
        },
      },
      async run({ filter = '', onlyAllowlisted = false } = {}) {
        const keyword = String(filter ?? '').trim().toLowerCase()
        const match = (text) => !keyword || String(text).toLowerCase().includes(keyword)

        let systemdServices = []
        let systemdError = null
        try {
          const { stdout } = await exec('systemctl', [
            'list-units', '--type=service', '--all', '--no-pager', '--no-legend', '--plain',
          ])
          systemdServices = parseSystemdServices(stdout)
            .map((svc) => ({
              ...svc,
              allowlisted: !isForbiddenUnit(svc.name) && isAllowedSystemd(svc.name, allowlist.systemd),
            }))
            .filter((svc) => (!onlyAllowlisted || svc.allowlisted) && match(svc.name))
        } catch (error) {
          systemdError = error.message
        }

        let dockerContainers = []
        let dockerError = null
        try {
          const { stdout } = await exec('docker', [
            'ps', '-a', '--format', '{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}',
          ])
          dockerContainers = parseDockerContainers(stdout)
            .map((c) => ({
              ...c,
              allowlisted: !isForbiddenUnit(c.name) && allowlist.docker.includes(c.name),
            }))
            .filter((c) => (!onlyAllowlisted || c.allowlisted) && match(c.name))
        } catch (error) {
          dockerError = error.message
        }

        const nginx = await listNginxSites()
        const nginxSites = nginx.sites.filter(
          (site) => match(site.file) || site.serverNames.some((n) => match(n)),
        )

        return {
          systemd: { services: systemdServices, count: systemdServices.length, error: systemdError },
          docker: { containers: dockerContainers, count: dockerContainers.length, error: dockerError },
          nginx: { dir: nginx.dir, active: nginx.nginxActive, sites: nginxSites, count: nginxSites.length },
          allowlist: { systemd: allowlist.systemd, docker: allowlist.docker },
        }
      },
    },

    {
      name: 'service_logs',
      description: '只读：查看指定 systemd 服务（journalctl -u）或 Docker 容器（docker logs）最近 N 行日志（N ≤ 200）。',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['systemd', 'docker'], description: '目标类型：systemd 或 docker' },
          name: { type: 'string', description: '服务名（如 pnp.service 或 pi）或容器名' },
          lines: { type: 'integer', description: '返回最近多少行，范围 1–200，默认 50' },
        },
        required: ['kind', 'name'],
      },
      async run({ kind, name, lines = 50 } = {}) {
        if (kind !== 'systemd' && kind !== 'docker') {
          throw new Error('kind 必须是 systemd 或 docker。')
        }
        const n = Number(lines)
        if (!Number.isInteger(n) || n < 1 || n > MAX_LOG_LINES) {
          throw new Error(`lines 必须是 1 到 ${MAX_LOG_LINES} 之间的整数。`)
        }

        let output = ''
        let target = ''
        if (kind === 'systemd') {
          const unit = resolveServiceUnit(name)
          if (isForbiddenUnit(unit)) {
            throw new Error(`禁止读取受保护服务 ${unit} 的日志。`)
          }
          if (allowlist.logs.systemd.length > 0 && !isAllowedSystemd(unit, allowlist.logs.systemd)) {
            throw new Error(`服务 ${unit} 不在日志允许白名单中。`)
          }
          target = unit
          const { stdout } = await runPrivileged('journalctl', [
            '-u', unit, '-n', String(n), '--no-pager', '--output=short-iso',
          ])
          output = stdout
        } else {
          const container = assertValidDockerName(name)
          if (isForbiddenUnit(container)) {
            throw new Error(`禁止读取受保护容器 ${container} 的日志。`)
          }
          if (allowlist.logs.docker.length > 0 && !allowlist.logs.docker.includes(container)) {
            throw new Error(`容器 ${container} 不在日志允许白名单中。`)
          }
          target = container
          const { stdout, stderr } = await exec('docker', ['logs', '--tail', String(n), container])
          output = [stdout, stderr].filter(Boolean).join('\n')
        }

        const truncated = output.length > MAX_LOG_CHARS
        const text = truncated ? output.slice(-MAX_LOG_CHARS) : output
        return { kind, name: target, linesRequested: n, truncated, logs: text }
      },
    },

    {
      name: 'system_status',
      description: '只读：查看服务器负载、内存、磁盘使用情况以及 TLS 证书到期时间。',
      inputSchema: { type: 'object', properties: {} },
      async run() {
        const base = systemInfo()
        let disks = []
        let diskError = null
        try {
          const { stdout } = await exec('df', ['-B1', '-P'], { timeout: 5000 })
          disks = parseDiskUsage(stdout)
        } catch (error) {
          diskError = error.message
        }
        const certificates = await listCerts()
        return { ...base, disks, diskError, certificates }
      },
    },

    {
      name: 'restart_service',
      description: '需确认：重启白名单中的 systemd 服务或 Docker 容器（严禁重启 lain.service 和 sshd）。首次调用不执行，返回确认 token 与摘要；用户确认后携带原参数与 token 再次调用才执行。',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['systemd', 'docker'], description: '目标类型：systemd 或 docker' },
          name: { type: 'string', description: '服务名或容器名（必须在白名单内）' },
          token: { type: 'string', description: '首次调用返回的一次性确认 token（2 分钟有效）' },
        },
        required: ['kind', 'name'],
      },
      async run({ kind, name, token } = {}) {
        if (kind !== 'systemd' && kind !== 'docker') {
          throw new Error('kind 必须是 systemd 或 docker。')
        }
        let target
        if (kind === 'systemd') {
          target = resolveServiceUnit(name)
          if (isForbiddenUnit(target)) {
            throw new Error(`安全策略硬编码禁止重启 ${target}。`)
          }
          if (!isAllowedSystemd(target, allowlist.systemd)) {
            throw new Error(`服务 ${target} 不在允许重启的白名单中。`)
          }
        } else {
          target = assertValidDockerName(name)
          if (isForbiddenUnit(target)) {
            throw new Error(`安全策略硬编码禁止重启 ${target}。`)
          }
          if (!allowlist.docker.includes(target)) {
            throw new Error(`容器 ${target} 不在允许重启的白名单中。`)
          }
        }

        const boundArgs = { kind, name: target }
        if (!token) {
          return confirmStore.issue(
            'restart_service',
            boundArgs,
            `即将重启 ${kind === 'systemd' ? 'systemd 服务' : 'Docker 容器'}：${target}。请向用户确认后携带 token 再次调用。`,
          )
        }

        confirmStore.verifyAndConsume(token, 'restart_service', boundArgs)

        if (kind === 'systemd') {
          await runPrivileged('systemctl', ['restart', target], { timeout: 15_000 })
          let active = 'unknown'
          try {
            const { stdout } = await exec('systemctl', ['is-active', target], { timeout: 5000 })
            active = stdout.trim()
          } catch (error) {
            active = String(error.stdout ?? '').trim() || 'unknown'
          }
          return { restarted: true, kind, name: target, active }
        }

        await exec('docker', ['restart', target], { timeout: 15_000 })
        return { restarted: true, kind, name: target }
      },
    },

    {
      name: 'list_jobs',
      description: '只读：列出服务器上的定时任务（systemd timer），默认可筛选 lain-ops 管理的任务。',
      inputSchema: {
        type: 'object',
        properties: {
          onlyManaged: { type: 'boolean', description: '是否仅显示以 lain-ops- 开头的运维定时任务，默认 true' },
        },
      },
      async run({ onlyManaged = true } = {}) {
        const { stdout } = await exec('systemctl', [
          'list-timers', '--all', '--no-pager', '--no-legend', '--plain',
        ])
        let timers = parseSystemdTimers(stdout)
        if (onlyManaged) {
          timers = timers.filter(
            (t) => t.unit.startsWith(jobPrefix) || allowlist.jobs.some((j) => `${jobPrefix}${j}.timer` === t.unit || `${j}.timer` === t.unit),
          )
        }
        return {
          prefix: jobPrefix,
          jobs: timers,
          count: timers.length,
          availableTemplates: Object.entries(allowlist.jobTemplates).map(([id, tpl]) => ({
            id,
            description: tpl.description,
          })),
        }
      },
    },

    {
      name: 'run_job',
      description: '需确认：立即触发一次白名单或 lain-ops 管理的定时任务（systemctl start <unit>.service）。首次调用返回确认 token。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '任务短名（不含前缀和后缀，如 backup-db）' },
          token: { type: 'string', description: '首次调用返回的一次性确认 token' },
        },
        required: ['name'],
      },
      async run({ name, token } = {}) {
        const jobName = assertValidJobName(name)
        const unit = `${jobPrefix}${jobName}.service`
        if (isForbiddenUnit(unit) || isForbiddenUnit(jobName)) {
          throw new Error(`安全策略禁止操作 ${unit}。`)
        }
        if (allowlist.jobs.length > 0 && !allowlist.jobs.includes(jobName)) {
          throw new Error(`定时任务 ${jobName} 不在允许运行的白名单中。`)
        }

        const boundArgs = { name: jobName }
        if (!token) {
          return confirmStore.issue(
            'run_job',
            boundArgs,
            `即将立即执行定时任务 ${jobName}（systemd 单元：${unit}）。请向用户确认后携带 token 再次调用。`,
          )
        }

        confirmStore.verifyAndConsume(token, 'run_job', boundArgs)
        await runPrivileged('systemctl', ['start', unit], { timeout: 15_000 })
        return { started: true, name: jobName, unit }
      },
    },

    {
      name: 'create_job',
      description: '需确认：使用白名单预定义命令模板创建一个新的 systemd timer 定时任务。不接受任意 shell 命令。首次调用返回确认 token。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '任务短名（小写字母、数字、连字符，最终单元名为 lain-ops-<name>.timer）' },
          onCalendar: { type: 'string', description: 'systemd OnCalendar 表达式，例如 daily、hourly 或 *-*-* 03:00:00' },
          template: { type: 'string', description: '白名单中预定义的命令模板 ID（通过 list_jobs 查看 availableTemplates）' },
          description: { type: 'string', description: '可选：任务说明（纯文本，最多 120 字符）' },
          token: { type: 'string', description: '首次调用返回的一次性确认 token' },
        },
        required: ['name', 'onCalendar', 'template'],
      },
      async run({ name, onCalendar, template, description = '', token } = {}) {
        const jobName = assertValidJobName(name)
        const schedule = assertValidOnCalendar(onCalendar)
        if (typeof template !== 'string' || !Object.hasOwn(allowlist.jobTemplates, template)) {
          const available = Object.keys(allowlist.jobTemplates)
          throw new Error(
            available.length
              ? `未知或未授权的任务模板 ${String(template)}，可用模板：${available.join('、')}。`
              : '白名单未配置任何可用的 jobTemplates 模板，无法创建定时任务。',
          )
        }
        const safeDesc = String(description ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
        const timerUnit = `${jobPrefix}${jobName}.timer`
        const serviceUnit = `${jobPrefix}${jobName}.service`
        if (isForbiddenUnit(serviceUnit) || isForbiddenUnit(timerUnit)) {
          throw new Error(`安全策略禁止创建 ${timerUnit}。`)
        }

        const boundArgs = { name: jobName, onCalendar: schedule, template, description: safeDesc }
        if (!token) {
          return confirmStore.issue(
            'create_job',
            boundArgs,
            `即将创建定时任务 ${timerUnit}（周期：${schedule}，模板：${template}）。请向用户确认后携带 token 再次调用。`,
          )
        }

        confirmStore.verifyAndConsume(token, 'create_job', boundArgs)
        const helperArgs = [
          '--name', jobName,
          '--calendar', schedule,
          '--template', template,
        ]
        if (safeDesc) helperArgs.push('--description', safeDesc)

        const { stdout } = await runPrivileged(timerHelper, helperArgs, { timeout: 15_000 })
        return {
          created: true,
          name: jobName,
          timerUnit,
          serviceUnit,
          onCalendar: schedule,
          template,
          output: stdout.trim(),
        }
      },
    },
  ]

  return tools
}

// 导出内部辅助以便单元测试或节点脚本使用
export const _internals = {
  basename,
  canonicalize,
  digestCall,
}
