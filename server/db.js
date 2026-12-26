import { randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_CHANNELS = ['ทั่วไป', 'รูปภาพ', 'ลิงก์น่าสนใจ'];

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL REFERENCES channels(id),
      user_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      embeds TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_channel ON messages(channel_id, id);
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      message_id INTEGER NOT NULL REFERENCES messages(id),
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attachments_by_message ON attachments(message_id);
  `);

  const q = {
    channels: db.prepare('SELECT id, name FROM channels ORDER BY id'),
    channel: db.prepare('SELECT id, name FROM channels WHERE id = ?'),
    channelByName: db.prepare('SELECT id, name FROM channels WHERE name = ?'),
    addChannel: db.prepare('INSERT INTO channels (name) VALUES (?)'),
    message: db.prepare('SELECT * FROM messages WHERE id = ?'),
    page: db.prepare('SELECT * FROM messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?'),
    addMessage: db.prepare(
      'INSERT INTO messages (channel_id, user_id, author, content, created_at) VALUES (?, ?, ?, ?, ?)',
    ),
    setEmbeds: db.prepare('UPDATE messages SET embeds = ? WHERE id = ?'),
    attachments: db.prepare('SELECT id, name, mime, size FROM attachments WHERE message_id = ? ORDER BY rowid'),
    attachment: db.prepare('SELECT id, name, mime, size FROM attachments WHERE id = ?'),
    addAttachment: db.prepare('INSERT INTO attachments (id, message_id, name, mime, size) VALUES (?, ?, ?, ?, ?)'),
  };

  const toMessage = (row) => ({
    id: row.id,
    channelId: row.channel_id,
    userId: row.user_id,
    author: row.author,
    content: row.content,
    createdAt: row.created_at,
    embeds: JSON.parse(row.embeds),
    attachments: q.attachments.all(row.id),
  });

  if (q.channels.all().length === 0) {
    DEFAULT_CHANNELS.forEach((name) => q.addChannel.run(name));
    db.exec(`PRAGMA user_version = ${randomInt(1, 2 ** 31 - 1)}`);
  }
  // Identifies this database, so open pages notice when the host wiped it and ids restarted.
  const storeId = db.prepare('PRAGMA user_version').get().user_version;

  return {
    storeId,
    channels: () => q.channels.all(),
    channel: (id) => q.channel.get(id),
    channelByName: (name) => q.channelByName.get(name),
    addChannel: (name) => q.channel.get(q.addChannel.run(name).lastInsertRowid),
    attachment: (id) => q.attachment.get(id),

    /** Newest `limit` messages older than `before`, returned oldest first. */
    messages: (channelId, before, limit) => q.page.all(channelId, before, limit).reverse().map(toMessage),

    addMessage({ channelId, userId, author, content, files }) {
      db.exec('BEGIN');
      try {
        const id = q.addMessage.run(channelId, userId, author, content, Date.now()).lastInsertRowid;
        for (const f of files) q.addAttachment.run(f.id, id, f.name, f.mime, f.size);
        db.exec('COMMIT');
        return toMessage(q.message.get(id));
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    setEmbeds(id, embeds) {
      q.setEmbeds.run(JSON.stringify(embeds), id);
      return toMessage(q.message.get(id));
    },

    close: () => db.close(),
  };
}
