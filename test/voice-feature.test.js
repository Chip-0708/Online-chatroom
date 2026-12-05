import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openAccounts } from '../server/accounts.js'
import { createChat } from '../server/chat.js'
import { createModels } from '../server/ai-models.js'
import { createEnvTranscriber, createVoiceFeature, MAX_CHUNK_BYTES } from '../server/features/voice.js'
import { login, password, startOverlay } from './overlay-fixture.js'

function createSession() {
  const events = []
  return { user: null, events, isOpen: () => true, send: (event) => events.push(event) }
}

async function setupChatWithAlice(t, voiceOptions) {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const chat = createChat(accounts, createModels({ env: {} }), {
    features: [createVoiceFeature(voiceOptions)],
  })
  const alice = createSession()
  await chat.handle(alice, { type: 'register', payload: { name: 'Alice', password } })
  await chat.handle(alice, { type: 'login', payload: { name: 'Alice', password } })
  return { chat, alice }
}

test('语音识别：未登录连接调用 voice:* 全部被拒绝', async (t) => {
  const accounts = openAccounts(':memory:')
  t.after(() => accounts.close())
  const chat = createChat(accounts, createModels({ env: {} }), {
    features: [createVoiceFeature({ env: {} })],
  })
  const guest = createSession()

  await assert.rejects(chat.handle(guest, { type: 'voice:status', payload: {} }), { code: 'LOGIN_REQUIRED' })
  await assert.rejects(
    chat.handle(guest, { type: 'voice:chunk', payload: { id: 's1', seq: 0, data: Buffer.from('abc').toString('base64') } }),
    { code: 'LOGIN_REQUIRED' },
  )
  await assert.rejects(chat.handle(guest, { type: 'voice:end', payload: { id: 's1' } }), { code: 'LOGIN_REQUIRED' })
  await assert.rejects(chat.handle(guest, { type: 'voice:cancel', payload: { id: 's1' } }), { code: 'LOGIN_REQUIRED' })
})

test('语音识别：多块顺序分块上传重组并调用 mock ASR 返回识别文本', async (t) => {
  const received = []
  const { chat, alice } = await setupChatWithAlice(t, {
    providerName: 'mock-asr',
    async transcriber(input) {
      received.push(input)
      return { text: `识别成功:${input.audio.toString('utf8')}` }
    },
  })

  const status = await chat.handle(alice, { type: 'voice:status', payload: {} })
  assert.equal(status.configured, true)
  assert.equal(status.provider, 'mock-asr')
  assert.equal(status.maxChunkBytes, MAX_CHUNK_BYTES)

  const parts = [
    Buffer.from('第一段音频-'),
    Buffer.from('第二段音频-'),
    Buffer.from('第三段结束'),
  ]
  const expected = Buffer.concat(parts)

  for (let seq = 0; seq < parts.length; seq += 1) {
    const ack = await chat.handle(alice, {
      type: 'voice:chunk',
      payload: {
        id: 'stream_multi_1',
        seq,
        data: parts[seq].toString('base64'),
        mimeType: 'audio/webm;codecs=opus',
      },
    })
    assert.equal(ack.id, 'stream_multi_1')
    assert.equal(ack.seq, seq)
    assert.equal(ack.chunks, seq + 1)
  }

  const result = await chat.handle(alice, {
    type: 'voice:end',
    payload: { id: 'stream_multi_1', lang: 'zh-CN' },
  })
  assert.deepEqual(result, {
    id: 'stream_multi_1',
    text: '识别成功:第一段音频-第二段音频-第三段结束',
  })
  assert.equal(received.length, 1)
  assert.deepEqual(received[0].audio, expected)
  assert.equal(received[0].mimeType, 'audio/webm;codecs=opus')
  assert.equal(received[0].user.name, 'Alice')

  // 结束后缓冲已清理，重复 end 应报错。
  await assert.rejects(
    chat.handle(alice, { type: 'voice:end', payload: { id: 'stream_multi_1' } }),
    { code: 'VOICE_STREAM_NOT_FOUND' },
  )
})

test('语音识别：单块超 32 KiB 拒绝，正好 32 KiB 允许', async (t) => {
  let capturedLength = 0
  const { chat, alice } = await setupChatWithAlice(t, {
    async transcriber({ audio }) {
      capturedLength = audio.length
      return { text: 'ok' }
    },
  })

  const oversized = Buffer.alloc(MAX_CHUNK_BYTES + 1, 0x41)
  await assert.rejects(
    chat.handle(alice, {
      type: 'voice:chunk',
      payload: { id: 'too_big_chunk', seq: 0, data: oversized.toString('base64') },
    }),
    { code: 'VOICE_CHUNK_TOO_LARGE' },
  )

  const exact = Buffer.alloc(MAX_CHUNK_BYTES, 0x42)
  const ack = await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'exact_chunk', seq: 0, data: exact.toString('base64') },
  })
  assert.equal(ack.receivedBytes, MAX_CHUNK_BYTES)
  const res = await chat.handle(alice, { type: 'voice:end', payload: { id: 'exact_chunk' } })
  assert.equal(res.text, 'ok')
  assert.equal(capturedLength, MAX_CHUNK_BYTES)
})

test('语音识别：总大小超限、块数超限与乱序分块均被拒绝并清理缓冲', async (t) => {
  const { chat, alice } = await setupChatWithAlice(t, {
    maxChunkBytes: 1024,
    maxTotalBytes: 2000,
    maxChunks: 3,
    async transcriber() {
      return { text: 'ok' }
    },
  })

  // 乱序：首块 seq 不为 0
  await assert.rejects(
    chat.handle(alice, {
      type: 'voice:chunk',
      payload: { id: 'ooo_first', seq: 1, data: Buffer.from('a').toString('base64') },
    }),
    { code: 'VOICE_OUT_OF_ORDER' },
  )

  // 乱序：中间跳号，且应清理已有缓冲
  await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'ooo_mid', seq: 0, data: Buffer.from('a').toString('base64') },
  })
  await assert.rejects(
    chat.handle(alice, {
      type: 'voice:chunk',
      payload: { id: 'ooo_mid', seq: 2, data: Buffer.from('b').toString('base64') },
    }),
    { code: 'VOICE_OUT_OF_ORDER' },
  )
  await assert.rejects(
    chat.handle(alice, { type: 'voice:end', payload: { id: 'ooo_mid' } }),
    { code: 'VOICE_STREAM_NOT_FOUND' },
  )

  // 总大小超限（1000 + 1000 + 100 > 2000）
  await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'total_limit', seq: 0, data: Buffer.alloc(1000, 1).toString('base64') },
  })
  await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'total_limit', seq: 1, data: Buffer.alloc(1000, 2).toString('base64') },
  })
  await assert.rejects(
    chat.handle(alice, {
      type: 'voice:chunk',
      payload: { id: 'total_limit', seq: 2, data: Buffer.alloc(100, 3).toString('base64') },
    }),
    { code: 'VOICE_TOO_LARGE' },
  )
  await assert.rejects(
    chat.handle(alice, { type: 'voice:end', payload: { id: 'total_limit' } }),
    { code: 'VOICE_STREAM_NOT_FOUND' },
  )

  // 块数超限（maxChunks = 3，允许 seq 0,1,2，拒绝 seq 3）
  for (let seq = 0; seq < 3; seq += 1) {
    await chat.handle(alice, {
      type: 'voice:chunk',
      payload: { id: 'chunk_count', seq, data: Buffer.from('x').toString('base64') },
    })
  }
  await assert.rejects(
    chat.handle(alice, {
      type: 'voice:chunk',
      payload: { id: 'chunk_count', seq: 3, data: Buffer.from('x').toString('base64') },
    }),
    { code: 'VOICE_TOO_MANY_CHUNKS' },
  )
})

test('语音识别：未配置 ASR 时 status 返回 configured=false 且 voice:end 返回 not_configured', async (t) => {
  const { chat, alice } = await setupChatWithAlice(t, { env: {} })

  const status = await chat.handle(alice, { type: 'voice:status', payload: {} })
  assert.equal(status.configured, false)
  assert.equal(status.provider, null)

  await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'no_asr', seq: 0, data: Buffer.from('hello').toString('base64') },
  })
  await assert.rejects(
    chat.handle(alice, { type: 'voice:end', payload: { id: 'no_asr' } }),
    { code: 'not_configured' },
  )
})

test('语音识别：超时自动清理缓冲，断线时清理连接名下的缓冲', async (t) => {
  const { chat, alice } = await setupChatWithAlice(t, {
    ttlMs: 40,
    async transcriber() {
      return { text: 'ok' }
    },
  })

  await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'expire_me', seq: 0, data: Buffer.from('hello').toString('base64') },
  })
  await new Promise((resolve) => setTimeout(resolve, 80))
  await assert.rejects(
    chat.handle(alice, { type: 'voice:end', payload: { id: 'expire_me' } }),
    { code: 'VOICE_STREAM_NOT_FOUND' },
  )

  await chat.handle(alice, {
    type: 'voice:chunk',
    payload: { id: 'disconnect_me', seq: 0, data: Buffer.from('hello').toString('base64') },
  })
  chat.disconnect(alice)
  // 断线后重新用同一 session 对象检查（若被清空，cancel 返回 false）
  alice.user = { id: 'u1', name: 'Alice' }
  const cancelRes = await chat.handle(alice, { type: 'voice:cancel', payload: { id: 'disconnect_me' } })
  assert.equal(cancelRes.cancelled, false)
})

test('语音识别：createEnvTranscriber 支持百炼与火山环境变量适配', async () => {
  assert.equal(createEnvTranscriber({}), null)

  let calledUrl = ''
  let calledHeaders = null
  const dashscope = createEnvTranscriber(
    { DASHSCOPE_API_KEY: 'test-key-ds' },
    {
      async fetchImpl(url, init) {
        calledUrl = url
        calledHeaders = init.headers
        return { ok: true, async json() { return { text: '百炼识别结果' } } }
      },
    },
  )
  assert.equal(dashscope.provider, 'dashscope')
  const dsRes = await dashscope.transcribe({ audio: Buffer.from('abc'), mimeType: 'audio/webm', lang: 'zh-CN' })
  assert.equal(dsRes.text, '百炼识别结果')
  assert.match(calledUrl, /dashscope\.aliyuncs\.com/)
  assert.equal(calledHeaders.Authorization, 'Bearer test-key-ds')

  const volc = createEnvTranscriber(
    { VOLC_ASR_APP_ID: 'app-1', VOLC_ASR_ACCESS_TOKEN: 'tok-1' },
    {
      async fetchImpl(url, init) {
        calledUrl = url
        calledHeaders = init.headers
        return { ok: true, async json() { return { result: { text: '火山识别结果' } } } }
      },
    },
  )
  assert.equal(volc.provider, 'volcengine')
  const volcRes = await volc.transcribe({ id: 'req-1', audio: Buffer.from('abc'), mimeType: 'audio/ogg' })
  assert.equal(volcRes.text, '火山识别结果')
  assert.match(calledUrl, /openspeech\.bytedance\.com/)
  assert.equal(calledHeaders['X-Api-App-Key'], 'app-1')
})

test('语音识别：经 Rustack 覆盖网络端到端传输分块（≤ 32 KiB 适配 64 KiB 帧上限）', async (t) => {
  const overlay = await startOverlay(t)
  const client = await overlay.openClient()

  // 未登录走 Rustack 通道被拒绝
  const unauth = await client.request('voice:status', {})
  assert.equal(unauth.ok, false)
  assert.equal(unauth.code, 'LOGIN_REQUIRED')

  assert.equal((await client.request('register', { name: 'VoiceUser', password })).ok, true)
  await login(client, 'VoiceUser')

  const status = await client.request('voice:status', {})
  assert.equal(status.ok, true)
  assert.equal(status.result.maxChunkBytes, MAX_CHUNK_BYTES)

  // 发送 24 KiB × 2 分块（实际走 Rustack TCP 帧编码解码）
  const chunk0 = Buffer.alloc(24 * 1024, 0x31)
  const chunk1 = Buffer.alloc(24 * 1024, 0x32)
  const r0 = await client.request('voice:chunk', { id: 'e2e_1', seq: 0, data: chunk0.toString('base64') })
  assert.equal(r0.ok, true)
  assert.equal(r0.result.receivedBytes, 24 * 1024)

  const r1 = await client.request('voice:chunk', { id: 'e2e_1', seq: 1, data: chunk1.toString('base64') })
  assert.equal(r1.ok, true)
  assert.equal(r1.result.receivedBytes, 48 * 1024)

  // 未配置 ASR 密钥时，返回明确错误码 not_configured（若环境恰好未配置）
  const endRes = await client.request('voice:end', { id: 'e2e_1' })
  if (!status.result.configured) {
    assert.equal(endRes.ok, false)
    assert.equal(endRes.code, 'not_configured')
  }
})
