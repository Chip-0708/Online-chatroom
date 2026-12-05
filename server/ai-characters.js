import { MUTSUMI } from '../shared/ai.js'
import { getPersona, personaUser } from './agents/personas.js'
import { createAgentRuntime, makeDemoPlanner } from './agents/runtime.js'

const mutsumiPersona = getPersona(MUTSUMI.id)

export const CHARACTER_USER = personaUser(mutsumiPersona)
export const demoPlanner = makeDemoPlanner(mutsumiPersona)

// 每个 models 实例对应其统一运行时，供 ai-assistants 适配层在 chat.js 未改动前共享同一运行时与授权状态。
const runtimeByModels = new WeakMap()

export function getAgentRuntime(models) {
  return runtimeByModels.get(models) ?? null
}

export function createCharacters(models, options) {
  const runtime = createAgentRuntime(models, options)
  if (models && typeof models === 'object') {
    runtimeByModels.set(models, runtime)
  }
  return runtime
}
