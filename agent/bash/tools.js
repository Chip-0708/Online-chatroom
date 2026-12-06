import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createConfirmationStore } from '../ops/tools.js'

const runFile = promisify(execFile)
const TASK = 'bash_run_task'
const MAX_INPUT = 8192
const MAX_OUTPUT = 6000

async function executeBash({ sandbox, script, input }) {
  const attempt = runFile(sandbox, [
    '--unshare-all', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr/bin', '/usr/bin',
    '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind', '/usr/lib64', '/usr/lib64',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/work', '--chdir', '/work',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'HOME', '/work',
    '--', '/bin/bash', '--noprofile', '--norc', '-c', script,
  ], { timeout: 6000, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT, env: {} })
  attempt.child.stdin.on('error', () => {})
  attempt.child.stdin.end(input)
  try {
    const { stdout, stderr } = await attempt
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Bash 任务输出超过长度上限。')
    if (error.killed) throw new Error('Bash 任务运行超时。')
    if (Number.isInteger(error.code)) return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr }
    throw new Error('Bash 沙箱无法启动。')
  }
}

export async function createBashTools({ directory, sandbox = '/usr/bin/bwrap', now, execute = executeBash }) {
  const configuration = JSON.parse(await readFile(join(directory, 'tasks.json'), 'utf8'))
  const files = await readdir(directory, { withFileTypes: true })
  const tasks = new Map()
  for (const [name, description] of Object.entries(configuration)) {
    if (!/^[a-z][a-z_0-9]{0,47}$/.test(name) || typeof description !== 'string' || !description.trim()) throw new Error('Bash 任务配置无效。')
    const filename = `${name}.sh`
    if (!files.some((file) => file.name === filename && file.isFile())) throw new Error(`找不到 Bash 任务文件 ${filename}。`)
    const script = await readFile(join(directory, filename), 'utf8')
    if (!script.trim() || Buffer.byteLength(script) > 16 * 1024 || script.includes('\0')) throw new Error(`Bash 任务文件 ${filename} 格式无效。`)
    const digest = createHash('sha256').update(script).digest('hex')
    tasks.set(name, { name, description: description.trim().slice(0, 140), script, digest })
  }
  if (!tasks.size || tasks.size > 20) throw new Error('Bash 节点须配置 1–20 个任务。')
  const confirmations = createConfirmationStore({ now })
  let running = false
  return [
    {
      name: 'bash_list_tasks',
      description: '列出此节点预配置的 Bash 任务和用途。',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: {} },
      async run() {
        return { tasks: [...tasks.values()].map(({ name, description }) => ({ name, description })) }
      },
    },
    {
      name: TASK,
      description: '请求执行节点预配置的 Bash 任务。先用 bash_list_tasks 获取任务名，只能传标准输入，执行须由节点所有者确认。',
      annotations: { readOnlyHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', enum: [...tasks.keys()] },
          input: { type: 'string', description: '脚本的标准输入，上限 8 KiB。' },
          token: { type: 'string' },
        },
        required: ['task'],
      },
      async run({ task, input = '', token } = {}) {
        const selected = tasks.get(task)
        if (!selected) throw new Error('未配置该 Bash 任务。')
        if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_INPUT || input.includes('\0')) throw new Error('标准输入须为不超过 8 KiB 的文本。')
        const args = { task, input, digest: selected.digest }
        if (!token) {
          const preview = JSON.stringify(input.slice(0, 300))
          return confirmations.issue(TASK, args, `${task} · ${selected.description}\n标准输入 ${Buffer.byteLength(input)} 字节：${preview}${input.length > 300 ? '…' : ''}\n脚本摘要 ${selected.digest.slice(0, 12)}`)
        }
        if (running) throw new Error('该节点已有一个 Bash 任务在执行。')
        confirmations.verifyAndConsume(token, TASK, args)
        running = true
        try {
          return { task, ...await execute({ sandbox, script: selected.script, input }) }
        } finally {
          running = false
        }
      },
    },
  ]
}
