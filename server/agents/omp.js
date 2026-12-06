import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'

const MAX_TOOL_CALLS = 12
const MODEL_KEY = 'LAIN_OMP_MODEL_KEY'

export async function runOmp({ binary, provider, system, input, tools, signal, invoke }) {
  signal.throwIfAborted()
  const directory = await mkdtemp(join(tmpdir(), 'lain-omp-'))
  let child
  let closed
  let killTimer
  let launchFailed = false
  const terminate = () => {
    if (!child || child.exitCode !== null || child.signalCode || killTimer) return
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), 1000)
    killTimer.unref()
  }
  try {
    const systemPath = join(directory, 'system.txt')
    const config = {
      providers: {
        lain: {
          api: 'openai-completions',
          apiKey: MODEL_KEY,
          baseUrl: provider.url.replace(/\/chat\/completions$/, ''),
          models: [{ id: provider.model, name: provider.model, contextWindow: 32768, maxTokens: 1024 }],
        },
      },
    }
    await Promise.all([
      writeFile(systemPath, system),
      writeFile(join(directory, 'models.yml'), JSON.stringify(config)),
    ])
    signal.throwIfAborted()
    const nativeDirectory = process.env.PI_NATIVES_DIR?.trim() || join(directory, 'natives')
    child = spawn(binary, [
      '--mode', 'rpc', '--model', `lain/${provider.model}`, '--cwd', directory,
      '--system-prompt', systemPath,
      '--no-session', '--no-tools', '--no-extensions', '--no-skills',
      '--no-rules', '--no-context-files', '--no-lsp', '--no-ui',
    ], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        PI_CODING_AGENT_DIR: directory,
        PI_CONFIG_DIR: relative(homedir(), directory),
        PI_NATIVES_DIR: nativeDirectory,
        [MODEL_KEY]: provider.apiKey,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    closed = new Promise((resolve) => child.once('close', resolve))
    child.on('error', () => { launchFailed = true })
    child.stdin.on('error', () => {})
    signal.addEventListener('abort', terminate, { once: true })

    const send = (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`)
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const hostTools = tools.map(({ function: { name, description, parameters } }) => ({
      name, label: name, description, parameters, loadMode: 'essential',
    }))
    send({ id: 'tools', type: 'set_host_tools', tools: hostTools })
    let answer = ''
    let toolCalls = 0
    for await (const line of output) {
      signal.throwIfAborted()
      let frame
      try { frame = JSON.parse(line) } catch { continue }
      if (frame.type === 'response' && frame.id === 'tools') {
        if (!frame.success) throw new Error('Oh My Pi 无法注册聊天室工具。')
        send({ id: 'turn', type: 'prompt', message: `聊天请求\n${input}` })
      } else if (frame.type === 'response' && frame.id === 'turn' && !frame.success) {
        throw new Error('Oh My Pi 无法启动模型请求。')
      } else if (frame.type === 'host_tool_call') {
        if (++toolCalls > MAX_TOOL_CALLS) throw new Error('Oh My Pi 已达到单轮工具调用上限。')
        const { value, isError, terminal } = await invoke({ id: frame.toolCallId, name: frame.toolName, args: frame.arguments })
        signal.throwIfAborted()
        send({
          id: frame.id,
          type: 'host_tool_result',
          result: { content: [{ type: 'text', text: JSON.stringify(value) }] },
          ...(isError && { isError }),
        })
        if (terminal) return answer
      } else if (frame.type === 'message_end' && frame.message?.role === 'assistant') {
        answer = frame.message.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
      } else if (frame.type === 'prompt_result' && frame.id === 'turn') {
        if (frame.status !== 'completed') throw new Error('Oh My Pi 未完成模型请求。')
        if (!answer.trim()) throw new Error('Oh My Pi 未返回可显示的答复。')
        return answer
      }
    }
    signal.throwIfAborted()
    if (launchFailed) throw new Error('无法启动 Oh My Pi。请检查服务端运行时配置。')
    throw new Error('Oh My Pi 进程在答复完成前退出。')
  } finally {
    signal.removeEventListener('abort', terminate)
    terminate()
    await closed
    clearTimeout(killTimer)
    await rm(directory, { recursive: true, force: true })
  }
}
