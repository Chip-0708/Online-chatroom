// 应用层帧：4 字节大端长度 + UTF-8 JSON。只用 Uint8Array，浏览器与 Node 通用。

export const MAX_FRAME_BYTES = 64 * 1024
const HEADER_BYTES = 4
const encoder = new TextEncoder()

export function encodeFrame(message) {
  const body = encoder.encode(JSON.stringify(message))
  if (body.length === 0 || body.length > MAX_FRAME_BYTES) {
    throw new RangeError('消息长度超出协议范围')
  }
  const frame = new Uint8Array(HEADER_BYTES + body.length)
  new DataView(frame.buffer).setUint32(0, body.length)
  frame.set(body, HEADER_BYTES)
  return frame
}

export function createFrameDecoder() {
  const header = new Uint8Array(HEADER_BYTES)
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let headerBytes = 0
  let body = null
  let bodyBytes = 0

  return {
    *push(chunk) {
      let offset = 0

      while (offset < chunk.length) {
        if (body === null) {
          const count = Math.min(HEADER_BYTES - headerBytes, chunk.length - offset)
          header.set(chunk.subarray(offset, offset + count), headerBytes)
          offset += count
          headerBytes += count
          if (headerBytes < HEADER_BYTES) break

          const length = new DataView(header.buffer).getUint32(0)
          if (length === 0 || length > MAX_FRAME_BYTES) {
            throw new RangeError('消息长度超出协议范围')
          }
          body = new Uint8Array(length)
        }

        const count = Math.min(body.length - bodyBytes, chunk.length - offset)
        body.set(chunk.subarray(offset, offset + count), bodyBytes)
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
