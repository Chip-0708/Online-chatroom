// 语音识别服务端功能模块（Rustack TCP 分块上传 + 可插拔 ASR 适配）。
//
// 协议（均要求已登录）：
//   voice:status  {}                              -> { configured, provider, maxChunkBytes, maxTotalBytes, maxChunks }
//   voice:chunk   { id, seq, data, mimeType? }    -> { id, seq, receivedBytes, chunks }
//   voice:end     { id, mimeType?, lang? }        -> { id, text }
//   voice:cancel  { id }                          -> { id, cancelled }

export const MAX_CHUNK_BYTES = 32 * 1024
export const MAX_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_CHUNKS = 256
export const MAX_CONCURRENT_STREAMS = 4
export const STREAM_TTL_MS = 60_000

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

function parseStreamId(value, ChatError) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new ChatError('VOICE_INVALID_ID', '语音流 ID 无效。')
  }
  return value
}

function decodeBase64Chunk(data, maxChunkBytes, ChatError) {
  if (typeof data !== 'string' || data.length === 0) {
    throw new ChatError('VOICE_INVALID_CHUNK', '音频分块数据为空。')
  }
  // 粗判 base64 长度，避免为超大恶意载荷分配内存。
  const maxEncodedLen = Math.ceil(maxChunkBytes / 3) * 4 + 4
  if (data.length > maxEncodedLen) {
    throw new ChatError('VOICE_CHUNK_TOO_LARGE', `单个音频分块不能超过 ${maxChunkBytes} 字节。`)
  }
  if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    throw new ChatError('VOICE_INVALID_CHUNK', '音频分块不是合法的 Base64 数据。')
  }
  const buffer = Buffer.from(data, 'base64')
  if (buffer.length === 0) {
    throw new ChatError('VOICE_INVALID_CHUNK', '音频分块解码后为空。')
  }
  if (buffer.length > maxChunkBytes) {
    throw new ChatError('VOICE_CHUNK_TOO_LARGE', `单个音频分块不能超过 ${maxChunkBytes} 字节。`)
  }
  return buffer
}

function extensionForMime(mimeType) {
  const mime = typeof mimeType === 'string' ? mimeType.toLowerCase() : ''
  if (mime.includes('ogg')) return 'ogg'
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a'
  if (mime.includes('wav')) return 'wav'
  return 'webm'
}

/**
 * 根据环境变量创建 ASR 适配器。
 * 支持三种配置（按优先级）：
 *   1. ASR_API_URL + ASR_API_KEY（OpenAI Audio Transcriptions 兼容接口）
 *   2. DASHSCOPE_API_KEY（阿里云百炼 Paraformer / 兼容转写接口）
 *   3. VOLC_ASR_APP_ID + VOLC_ASR_ACCESS_TOKEN（火山引擎语音识别）
 */
export function createEnvTranscriber(env = process.env, { fetchImpl = globalThis.fetch } = {}) {
  const genericUrl = env.ASR_API_URL?.trim()
  const genericKey = env.ASR_API_KEY?.trim()
  if (genericUrl && genericKey) {
    const model = env.ASR_MODEL?.trim() || 'whisper-1'
    return {
      provider: 'openai-compat',
      async transcribe({ audio, mimeType = 'audio/webm', lang = 'zh' }) {
        const form = new FormData()
        const ext = extensionForMime(mimeType)
        form.append('file', new Blob([audio], { type: mimeType }), `voice.${ext}`)
        form.append('model', model)
        if (lang) form.append('language', lang.split('-')[0])
        const response = await fetchImpl(genericUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${genericKey}` },
          body: form,
        })
        if (!response.ok) {
          throw new Error(`ASR HTTP ${response.status}`)
        }
        const json = await response.json()
        return { text: typeof json?.text === 'string' ? json.text : '' }
      },
    }
  }

  const dashscopeKey = env.DASHSCOPE_API_KEY?.trim()
  if (dashscopeKey) {
    const url = env.DASHSCOPE_ASR_URL?.trim() || 'https://dashscope.aliyuncs.com/compatible-mode/v1/audio/transcriptions'
    const model = env.DASHSCOPE_ASR_MODEL?.trim() || 'paraformer-v2'
    return {
      provider: 'dashscope',
      async transcribe({ audio, mimeType = 'audio/webm', lang = 'zh' }) {
        const form = new FormData()
        const ext = extensionForMime(mimeType)
        form.append('file', new Blob([audio], { type: mimeType }), `voice.${ext}`)
        form.append('model', model)
        if (lang) form.append('language', lang.split('-')[0])
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${dashscopeKey}` },
          body: form,
        })
        if (!response.ok) {
          throw new Error(`DashScope ASR HTTP ${response.status}`)
        }
        const json = await response.json()
        const text = json?.text ?? json?.output?.text ?? ''
        return { text: typeof text === 'string' ? text : '' }
      },
    }
  }

  const volcAppId = env.VOLC_ASR_APP_ID?.trim()
  const volcToken = env.VOLC_ASR_ACCESS_TOKEN?.trim()
  if (volcAppId && volcToken) {
    const url = env.VOLC_ASR_URL?.trim() || 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash'
    const resourceId = env.VOLC_ASR_RESOURCE_ID?.trim() || 'volc.bigasr.auc_turbo'
    return {
      provider: 'volcengine',
      async transcribe({ audio, mimeType = 'audio/webm', id }) {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-App-Key': volcAppId,
            'X-Api-Access-Key': volcToken,
            'X-Api-Resource-Id': resourceId,
            'X-Api-Request-Id': id,
          },
          body: JSON.stringify({
            audio: {
              data: audio.toString('base64'),
              format: extensionForMime(mimeType),
            },
            request: { model_name: 'bigmodel' },
          }),
        })
        if (!response.ok) {
          throw new Error(`Volcengine ASR HTTP ${response.status}`)
        }
        const json = await response.json()
        const text = json?.result?.text ?? json?.text ?? ''
        return { text: typeof text === 'string' ? text : '' }
      },
    }
  }

  return null
}

/**
 * 创建语音服务端功能模块工厂。
 * 可在测试中传入 transcriber、env、maxChunkBytes、maxTotalBytes、maxChunks、ttlMs。
 */
export function createVoiceFeature({
  env = process.env,
  transcriber,
  providerName,
  maxChunkBytes = MAX_CHUNK_BYTES,
  maxTotalBytes = MAX_TOTAL_BYTES,
  maxChunks = MAX_CHUNKS,
  maxConcurrentStreams = MAX_CONCURRENT_STREAMS,
  ttlMs = STREAM_TTL_MS,
} = {}) {
  return function voiceModule(ctx) {
    const { ChatError } = ctx
    const resolvedAdapter = typeof transcriber === 'function'
      ? { provider: providerName ?? 'custom', transcribe: transcriber }
      : transcriber === null
        ? null
        : createEnvTranscriber(env)

    // 按连接 session 隔离上传缓冲：Map<session, Map<streamId, StreamState>>
    const sessionStreams = new Map()

    function clearStream(session, id) {
      const map = sessionStreams.get(session)
      if (!map) return false
      const stream = map.get(id)
      if (!stream) return false
      clearTimeout(stream.timer)
      map.delete(id)
      if (map.size === 0) sessionStreams.delete(session)
      return true
    }

    function clearSession(session) {
      const map = sessionStreams.get(session)
      if (!map) return
      for (const stream of map.values()) clearTimeout(stream.timer)
      map.clear()
      sessionStreams.delete(session)
    }

    function touchStream(session, id, stream) {
      clearTimeout(stream.timer)
      stream.timer = setTimeout(() => {
        clearStream(session, id)
      }, ttlMs)
      stream.timer.unref?.()
    }

    return {
      name: 'voice',
      requests: {
        'voice:status'() {
          return {
            configured: Boolean(resolvedAdapter),
            provider: resolvedAdapter?.provider ?? null,
            maxChunkBytes,
            maxTotalBytes,
            maxChunks,
          }
        },

        'voice:chunk'(session, payload) {
          const id = parseStreamId(payload?.id, ChatError)
          const seq = payload?.seq
          if (!Number.isInteger(seq) || seq < 0) {
            throw new ChatError('VOICE_INVALID_SEQ', '音频分块序号无效。')
          }

          let map = sessionStreams.get(session)
          let stream = map?.get(id)

          if (!stream) {
            if (seq !== 0) {
              throw new ChatError('VOICE_OUT_OF_ORDER', '音频分块乱序，首块序号必须为 0。')
            }
            if (map && map.size >= maxConcurrentStreams) {
              throw new ChatError('VOICE_TOO_MANY_STREAMS', '同时进行的语音上传过多，请稍后重试。')
            }
          } else if (seq !== stream.nextSeq) {
            clearStream(session, id)
            throw new ChatError('VOICE_OUT_OF_ORDER', `音频分块乱序，期望序号 ${stream.nextSeq}。`)
          }

          if (seq >= maxChunks) {
            clearStream(session, id)
            throw new ChatError('VOICE_TOO_MANY_CHUNKS', `音频分块数量不能超过 ${maxChunks} 块。`)
          }

          const buffer = decodeBase64Chunk(payload?.data, maxChunkBytes, ChatError)
          const nextTotal = (stream?.totalBytes ?? 0) + buffer.length
          if (nextTotal > maxTotalBytes) {
            clearStream(session, id)
            throw new ChatError('VOICE_TOO_LARGE', `音频总大小不能超过 ${maxTotalBytes} 字节。`)
          }

          if (!map) {
            map = new Map()
            sessionStreams.set(session, map)
          }
          if (!stream) {
            stream = {
              id,
              chunks: [],
              totalBytes: 0,
              nextSeq: 0,
              mimeType: typeof payload?.mimeType === 'string' ? payload.mimeType : 'audio/webm',
              timer: null,
            }
            map.set(id, stream)
          } else if (typeof payload?.mimeType === 'string' && !stream.mimeType) {
            stream.mimeType = payload.mimeType
          }

          stream.chunks.push(buffer)
          stream.totalBytes = nextTotal
          stream.nextSeq += 1
          touchStream(session, id, stream)

          return {
            id,
            seq,
            receivedBytes: stream.totalBytes,
            chunks: stream.chunks.length,
          }
        },

        async 'voice:end'(session, payload) {
          const id = parseStreamId(payload?.id, ChatError)
          const map = sessionStreams.get(session)
          const stream = map?.get(id)
          if (!stream || stream.chunks.length === 0) {
            clearStream(session, id)
            throw new ChatError('VOICE_STREAM_NOT_FOUND', '未找到对应的语音上传缓冲，可能已超时或被取消。')
          }

          clearStream(session, id)
          if (!resolvedAdapter) {
            throw new ChatError('not_configured', '服务端未配置语音识别服务。')
          }

          const audio = Buffer.concat(stream.chunks, stream.totalBytes)
          const mimeType = typeof payload?.mimeType === 'string' && payload.mimeType
            ? payload.mimeType
            : stream.mimeType
          const lang = typeof payload?.lang === 'string' && payload.lang ? payload.lang : 'zh-CN'

          try {
            const output = await resolvedAdapter.transcribe({
              id,
              audio,
              mimeType,
              lang,
              user: session.user,
            })
            const text = typeof output === 'string' ? output.trim() : typeof output?.text === 'string' ? output.text.trim() : ''
            return { id, text }
          } catch (error) {
            if (error instanceof ChatError) throw error
            throw new ChatError('VOICE_ASR_FAILED', '语音识别失败，请重试。')
          }
        },

        'voice:cancel'(session, payload) {
          const id = parseStreamId(payload?.id, ChatError)
          return { id, cancelled: clearStream(session, id) }
        },
      },

      onDisconnect(session) {
        clearSession(session)
      },
    }
  }
}

export const voiceFeature = createVoiceFeature()
