import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { PUBLIC_CONVERSATION } from '../shared/messages.js'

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
    CREATE INDEX IF NOT EXISTS idx_messages_recipient_seq ON messages (recipient_id, seq);

    CREATE TABLE IF NOT EXISTS conversation_reads (
      user_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      read_seq INTEGER NOT NULL,
      PRIMARY KEY (user_id, conversation_id)
    ) STRICT;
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
  const selectConversations = database.prepare(`
    WITH latest AS (
      SELECT conversation_id, MAX(seq) AS seq
      FROM messages
      WHERE recipient_id IS NOT NULL AND (sender_id = ? OR recipient_id = ?)
      GROUP BY conversation_id
      ORDER BY seq DESC
      LIMIT 100
    )
    SELECT messages.seq, messages.payload,
      (SELECT COUNT(*) FROM messages AS incoming
       WHERE incoming.conversation_id = messages.conversation_id AND incoming.recipient_id = ?
         AND incoming.seq > COALESCE(reads.read_seq, 0)) AS unread
    FROM latest JOIN messages ON messages.seq = latest.seq
    LEFT JOIN conversation_reads AS reads ON reads.conversation_id = messages.conversation_id AND reads.user_id = ?
    ORDER BY messages.seq DESC
  `)
  const selectConversation = database.prepare(`
    SELECT seq, payload FROM messages
    WHERE conversation_id = ? AND seq < ?
    ORDER BY seq DESC LIMIT ?
  `)
  const selectAccess = database.prepare(`
    SELECT 1 FROM messages WHERE conversation_id = ? AND (sender_id = ? OR recipient_id = ?) LIMIT 1
  `)
  const selectReadTarget = database.prepare(`
    SELECT seq FROM messages WHERE conversation_id = ? AND message_id = ?
  `)
  const saveRead = database.prepare(`
    INSERT INTO conversation_reads (user_id, conversation_id, read_seq) VALUES (?, ?, ?)
    ON CONFLICT (user_id, conversation_id) DO UPDATE SET read_seq = MAX(read_seq, excluded.read_seq)
  `)
  const countUnread = database.prepare(`
    SELECT COUNT(*) AS count FROM messages
    WHERE conversation_id = ? AND recipient_id = ? AND seq > COALESCE(
      (SELECT read_seq FROM conversation_reads WHERE user_id = ? AND conversation_id = ?), 0)
  `)
  const selectForUser = database.prepare(`
    SELECT payload, seq FROM messages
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
      const result = insertMessage.run(
        message.messageId,
        message.conversationId,
        message.sender.id,
        message.recipient?.id ?? null,
        JSON.stringify(message),
        message.sentAt ?? new Date().toISOString(),
      )
      return result.changes ? result.lastInsertRowid : null
    },

    findMessageInConversation(messageId, conversationId) {
      const row = selectInConversation.get(messageId, conversationId)
      return row ? JSON.parse(row.payload) : null
    },

    listConversations(userId) {
      return selectConversations.all(userId, userId, userId, userId).flatMap(({ seq, payload, unread }) => {
        const message = JSON.parse(payload)
        if (message.conversationId === PUBLIC_CONVERSATION || !message.recipient) return []
        const peer = message.sender.id === userId ? message.recipient : message.sender
        return [{ id: message.conversationId, peer, unread, preview: message.text?.slice(0, 100) ?? '', seq, sentAt: message.sentAt }]
      })
    },

    conversationHistory(userId, conversationId, before, limit) {
      if (conversationId !== PUBLIC_CONVERSATION && !selectAccess.get(conversationId, userId, userId)) return null
      const rows = selectConversation.all(conversationId, before, limit + 1)
      const messages = rows.slice(0, limit).reverse().map(({ payload, seq }) => ({ ...JSON.parse(payload), seq }))
      return { messages, before: rows.length > limit ? messages[0].seq : null }
    },

    markConversationRead(userId, conversationId, messageId) {
      if (conversationId !== PUBLIC_CONVERSATION && !selectAccess.get(conversationId, userId, userId)) return null
      const row = selectReadTarget.get(conversationId, messageId)
      if (!row) return null
      saveRead.run(userId, conversationId, row.seq)
      return { unread: countUnread.get(conversationId, userId, userId, conversationId).count }
    },

    recentMessagesForUser(userId, publicConversationId = 'room:general', limit = 150) {
      const count = Math.min(Math.max(Number(limit) || 150, 1), 500)
      return selectForUser.all(publicConversationId, userId, userId, `dm:${userId}:%`, `dm:%:${userId}`, count)
        .reverse()
        .map(({ payload, seq }) => ({ ...JSON.parse(payload), seq }))
    },

    close() {
      database.close()
    },
  }
}
