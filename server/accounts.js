import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { createAppearanceStore } from './dm-appearance.js'

const deriveKey = promisify(scrypt)
const KEY_BYTES = 64

export function openAccounts(path) {
  const database = new DatabaseSync(path)
  database.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL
    ) STRICT
  `)

  const appearance = createAppearanceStore(database)
  const findUser = database.prepare('SELECT id, name FROM accounts WHERE id = ?')
  const find = database.prepare('SELECT * FROM accounts WHERE name = ?')
  const insert = database.prepare(`
    INSERT INTO accounts (id, name, salt, password_hash)
    VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING
  `)

  return {
    appearance,
    findUser(id) { return findUser.get(id) },
    async register(name, password) {
      const salt = randomBytes(16)
      const hash = await deriveKey(password, salt, KEY_BYTES)
      const result = insert.run(randomUUID(), name, salt.toString('hex'), hash.toString('hex'))
      return result.changes === 1
    },

    async authenticate(name, password) {
      const account = find.get(name)
      const salt = account ? Buffer.from(account.salt, 'hex') : Buffer.alloc(16)
      const hash = await deriveKey(password, salt, KEY_BYTES)
      if (!account || !timingSafeEqual(hash, Buffer.from(account.password_hash, 'hex'))) {
        return null
      }
      return { id: account.id, name: account.name }
    },

    close() {
      database.close()
    },
  }
}
