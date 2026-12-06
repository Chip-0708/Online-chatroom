import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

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
    ) STRICT;

    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      recipient_id TEXT,
      payload TEXT NOT NULL,
      sent_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages (conversation_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_participants ON messages (sender_id, recipient_id, seq);
  `)

  const find = database.prepare('SELECT * FROM accounts WHERE name = ?')
  const findById = database.prepare('SELECT id, name FROM accounts WHERE id = ?')
  const insert = database.prepare(`
    INSERT INTO accounts (id, name, salt, password_hash)
    VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING
  `)
  const insertMessage = database.prepare(`
    INSERT OR IGNORE INTO messages (message_id, conversation_id, sender_id, recipient_id, payload, sent_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const selectInConversation = database.prepare(`
    SELECT payload FROM messages WHERE message_id = ? AND conversation_id = ?
  `)
  const selectForUser = database.prepare(`
    SELECT payload FROM messages
    WHERE conversation_id = ? OR sender_id = ? OR recipient_id = ?
       OR conversation_id LIKE ? OR conversation_id LIKE ?
    ORDER BY seq DESC
    LIMIT ?
  `)

  return {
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

    findUser(id) {
      return findById.get(id) ?? null
    },

    saveMessage(message) {
      if (!message?.messageId || !message?.conversationId || !message?.sender?.id) return
      insertMessage.run(
        message.messageId,
        message.conversationId,
        message.sender.id,
        message.recipient?.id ?? null,
        JSON.stringify(message),
        message.sentAt ?? new Date().toISOString(),
      )
    },

    findMessageInConversation(messageId, conversationId) {
      const row = selectInConversation.get(messageId, conversationId)
      return row ? JSON.parse(row.payload) : null
    },

    recentMessagesForUser(userId, publicConversationId = 'room:general', limit = 150) {
      const count = Math.min(Math.max(Number(limit) || 150, 1), 500)
      return selectForUser.all(publicConversationId, userId, userId, `dm:${userId}:%`, `dm:%:${userId}`, count)
        .reverse()
        .map((row) => JSON.parse(row.payload))
    },

    close() {
      database.close()
    },
  }
}
