import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Jumlah pesan terakhir yang disimpan per nomor.
const MAX_HISTORY = 10;

const dataDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(join(dataDir, 'memory.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wa_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_wa_id ON messages (wa_id, id);
`);

const insertStmt = db.prepare(
  'INSERT INTO messages (wa_id, role, content) VALUES (?, ?, ?)'
);
const historyStmt = db.prepare(
  'SELECT role, content FROM messages WHERE wa_id = ? ORDER BY id DESC LIMIT ?'
);
const pruneStmt = db.prepare(`
  DELETE FROM messages WHERE wa_id = ? AND id NOT IN (
    SELECT id FROM messages WHERE wa_id = ? ORDER BY id DESC LIMIT ?
  )
`);

// Simpan satu pesan, lalu buang yang paling lama agar tidak melebihi batas.
export function appendMessage(waId, role, content) {
  insertStmt.run(waId, role, content);
  pruneStmt.run(waId, waId, MAX_HISTORY);
}

// Ambil pesan terakhir (urutan kronologis, paling lama dulu).
export function getHistory(waId, limit = MAX_HISTORY) {
  return historyStmt.all(waId, limit).reverse();
}

export function clearHistory(waId) {
  db.prepare('DELETE FROM messages WHERE wa_id = ?').run(waId);
}
