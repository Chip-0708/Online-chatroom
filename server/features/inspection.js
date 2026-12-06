import { randomUUID } from 'node:crypto'

const sender = { id: 'ai:agent-os', name: 'Agent OS', icon: '⌘', bot: true }

function systemSummary(result) {
  const load = result?.cpu?.loadAverage?.[0]
  const { usedPercent, freeGB, totalGB } = result?.memory ?? {}
  const metrics = []
  if (Number.isFinite(load)) metrics.push(`1 分钟负载 ${load}`)
  if (Number.isFinite(usedPercent)) metrics.push(`内存使用 ${usedPercent}%`)
  else if (Number.isFinite(freeGB) && Number.isFinite(totalGB)) metrics.push(`可用内存 ${freeGB} / ${totalGB} GiB`)
  return metrics.join(' · ') || null
}

function gpuSummary(result) {
  const { nodeCount, runningJobs, pendingJobs } = result ?? {}
  if (![nodeCount, runningJobs, pendingJobs].every(Number.isInteger)) return null
  return `${nodeCount} 台 GPU 节点 · ${runningJobs} 个运行 · ${pendingJobs} 个排队`
}

function scheduleSummary(result) {
  const tasks = Array.isArray(result) ? result : result?.tasks
  if (!Array.isArray(tasks)) return null
  const pending = tasks.filter((task) => task && !task.done && typeof task.title === 'string')
  const upcoming = pending.toSorted((a, b) => String(a.due ?? '9999').localeCompare(String(b.due ?? '9999')))
    .slice(0, 3).map(({ title, due }) => `${/^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due} ` : ''}${title.slice(0, 120)}`)
  return [`${pending.length} 项未完成`, ...upcoming].join('\n')
}

const checks = [
  { label: '系统状态', tools: ['system_status'], summarize: systemSummary },
  { label: 'GPU 队列', tools: ['slurm_cluster_status', 'h100_ondemand_status'], summarize: gpuSummary },
  { label: '待办与日程', tools: ['pnp_list'], summarize: scheduleSummary },
]

const errors = {
  CIRCUIT_OPEN: '节点暂时熔断。',
  NODE_OFFLINE: '节点已离线。',
  NODE_TIMEOUT: '等待节点回执超时。',
}

export function inspectionFeature({ agentNodes }) {
  const running = new Map()

  async function runInspection(session, trigger, controller) {
    const owner = session.user
    const { signal } = controller
    const message = {
      messageId: randomUUID(), conversationId: trigger.conversationId, sender,
      recipient: null, text: '', sentAt: new Date().toISOString(),
    }
    const steps = checks.map(({ label }) => ({ label, status: 'pending' }))
    const publish = (type, status) => {
      if (!signal.aborted && session.isOpen()) session.send({ type, message: { ...message, inspection: { status, steps: structuredClone(steps) } } })
    }
    try {
      publish('message', 'running')
      await Promise.all(checks.map(async ({ tools, summarize }, index) => {
        const step = steps[index]
        const started = performance.now()
        const onRoute = (node) => {
          Object.assign(step, { node, status: 'running' })
          publish('message:update', 'running')
        }
        for (const tool of tools) {
          step.tool = tool
          try {
            const { result, cached } = await agentNodes.callReadOnly(owner.id, tool, {}, { signal, onRoute })
            const summary = result?.needs_confirmation ? null : summarize(result)
            Object.assign(step, summary === null
              ? { status: 'failed', summary: '节点未返回可识别的巡检结果。' }
              : { status: 'completed', summary, cached })
            break
          } catch (error) {
            if (signal.aborted) return
            if (error.code === 'NODE_NOT_FOUND') continue
            Object.assign(step, { status: 'failed', summary: errors[error.code] ?? '节点未能完成巡检。' })
            break
          }
        }
        if (step.status === 'pending') {
          delete step.tool
          Object.assign(step, { status: 'unavailable', summary: '名下暂无可用节点。' })
        }
        step.durationMs = Math.round(performance.now() - started)
        publish('message:update', 'running')
      }))
      const successes = steps.filter((step) => step.status === 'completed').length
      publish('message:update', successes === steps.length ? 'completed' : successes ? 'partial' : 'failed')
    } finally {
      if (running.get(owner.id) === controller) running.delete(owner.id)
    }
  }

  return {
    name: 'inspection',
    onChatCommand(session, message) {
      if (!/^\/(?:巡检|inspect)$/i.test(message.text)) return false
      const ownerId = session.user.id
      if (running.has(ownerId)) {
        session.send({ type: 'message', message: {
          messageId: randomUUID(), conversationId: message.conversationId,
          sender, recipient: null, transient: true, text: '已有一次巡检正在运行。', sentAt: new Date().toISOString(),
        } })
      } else {
        const controller = new AbortController()
        running.set(ownerId, controller)
        void runInspection(session, message, controller).catch(() => controller.abort())
      }
      return true
    },
    onDisconnect(session) {
      if (!session.user) return
      const controller = running.get(session.user.id)
      running.delete(session.user.id)
      controller?.abort()
    },
  }
}
