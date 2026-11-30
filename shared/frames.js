import { Buffer } from 'node:buffer'

export const MAX_FRAME_BYTES = 64 * 1024
const HEADER_BYTES = 4

export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  if (body.length === 0 || body.length > MAX_FRAME_BYTES) {
    throw new RangeError('消息长度超出协议范围')
  }
  const header = Buffer.alloc(HEADER_BYTES)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

export function createFrameDecoder() {
  const header = Buffer.alloc(HEADER_BYTES)
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let headerBytes = 0
  let body = null
  let bodyBytes = 0

  return {
    *push(chunk) {
      let offset = 0

      while (offset < chunk.length) {
        if (body === null) {
          const count = chunk.copy(header, headerBytes, offset, offset + HEADER_BYTES - headerBytes)
          offset += count
          headerBytes += count
          if (headerBytes < HEADER_BYTES) break

          const length = header.readUInt32BE()
          if (length === 0 || length > MAX_FRAME_BYTES) {
            throw new RangeError('消息长度超出协议范围')
          }
          body = Buffer.alloc(length)
        }

        const count = chunk.copy(body, bodyBytes, offset, offset + body.length - bodyBytes)
        offset += count
        bodyBytes += count
        if (bodyBytes < body.length) break

        const message = JSON.parse(utf8.decode(body))
        headerBytes = 0
        bodyBytes = 0
        body = null
        yield message
      }
    },
  }
}
