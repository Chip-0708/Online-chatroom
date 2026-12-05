import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFrameDecoder, encodeFrame, MAX_FRAME_BYTES } from '../shared/frames.js'

test('解码器按字节处理拆开的长度头和 UTF-8 消息', () => {
  const message = { text: '今天见 👋' }
  const frame = encodeFrame(message)
  const decoder = createFrameDecoder()
  assert.equal(Buffer.from(frame).readUInt32BE(), Buffer.byteLength(JSON.stringify(message), 'utf8'))
  const decoded = []
  for (const byte of frame) {
    decoded.push(...decoder.push(Buffer.from([byte])))
  }
  assert.deepEqual(decoded, [message])
})

test('解码器处理连续的多帧并保留末尾半帧', () => {
  const first = encodeFrame({ text: '一' })
  const second = encodeFrame({ text: '二' })
  const third = encodeFrame({ text: '三' })
  const decoder = createFrameDecoder()
  assert.deepEqual([...decoder.push(Buffer.concat([first, second, third.subarray(0, 6)]))], [
    { text: '一' },
    { text: '二' },
  ])
  assert.deepEqual([...decoder.push(third.subarray(6))], [{ text: '三' }])
})

test('编解码拒绝超长帧，解码也拒绝零长度、非法 UTF-8 和无效 JSON', () => {
  assert.throws(() => encodeFrame({ text: 'a'.repeat(MAX_FRAME_BYTES) }), RangeError)
  const header = Buffer.alloc(4)
  assert.throws(() => [...createFrameDecoder().push(header)], RangeError)
  header.writeUInt32BE(MAX_FRAME_BYTES + 1)
  assert.throws(() => [...createFrameDecoder().push(header)], RangeError)
  header.writeUInt32BE(1)
  assert.throws(() => [...createFrameDecoder().push(Buffer.concat([header, Buffer.from([0xff])]))])
  assert.throws(() => [...createFrameDecoder().push(Buffer.concat([header, Buffer.from('{')]))])
})
