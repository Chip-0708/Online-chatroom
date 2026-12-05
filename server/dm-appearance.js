import {
  APPEARANCE_DEFAULTS, APPEARANCE_IMAGE_EDGE, APPEARANCE_IMAGE_LIMIT, APPEARANCE_THEMES, COMPANION_TONES,
} from '../shared/dm-appearance.js'
import { AVATAR_PRESETS } from '../shared/avatar-presets.js'
import { ChatError } from './chat-error.js'

function webpSize(value) {
  if (typeof value !== 'string' || value.length > APPEARANCE_IMAGE_LIMIT) return null
  const match = /^data:image\/webp;base64,([\w+/]+=*)$/u.exec(value)
  if (!match) return null
  const bytes = Buffer.from(match[1], 'base64')
  if (bytes.length < 30 || bytes.toString('base64') !== match[1] ||
      bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP' ||
      bytes.readUInt32LE(4) + 8 !== bytes.length) return null
  switch (bytes.toString('ascii', 12, 16)) {
    case 'VP8X':
      return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1]
    case 'VP8L': {
      if (bytes[20] !== 0x2f) return null
      const bits = bytes.readUInt32LE(21)
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
    }
    case 'VP8 ':
      if (bytes.readUIntBE(23, 3) !== 0x9d012a) return null
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
    default: return null
  }
}

function validImage(value, key) {
  if (value === null) return true
  const size = webpSize(value)
  return size !== null && size.every((edge) => edge > 0 && edge <= APPEARANCE_IMAGE_EDGE[key])
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ChatError('INVALID_APPEARANCE', '请选择要修改的私聊设置。')
  }
  for (const [key, value] of Object.entries(patch)) {
    let valid = false
    if (key === 'theme') valid = APPEARANCE_THEMES.some((option) => option.value === value)
    if (key === 'avatarPreset') valid = value === null || AVATAR_PRESETS.some((option) => option.id === value)
    if (key === 'tone') valid = COMPANION_TONES.some((option) => option.value === value)
    if (key === 'avatar' || key === 'background') valid = validImage(value, key)
    if (!valid) throw new ChatError('INVALID_APPEARANCE', '私聊外观或图片格式不受支持。')
  }
}

export function createAppearanceStore(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS dm_appearance (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, settings TEXT NOT NULL, notice TEXT NOT NULL
    ) STRICT
  `)
  const select = database.prepare('SELECT revision, settings, notice FROM dm_appearance WHERE id = ?')
  const write = database.prepare(`
    INSERT INTO dm_appearance (id, revision, settings, notice) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, settings = excluded.settings, notice = excluded.notice
  `)
  function get(id) {
    const row = select.get(id)
    if (!row) return { revision: 0, settings: APPEARANCE_DEFAULTS, notice: null }
    return { revision: row.revision, settings: { ...APPEARANCE_DEFAULTS, ...JSON.parse(row.settings) }, notice: JSON.parse(row.notice) }
  }
  return {
    get,
    update(id, editor, patch) {
      validatePatch(patch)
      database.exec('BEGIN IMMEDIATE')
      try {
        const current = get(id)
        const changed = Object.keys(patch).filter((key) => patch[key] !== current.settings[key])
        if (!changed.length) {
          database.exec('COMMIT')
          return null
        }
        const revision = current.revision + 1
        const settings = { ...current.settings, ...Object.fromEntries(changed.map((key) => [key, patch[key]])) }
        const notice = { editor, changed, sentAt: new Date().toISOString() }
        write.run(id, revision, JSON.stringify(settings), JSON.stringify(notice))
        database.exec('COMMIT')
        return { revision, settings, notice }
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
  }
}
