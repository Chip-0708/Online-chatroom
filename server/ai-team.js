import { randomUUID } from 'node:crypto'
import { AI_CONTEXT_TURNS, AI_REPLY_LIMITS, MAX_EXPERTS, MIN_EXPERTS, PROFILE_FIELDS } from '../shared/ai.js'
import { ChatError } from './chat-error.js'

function profileFrom(value, models) {
  const provider = models.catalog.find((item) => item.id === value?.provider)
  if (!provider?.available) throw new ChatError('MODEL_UNAVAILABLE', '请选择已配置的模型或本地演示。')
  const profile = { provider: provider.id }
  for (const { key, label, limit, required } of PROFILE_FIELDS) {
    const text = typeof value[key] === 'string' ? value[key].trim() : ''
    if ((required && !text) || text.length > limit) {
      throw new ChatError('INVALID_PROFILE', `${label}${required ? '不能为空，且' : ''}最多 ${limit} 个字符。`)
    }
    profile[key] = text
  }
  return profile
}

function shortMessage(value, limit, multiline = false) {
  const lines = value.trim().split(/\r?\n/u)
    .map((line) => line.trim().replace(/^(?:#{1,6}|[-*])\s+/u, '').replace(/\*\*/gu, ''))
    .filter(Boolean)
  const replyLines = multiline && lines.length > 4 ? [...lines.slice(0, 3), lines.slice(3).join(' ')] : lines
  const text = replyLines.join(multiline ? '\n' : ' ').replace(/[^\S\n]+/gu, ' ')
  if (!text) throw new ChatError('MODEL_ERROR', '模型未给出可显示的短回复。')
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  const head = chars.slice(0, limit - 1)
  const boundary = head.findLastIndex((char) => /[。！？!?；;]/u.test(char))
  if (boundary >= Math.floor(limit * 0.7)) return head.slice(0, boundary + 1).join('')
  return head.join('').trimEnd() + '…'
}

function tasksFrom(text, defaults) {
  try {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    const { tasks } = JSON.parse(text.slice(start, end + 1))
    if (!Array.isArray(tasks)) return defaults
    return defaults.map((fallback, index) => {
      const task = tasks[index]
      return typeof task === 'string' && task.trim() ? task : fallback
    })
  } catch {
    return defaults
  }
}

function prompt(profile, task) {
  return [
    `你是聊天室里的 ${profile.name}，角色：${profile.role}。`,
    `性格和语气：${profile.personality || '清楚、直接'}。背景：${profile.bio || '无'}。`,
    task,
    '按正常聊天的语气，用用户所用语言直接说重点。优先回答当前提问。用户在话题中明确的名称、数值和约束要沿用原文，优先于同伴发言或之前的总结。不要输出内部推理。',
  ].join('\n')
}

function branch(runId, index, profile, planId, expertIds) {
  const firstId = expertIds[index]
  const reviewId = `${runId}:review:${index}`
  return {
    memberId: index,
    profile,
    first: { id: firstId, stage: 'expert', parentId: planId, dependsOn: [planId], profile, status: 'pending' },
    review: { id: reviewId, stage: 'review', parentId: firstId, dependsOn: expertIds, profile, status: 'pending' },
  }
}

export function createTeamChat(models) {
  const sessions = new WeakMap()

  async function run(session, state, round, team) {
    const { host, experts } = team
    const { runId, question, controller, context } = round
    const signal = controller.signal
    function emit(event) {
      if (signal.aborted || !session.isOpen() || state.active !== round) return
      session.send({ type: 'ai:round', runId, ...event })
    }

    const planId = `${runId}:plan`
    const expertIds = experts.map((_, index) => `${runId}:expert:${index}`)
    const branches = experts.map((profile, index) => branch(runId, index, profile, planId, expertIds))
    const summaryId = `${runId}:summary`
    emit({ status: 'running', question, previousRunId: round.previousRunId, contextCount: context.length, nodes: [
      { id: planId, stage: 'plan', parentId: runId, dependsOn: [], profile: host, status: 'running' },
      ...branches.map(({ first }) => first),
      ...branches.map(({ review }) => review),
      { id: summaryId, stage: 'summary', parentId: runId, dependsOn: branches.map(({ review }) => review.id), profile: host, status: 'pending' },
    ] })

    const roster = experts.map(({ name, role, bio }) => ({ name, role, bio }))
    const defaults = experts.map(({ role }) => shortMessage(`给出${role}方面的建议`, AI_REPLY_LIMITS.assignment))
    let tasks = defaults
    try {
      const plan = await models.complete(host.provider, {
        system: prompt(host, `按成员顺序分配互补且可独立开展的任务。每项最多 ${AI_REPLY_LIMITS.assignment} 个字符，不加姓名。只返回 JSON，如 {"tasks":["梳理接口","检查风险"]}。`),
        input: { question, context, experts: roster },
        signal,
        maxTokens: 320,
        fallback: JSON.stringify({ tasks: defaults }),
      })
      tasks = tasksFrom(plan, defaults).map((task, index) => {
        try { return shortMessage(task, AI_REPLY_LIMITS.assignment) } catch { return defaults[index] }
      })
      emit({ nodeId: planId, status: 'done', text: tasks.map((task, index) => `${experts[index].name} · ${task}`).join('\n') })
    } catch {
      if (signal.aborted) return
      emit({ nodeId: planId, status: 'error', text: '分工请求失败，成员将按自身角色作答。' })
    }

    async function speak(member, node, { instruction, input, limit, maxTokens, fallback }) {
      const { memberId, profile } = member
      const speaker = { memberId, name: profile.name, role: profile.role }
      emit({ nodeId: node.id, status: 'running', assignment: input.assignment })
      try {
        const text = shortMessage(await models.complete(profile.provider, {
          system: prompt(profile, instruction),
          input: { question, context, ...input },
          signal,
          maxTokens,
          fallback,
        }), limit)
        emit({ nodeId: node.id, status: 'done', text })
        return { ...speaker, text }
      } catch (error) {
        emit({ nodeId: node.id, status: 'error', text: error.message })
        return { ...speaker, unavailable: true }
      }
    }

    if (signal.aborted) return
    const opinions = await Promise.all(branches.map((member, index) => speak(member, member.first, {
      instruction: `结合话题上下文独立作答，只说你的一个关键建议和理由。1–2 句，最多 ${AI_REPLY_LIMITS.opinion} 个字符。`,
      input: { assignment: tasks[index] },
      limit: AI_REPLY_LIMITS.opinion,
      maxTokens: 170,
      fallback: `我会先把「${tasks[index]}」变成可验证的下一步。`,
    })))

    if (signal.aborted) return
    const available = opinions.filter((opinion) => !opinion.unavailable)
    const reviews = (await Promise.all(branches.map((member) => {
      const ownOpinion = opinions[member.memberId]
      const peerOpinions = available.filter(({ memberId }) => memberId !== member.memberId)
      if (ownOpinion.unavailable || !peerOpinions.length) {
        emit({ nodeId: member.review.id, status: 'skipped' })
        return null
      }
      return speak(member, member.review, {
        instruction: `读过自己的首轮建议和同伴的发言后，只说一处值得采纳、修正或补充的地方。可以点名同伴。一句话，最多 ${AI_REPLY_LIMITS.review} 个字符。`,
        input: { ownOpinion, peerOpinions },
        limit: AI_REPLY_LIMITS.review,
        maxTokens: 125,
        fallback: `结合${peerOpinions[0].name}的建议，我会先对齐两项任务的验收条件。`,
      })
    }))).filter(Boolean)

    if (signal.aborted) return
    emit({ nodeId: summaryId, status: 'running' })
    try {
      if (!available.length) throw new ChatError('AI_NO_OPINIONS', '本轮成员均未返回结果，请检查模型配置后重试。')
      const text = shortMessage(await models.complete(host.provider, {
        system: prompt(host, `先答用户当前的问题。追问已提过的名称、数值或决定时，直接复述用户原话。其他情况再综合首轮和评审给出可执行结论，简洁说明取舍。按聊天口吻写 1–4 句，最多 ${AI_REPLY_LIMITS.summary} 个字符。`),
        input: { question, context, opinions, reviews },
        signal,
        maxTokens: 310,
        fallback: '先确认方案和接口，再安排实现与验收。优先处理影响多位成员的依赖。',
      }), AI_REPLY_LIMITS.summary, true)
      signal.throwIfAborted()
      state.latestId = runId
      state.history = [...context, {
        question,
        opinions: available.map(({ name, role, text: content }) => ({ name, role, text: content })),
        reviews: reviews.filter(({ unavailable }) => !unavailable).map(({ name, text: content }) => ({ name, text: content })),
        answer: text,
      }].slice(-AI_CONTEXT_TURNS)
      emit({ nodeId: summaryId, status: 'done', text })
      emit({ status: 'done' })
    } catch (error) {
      emit({ nodeId: summaryId, status: 'error', text: error.message })
      emit({ status: 'error' })
    }
  }

  return {
    start(session, payload) {
      const question = typeof payload?.question === 'string' ? payload.question.trim() : ''
      if (!question || question.length > 2000) throw new ChatError('INVALID_MESSAGE', '问题须为 1–2000 个字符。')
      const state = sessions.get(session) ?? { active: null, latestId: null, history: [] }
      if (state.active) throw new ChatError('AI_BUSY', '本轮协作仍在进行。')
      if (!Array.isArray(payload.experts) || payload.experts.length < MIN_EXPERTS || payload.experts.length > MAX_EXPERTS) {
        throw new ChatError('INVALID_PROFILE', `请设置 ${MIN_EXPERTS}–${MAX_EXPERTS} 位专家。`)
      }
      const team = {
        host: profileFrom(payload.host, models),
        experts: payload.experts.map((value) => profileFrom(value, models)),
      }
      const names = new Set([team.host, ...team.experts].map((value) => value.name.toLowerCase()))
      if (names.size !== team.experts.length + 1) throw new ChatError('INVALID_PROFILE', '主持人与专家的昵称不能重复。')
      const previousRunId = payload.previousRunId ?? null
      if (previousRunId !== null && previousRunId !== state.latestId) {
        throw new ChatError('INVALID_ROUND', '请选择当前会话中最近一轮成功的回答继续追问。')
      }
      const round = {
        runId: randomUUID(),
        question,
        previousRunId,
        context: previousRunId === null ? [] : state.history,
        controller: new AbortController(),
      }
      sessions.set(session, state)
      state.active = round
      void run(session, state, round, team).catch((error) => {
        if (!round.controller.signal.aborted && session.isOpen()) {
          session.send({ type: 'ai:round', runId: round.runId, status: 'error', text: '协作暂时无法完成，请重试。' })
          console.error('AI 协作失败', error.name)
        }
      }).finally(() => {
        if (state.active === round) state.active = null
      })
      return { runId: round.runId }
    },

    stop(session, runId) {
      const state = sessions.get(session)
      if (!state?.active || state.active.runId !== runId) return null
      state.active.controller.abort()
      state.active = null
      session.send({ type: 'ai:round', runId, status: 'cancelled' })
      return null
    },

    disconnect(session) {
      sessions.get(session)?.active?.controller.abort()
      sessions.delete(session)
    },
  }
}
