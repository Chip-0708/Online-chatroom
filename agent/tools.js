// Agent 节点的默认工具：只读，目录访问限制在共享根目录内。
// 工具描述与 MCP 一致：{ name, description, inputSchema, run(args) }。

import { execFile } from 'node:child_process'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { arch, cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime } from 'node:os'
import { relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const GB = 1024 ** 3
const round = (value, digits = 1) => Number(value.toFixed(digits))

async function gpus() {
  try {
    const { stdout } = await run('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000 })
    return stdout.trim().split('\n').filter(Boolean).map((line) => {
      const [name, utilization, used, total, temperature] = line.split(',').map((item) => item.trim())
      return { name, utilizationPercent: Number(utilization), memoryUsedMB: Number(used), memoryTotalMB: Number(total), temperatureC: Number(temperature) }
    })
  } catch {
    return []
  }
}

/** 把用户给出的相对路径解析到共享根目录内；越界（含符号链接）时报错。 */
async function inside(root, path = '.') {
  const target = await realpath(resolve(root, String(path)))
  if (target !== root && !target.startsWith(root + sep)) throw new Error('路径超出共享目录。')
  return target
}

export async function defaultTools(shareRoot) {
  const root = await realpath(shareRoot)
  return [
    {
      name: 'system_status',
      description: '读取本机的主机名、操作系统、运行时长、CPU 负载、内存和 GPU 状态。',
      inputSchema: { type: 'object', properties: {} },
      async run() {
        const processors = cpus()
        return {
          hostname: hostname(),
          os: `${platform()} ${release()} ${arch()}`,
          uptimeHours: round(uptime() / 3600),
          cpu: { model: processors[0]?.model ?? 'unknown', cores: processors.length, loadAverage: loadavg().map((value) => round(value, 2)) },
          memory: { totalGB: round(totalmem() / GB), freeGB: round(freemem() / GB) },
          gpus: await gpus(),
        }
      },
    },
    {
      name: 'list_directory',
      description: '列出共享目录内某个目录的文件和子目录（只读）。path 为相对共享根目录的路径。',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: '相对路径，默认为共享根目录' } } },
      async run({ path = '.' }) {
        const directory = await inside(root, path)
        const entries = await readdir(directory, { withFileTypes: true })
        const items = await Promise.all(entries.slice(0, 200).map(async (entry) => {
          const info = await stat(resolve(directory, entry.name)).catch(() => null)
          return { name: entry.name, type: entry.isDirectory() ? 'directory' : 'file', size: info?.size ?? null, modified: info?.mtime.toISOString() ?? null }
        }))
        return { path: relative(root, directory) || '.', entries: items, truncated: entries.length > 200 }
      },
    },
    {
      name: 'read_text_file',
      description: '读取共享目录内一个文本文件的开头部分（只读，最多 8 KB）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对共享根目录的文件路径' } },
        required: ['path'],
      },
      async run({ path }) {
        const file = await inside(root, path)
        const handle = await open(file, 'r')
        try {
          const buffer = Buffer.alloc(8192)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          const bytes = buffer.subarray(0, bytesRead)
          if (bytes.includes(0)) throw new Error('不是文本文件。')
          const { size } = await handle.stat()
          return { path: relative(root, file), size, content: bytes.toString('utf8'), truncated: size > bytesRead }
        } finally {
          await handle.close()
        }
      },
    },
  ]
}
