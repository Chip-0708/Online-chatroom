import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBashTools } from '../agent/bash/tools.js'

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'lain-approved-scripts-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'tasks.json'), JSON.stringify({ count_lines: '统计文本行数' }))
  await writeFile(join(directory, 'count_lines.sh'), 'wc -l\n')
  const invocations = []
  const tools = await createBashTools({ directory, sandbox: '/fixture/bwrap', now: () => 2000, ...options, async execute(task) {
    invocations.push(task)
    return { stdout: '2\n', stderr: '' }
  } })
  return { list: tools[0], run: tools[1], invocations }
}

test('Bash 任务声明来自节点配置，确认绑定脚本和逐字输入', async (t) => {
  const { list, run, invocations } = await fixture(t)
  assert.deepEqual((await list.run()).tasks, [{ name: 'count_lines', description: '统计文本行数' }])
  await assert.rejects(run.run({ task: '/bin/bash', input: 'a' }), /未配置/)
  const input = '一\n二\n'
  const approval = await run.run({ task: 'count_lines', input })
  assert.equal(approval.needs_confirmation, true)
  assert.equal(approval.expires_in_seconds, 120)
  assert.equal(invocations.length, 0)
  await assert.rejects(run.run({ task: 'count_lines', input: `${input} `, token: approval.token }), /参数不匹配/)
  const result = await run.run({ task: 'count_lines', input, token: approval.token })
  assert.equal(result.stdout, '2\n')
  assert.equal(invocations.length, 1)
  assert.equal(invocations[0].input, input)
  assert.equal(invocations[0].script, 'wc -l\n')
  assert.equal(result.task, 'count_lines')
  await assert.rejects(run.run({ task: 'count_lines', input, token: approval.token }), /已使用/)
})

test('过期和过长请求不会执行脚本', async (t) => {
  let now = 2000
  const { run, invocations } = await fixture(t, { now: () => now })
  await assert.rejects(run.run({ task: 'count_lines', input: '字'.repeat(3000) }), /8 KiB/)
  const approval = await run.run({ task: 'count_lines' })
  now += 120001
  await assert.rejects(run.run({ task: 'count_lines', token: approval.token }), /已过期/)
  assert.equal(invocations.length, 0)
})
