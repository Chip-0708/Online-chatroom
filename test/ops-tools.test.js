import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CONFIRM_TTL_MS,
  createOpsTools,
  isForbiddenUnit,
  normalizeAllowlist,
  parseCertExpiry,
  parseDiskUsage,
  parseDockerContainers,
  parseNginxServerNames,
  parseSystemdServices,
  parseSystemdTimers,
} from '../agent/ops/tools.js'
import { startOpsAgentNode } from '../agent/ops/node.js'
import { login, password, startOverlay } from './overlay-fixture.js'

const SAMPLE_SYSTEMCTL_SERVICES = [
  'lain.service    loaded active running lain.candlest.cc chatroom',
  'sshd.service    loaded active running OpenBSD Secure Shell server',
  'pnp.service     loaded active running PNP personal todo server',
  'pi.service      loaded active running PI backend service',
  'nginx.service   loaded active running A high performance web server',
].join('\n')

const SAMPLE_DOCKER_PS = [
  'pnp-web\tnginx:alpine\trunning\tUp 3 days',
  'pi-worker\tpython:3.12\texited\tExited (0) 2 hours ago',
].join('\n')

const SAMPLE_DF = [
  'Filesystem     1-blocks      Used Available Capacity Mounted on',
  'tmpfs          1073741824     1024 1073740800       1% /run',
  '/dev/vda1      53687091200 21474836480 32212254720      40% /',
  '/dev/vdb1      107374182400 10737418240 96636764160      10% /data',
].join('\n')

const SAMPLE_TIMERS = [
  'Mon 2026-12-07 03:00:00 CST 10h left Sun 2026-12-06 03:00:00 CST 13h ago lain-ops-cert-check.timer lain-ops-cert-check.service',
  'Mon 2026-12-07 00:00:00 CST 7h left  Sun 2026-12-06 00:00:00 CST 16h ago apt-daily.timer           apt-daily.service',
].join('\n')

function createMockEnv(overrides = {}) {
  const calls = []
  let currentTime = overrides.startTime ?? Date.parse('2026-12-06T04:00:00Z')

  const files = {
    '/etc/nginx/conf.d/lain.conf': `
      # comment server_name ignored.example.com;
      server {
        listen 443 ssl;
        server_name lain.candlest.cc;
      }
    `,
    '/etc/nginx/conf.d/apps.conf': `
      server {
        server_name pnp.candlest.cc pi.candlest.cc _;
      }
    `,
  }

  const fs = {
    async readdir(dir) {
      if (dir === '/etc/nginx/conf.d') return ['lain.conf', 'apps.conf', 'README.txt']
      if (dir === '/etc/letsencrypt/live') return ['lain.candlest.cc', 'pnp.candlest.cc', 'README']
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    async readFile(path) {
      if (path in files) return files[path]
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    async exists(path) {
      return path.endsWith('/fullchain.pem')
    },
  }

  const exec = async (cmd, args = []) => {
    calls.push([cmd, args])
    const key = [cmd, ...args].join(' ')
    if (cmd === 'systemctl' && args[0] === 'list-units') return { stdout: SAMPLE_SYSTEMCTL_SERVICES, stderr: '' }
    if (cmd === 'systemctl' && args[0] === 'is-active') return { stdout: 'active\n', stderr: '' }
    if (cmd === 'systemctl' && args[0] === 'list-timers') return { stdout: SAMPLE_TIMERS, stderr: '' }
    if (cmd === 'docker' && args[0] === 'ps') return { stdout: SAMPLE_DOCKER_PS, stderr: '' }
    if (cmd === 'docker' && args[0] === 'logs') return { stdout: 'container stdout line\n', stderr: 'container stderr line\n' }
    if (cmd === 'docker' && args[0] === 'restart') return { stdout: `${args[1]}\n`, stderr: '' }
    if (cmd === 'df') return { stdout: SAMPLE_DF, stderr: '' }
    if (cmd === 'openssl' && args[0] === 'x509') {
      if (args.includes('/etc/letsencrypt/live/lain.candlest.cc/fullchain.pem')) {
        return { stdout: 'notAfter=Mar  6 04:00:00 2027 GMT\n', stderr: '' }
      }
      return { stdout: 'notAfter=Dec 20 04:00:00 2026 GMT\n', stderr: '' }
    }
    if (cmd === 'sudo' && args[0] === '-n' && args[1] === 'journalctl') {
      return { stdout: `2026-12-06T04:00:00+0800 bt ${args[3]}[123]: ok\n`, stderr: '' }
    }
    if (cmd === 'sudo' && args[0] === '-n' && args[1] === 'systemctl' && (args[2] === 'restart' || args[2] === 'start')) {
      return { stdout: '', stderr: '' }
    }
    if (cmd === 'sudo' && args[0] === '-n' && args[1] === '/usr/local/sbin/lain-ops-create-timer') {
      return { stdout: `created lain-ops-${args[3]}.timer\n`, stderr: '' }
    }
    throw new Error(`未预期的模拟命令：${key}`)
  }

  const allowlist = overrides.allowlist ?? {
    // 故意在白名单里混入 lain.service 和 sshd，验证硬编码剔除
    systemd: ['pnp.service', 'pi', 'nginx.service', 'lain.service', 'sshd', 'ssh.service'],
    docker: ['pnp-web', 'pi-worker', 'lain'],
    jobs: ['cert-check', 'health-check'],
    jobTemplates: {
      'cert-check': { command: '/usr/bin/certbot', args: ['certificates'], description: '检查证书' },
      'health-check': { command: '/usr/bin/curl', args: ['-fsS', 'http://127.0.0.1:8090/'], description: '健康检查' },
    },
  }

  return {
    calls,
    fs,
    exec,
    allowlist,
    now: () => currentTime,
    advance(ms) {
      currentTime += ms
    },
  }
}

test('解析器单元测试：systemd、docker、nginx、df、证书与 timer', () => {
  const svcs = parseSystemdServices(SAMPLE_SYSTEMCTL_SERVICES)
  assert.equal(svcs.length, 5)
  assert.equal(svcs[2].name, 'pnp.service')
  assert.equal(svcs[2].sub, 'running')

  const containers = parseDockerContainers(SAMPLE_DOCKER_PS)
  assert.equal(containers.length, 2)
  assert.equal(containers[0].name, 'pnp-web')

  const names = parseNginxServerNames('# server_name bad.com;\nserver { server_name a.com b.com _; }')
  assert.deepEqual(names, ['a.com', 'b.com'])

  const disks = parseDiskUsage(SAMPLE_DF)
  assert.equal(disks.length, 2)
  assert.equal(disks[0].mount, '/')
  assert.equal(disks[0].usedPercent, 40)

  const cert = parseCertExpiry('notAfter=Dec 16 04:00:00 2026 GMT', Date.parse('2026-12-06T04:00:00Z'))
  assert.equal(cert.daysRemaining, 10)
  assert.equal(cert.expired, false)

  const timers = parseSystemdTimers(SAMPLE_TIMERS)
  assert.equal(timers.length, 2)
  assert.equal(timers[0].unit, 'lain-ops-cert-check.timer')
})

test('只读工具：list_services、service_logs、system_status、list_jobs', async () => {
  const env = createMockEnv()
  const tools = Object.fromEntries((await createOpsTools({
    allowlist: env.allowlist,
    exec: env.exec,
    fs: env.fs,
    now: env.now,
    systemInfo: () => ({ hostname: 'bt', os: 'linux x64', uptimeHours: 48, cpu: { cores: 4, loadAverage: [0.1, 0.2, 0.15] }, memory: { totalGB: 8, freeGB: 4 } }),
  })).map((t) => [t.name, t]))

  // list_services
  const listed = await tools.list_services.run({})
  assert.equal(listed.systemd.count, 5)
  assert.equal(listed.docker.count, 2)
  assert.equal(listed.nginx.active, 'active')
  assert.deepEqual(
    listed.nginx.sites.flatMap((s) => s.serverNames).sort(),
    ['lain.candlest.cc', 'pi.candlest.cc', 'pnp.candlest.cc'],
  )
  // lain.service 与 sshd 绝对不会出现在 allowlist 中
  assert.equal(listed.allowlist.systemd.includes('lain.service'), false)
  assert.equal(listed.allowlist.systemd.includes('sshd'), false)
  assert.equal(listed.systemd.services.find((s) => s.name === 'lain.service').allowlisted, false)
  assert.equal(listed.systemd.services.find((s) => s.name === 'pnp.service').allowlisted, true)

  // filter 过滤
  const filtered = await tools.list_services.run({ filter: 'pnp' })
  assert.deepEqual(filtered.systemd.services.map((s) => s.name), ['pnp.service'])
  assert.deepEqual(filtered.docker.containers.map((c) => c.name), ['pnp-web'])

  // service_logs: systemd & docker
  const piLogs = await tools.service_logs.run({ kind: 'systemd', name: 'pi', lines: 20 })
  assert.equal(piLogs.name, 'pi.service')
  assert.match(piLogs.logs, /pi\.service/)
  const dockerLogs = await tools.service_logs.run({ kind: 'docker', name: 'pnp-web', lines: 10 })
  assert.match(dockerLogs.logs, /container stdout line/)
  assert.match(dockerLogs.logs, /container stderr line/)

  // system_status
  const status = await tools.system_status.run({})
  assert.equal(status.hostname, 'bt')
  assert.equal(status.disks.length, 2)
  assert.equal(status.certificates.length, 2)
  assert.equal(status.certificates[0].domain, 'lain.candlest.cc')
  assert.equal(status.certificates[1].daysRemaining, 14)

  // list_jobs（默认仅列出 lain-ops- 前缀）
  const managedJobs = await tools.list_jobs.run({})
  assert.equal(managedJobs.count, 1)
  assert.equal(managedJobs.jobs[0].unit, 'lain-ops-cert-check.timer')
  assert.deepEqual(managedJobs.availableTemplates.map((t) => t.id), ['cert-check', 'health-check'])

  const allJobs = await tools.list_jobs.run({ onlyManaged: false })
  assert.equal(allJobs.count, 2)
})

test('白名单与硬编码禁止：即使配置文件误加 lain.service 或 sshd 也强制拒绝', async () => {
  assert.equal(isForbiddenUnit('lain.service'), true)
  assert.equal(isForbiddenUnit('LAIN'), true)
  assert.equal(isForbiddenUnit('sshd'), true)
  assert.equal(isForbiddenUnit('sshd.service'), true)
  assert.equal(isForbiddenUnit('ssh.service'), true)
  assert.equal(isForbiddenUnit('pnp.service'), false)

  const norm = normalizeAllowlist({
    systemd: ['lain.service', 'lain', 'sshd', 'sshd.service', 'ssh', 'pnp.service'],
    docker: ['lain', 'sshd', 'pnp-web'],
  })
  assert.deepEqual(norm.systemd, ['pnp.service'])
  assert.deepEqual(norm.docker, ['pnp-web'])

  const env = createMockEnv()
  const tools = Object.fromEntries((await createOpsTools({
    allowlist: env.allowlist,
    exec: env.exec,
    fs: env.fs,
    now: env.now,
  })).map((t) => [t.name, t]))

  await assert.rejects(tools.restart_service.run({ kind: 'systemd', name: 'lain.service' }), /硬编码禁止/)
  await assert.rejects(tools.restart_service.run({ kind: 'systemd', name: 'lain' }), /硬编码禁止/)
  await assert.rejects(tools.restart_service.run({ kind: 'systemd', name: 'sshd' }), /硬编码禁止/)
  await assert.rejects(tools.restart_service.run({ kind: 'systemd', name: 'ssh.service' }), /硬编码禁止/)
  await assert.rejects(tools.restart_service.run({ kind: 'systemd', name: 'mysql.service' }), /不在允许重启的白名单/)
  await assert.rejects(tools.restart_service.run({ kind: 'docker', name: 'unknown-app' }), /不在允许重启的白名单/)
  await assert.rejects(tools.service_logs.run({ kind: 'systemd', name: 'sshd' }), /禁止读取/)
  await assert.rejects(tools.service_logs.run({ kind: 'systemd', name: 'lain.service' }), /禁止读取/)
})

test('确认机制：首次返回 token、参数篡改拒绝、重复使用拒绝、过期拒绝、合法 token 执行', async () => {
  const env = createMockEnv()
  const tools = Object.fromEntries((await createOpsTools({
    allowlist: env.allowlist,
    exec: env.exec,
    fs: env.fs,
    now: env.now,
  })).map((t) => [t.name, t]))

  // 1. 首次调用不执行，只返回确认 token
  const first = await tools.restart_service.run({ kind: 'systemd', name: 'pnp' })
  assert.equal(first.needs_confirmation, true)
  assert.equal(typeof first.token, 'string')
  assert.match(first.summary, /pnp\.service/)
  assert.equal(env.calls.length, 0)

  // 2. 参数篡改（把 pnp 换成 pi）必须拒绝，且不能执行命令
  await assert.rejects(
    tools.restart_service.run({ kind: 'systemd', name: 'pi', token: first.token }),
    /不匹配/,
  )
  assert.equal(env.calls.length, 0)

  // 3. 跨工具复用 token（拿 restart_service 的 token 调 run_job）必须拒绝
  await assert.rejects(
    tools.run_job.run({ name: 'cert-check', token: first.token }),
    /不匹配/,
  )

  // 4. 携带正确 token 与原参数执行成功（注意 pnp 与 pnp.service 标准化后等价）
  const executed = await tools.restart_service.run({ kind: 'systemd', name: 'pnp.service', token: first.token })
  assert.equal(executed.restarted, true)
  assert.equal(executed.name, 'pnp.service')
  assert.equal(executed.active, 'active')
  assert.deepEqual(env.calls[0], ['sudo', ['-n', 'systemctl', 'restart', 'pnp.service']])

  // 5. 重复使用同一 token 必须拒绝（一次性）
  await assert.rejects(
    tools.restart_service.run({ kind: 'systemd', name: 'pnp.service', token: first.token }),
    /无效、已使用或已过期/,
  )

  // 6. 超过 2 分钟后 token 过期拒绝
  const second = await tools.restart_service.run({ kind: 'docker', name: 'pnp-web' })
  assert.equal(second.needs_confirmation, true)
  env.advance(CONFIRM_TTL_MS + 1000)
  await assert.rejects(
    tools.restart_service.run({ kind: 'docker', name: 'pnp-web', token: second.token }),
    /无效、已使用或已过期|已过期/,
  )
})

test('定时任务工具（run_job / create_job）确认流程与参数注入防护', async () => {
  const env = createMockEnv()
  const tools = Object.fromEntries((await createOpsTools({
    allowlist: env.allowlist,
    exec: env.exec,
    fs: env.fs,
    now: env.now,
  })).map((t) => [t.name, t]))

  // run_job 两步确认
  const runAsk = await tools.run_job.run({ name: 'cert-check' })
  assert.equal(runAsk.needs_confirmation, true)
  const runRes = await tools.run_job.run({ name: 'cert-check', token: runAsk.token })
  assert.equal(runRes.started, true)
  assert.equal(runRes.unit, 'lain-ops-cert-check.service')
  assert.deepEqual(env.calls.at(-1), ['sudo', ['-n', 'systemctl', 'start', 'lain-ops-cert-check.service']])

  // 未在白名单内的 run_job 拒绝
  await assert.rejects(tools.run_job.run({ name: 'unknown-job' }), /不在允许运行的白名单/)

  // create_job 两步确认
  const createAsk = await tools.create_job.run({
    name: 'nightly-cert',
    onCalendar: '*-*-* 03:00:00',
    template: 'cert-check',
    description: '每日证书巡检',
  })
  assert.equal(createAsk.needs_confirmation, true)
  assert.match(createAsk.summary, /lain-ops-nightly-cert\.timer/)

  // 修改 onCalendar 后原 token 拒绝
  await assert.rejects(
    tools.create_job.run({
      name: 'nightly-cert',
      onCalendar: 'hourly',
      template: 'cert-check',
      description: '每日证书巡检',
      token: createAsk.token,
    }),
    /不匹配/,
  )

  const createRes = await tools.create_job.run({
    name: 'nightly-cert',
    onCalendar: '*-*-* 03:00:00',
    template: 'cert-check',
    description: '每日证书巡检',
    token: createAsk.token,
  })
  assert.equal(createRes.created, true)
  assert.equal(createRes.timerUnit, 'lain-ops-nightly-cert.timer')

  // 未授权模板拒绝（不允许传任意命令）
  await assert.rejects(
    tools.create_job.run({ name: 'evil', onCalendar: 'daily', template: 'rm -rf /' }),
    /未知或未授权的任务模板/,
  )

  // 参数注入与边界校验防护
  await assert.rejects(tools.service_logs.run({ kind: 'systemd', name: 'pnp; rm -rf /', lines: 10 }), /非法/)
  await assert.rejects(tools.service_logs.run({ kind: 'systemd', name: '-u', lines: 10 }), /非法/)
  await assert.rejects(tools.service_logs.run({ kind: 'systemd', name: 'pnp', lines: 201 }), /1 到 200/)
  await assert.rejects(tools.service_logs.run({ kind: 'systemd', name: 'pnp', lines: 0 }), /1 到 200/)
  await assert.rejects(tools.service_logs.run({ kind: 'docker', name: '$(whoami)', lines: 10 }), /非法/)
  await assert.rejects(tools.create_job.run({ name: '../bad', onCalendar: 'daily', template: 'cert-check' }), /非法/)
  await assert.rejects(tools.create_job.run({ name: 'ok-job', onCalendar: 'daily; id', template: 'cert-check' }), /非法/)
})

test('运维 Agent 节点经覆盖网络接入并暴露 7 个 MCP 工具', { timeout: 60_000 }, async (t) => {
  const env = createMockEnv()
  const overlay = await startOverlay(t)
  const admin = await overlay.openClient()
  assert.equal((await admin.request('register', { name: 'OpsAdmin', password })).ok, true)
  await login(admin, 'OpsAdmin')

  const agent = await startOpsAgentNode({
    server: overlay.server.url,
    module: overlay.module,
    user: 'OpsAdmin',
    password,
    name: 'bt-ops',
    allowlist: env.allowlist,
    exec: env.exec,
    fs: env.fs,
    now: env.now,
  })
  t.after(() => agent.close())

  const listed = await admin.waitFor((event) => event.type === 'nodes' && event.nodes.length === 1)
  assert.equal(listed.nodes[0].name, 'bt-ops')
  assert.deepEqual(
    listed.nodes[0].tools.map((tool) => tool.name),
    ['list_services', 'service_logs', 'system_status', 'restart_service', 'list_jobs', 'run_job', 'create_job'],
  )
})
