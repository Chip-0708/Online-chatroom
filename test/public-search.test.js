import assert from 'node:assert/strict'
import { test } from 'node:test'
import { searchPublicSource } from '../server/public-search.js'

test('GitHub 明确仓库查询读取仓库元数据，内容词不进入仓库搜索', async () => {
  const requests = []
  const evidence = await searchPublicSource('github', 'repo:can1357/oh-my-pi README agent loop', {
    async fetcher(url) {
      requests.push(url)
      return Response.json({ full_name: 'can1357/oh-my-pi', description: 'Coding agent', html_url: 'https://github.com/can1357/oh-my-pi' })
    },
  })
  assert.deepEqual(requests, ['https://api.github.com/repos/can1357/oh-my-pi'])
  assert.equal(evidence[0].url, 'https://github.com/can1357/oh-my-pi')
  assert.equal(evidence[0].source, 'github')
})

test('GitHub 仓库不存在时返回空结果，其他状态保留错误', async () => {
  assert.deepEqual(await searchPublicSource('github', 'repo:demo/missing', {
    fetcher: async () => new Response(null, { status: 404 }),
  }), [])
  await assert.rejects(searchPublicSource('github', 'repo:demo/repo', {
    fetcher: async () => new Response(null, { status: 403 }),
  }), /GitHub HTTP 403/)
})
