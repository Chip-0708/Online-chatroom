import { APPEARANCE_IMAGE_EDGE, APPEARANCE_IMAGE_LIMIT } from '../shared/dm-appearance.js'

export async function prepareAppearanceImage(file, kind) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 12 * 1024 * 1024) {
    throw new Error('请选择 12 MB 以内的 PNG、JPG 或 WebP 图片。')
  }
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('无法读取这张图片，请换一张。')
  }
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    const crop = kind === 'avatar'
    const sourceSize = Math.min(bitmap.width, bitmap.height)
    let edge = APPEARANCE_IMAGE_EDGE[kind]
    for (const quality of [0.86, 0.74, 0.62, 0.49, 0.42]) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height))
      canvas.width = crop ? Math.min(edge, sourceSize) : Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = crop ? canvas.width : Math.max(1, Math.round(bitmap.height * scale))
      const source = crop
        ? [(bitmap.width - sourceSize) / 2, (bitmap.height - sourceSize) / 2, sourceSize, sourceSize]
        : [0, 0, bitmap.width, bitmap.height]
      context.drawImage(bitmap, ...source, 0, 0, canvas.width, canvas.height)
      const value = canvas.toDataURL('image/webp', quality)
      if (value.startsWith('data:image/webp;base64,') && value.length <= APPEARANCE_IMAGE_LIMIT) return value
      edge = Math.round(edge * 0.78)
    }
    throw new Error('图片压缩后仍然偏大，请换一张。')
  } finally {
    bitmap.close()
  }
}
